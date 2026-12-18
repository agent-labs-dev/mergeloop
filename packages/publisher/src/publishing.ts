// The publishing phase, driven by the mailbox's spec (`Publisher.PublishingSpec`), in the
// design's order:
// 1. fetch the refs the spec names through the read row (`refs`), each of which must then be at
//    the commit of the spec's it is named for, and say `fetched`, which closes the read window;
// 2. read the job's bundle, part by part, each part's hash the one the job committed;
// 3. import it and check every commit of it (`Bundle`, `Checks`);
// 4. create it on GitHub (`Create`): a fix's commit on the PR's head, a rebase's commits on its
//    base, or a merge;
// 5. report the new head, `Created`, or why the result was rejected, `Rejected`, then `done`.
// A result the bundle's bounds or the checks refuse, an object GitHub made other than the one
// asked for (`Mismatch`), or a request GitHub refuses as it would again (`Refused`), none of them
// transient, is reported `Rejected` with why, bounded. Anything else that fails (a fetch, a part,
// GitHub past its retries or the phase's deadline) ends the phase with no report: the runner sees
// the Publisher stop, and the phase did not happen.
import { join } from "node:path";
import { Publisher } from "@mergeloop/protocol";
import * as Bundle from "./bundle.ts";
import * as Checks from "./checks.ts";
import * as Create from "./create.ts";
import * as Git from "./git.ts";
import type { Mailbox } from "./mailbox.ts";
import { Mismatch, Refused, type Remote } from "./remote.ts";

/** How git fetches `refs` of the job's repository into `repo`. */
export type Fetch = (repo: Git.Repo, url: string, refs: ReadonlyArray<string>) => Promise<void>;

/**
 * The fetch through the read row: no tags, no token (the gate injects it), no slower than a
 * kilobyte a second for a minute, within the import's time, each ref fetched into itself.
 */
export const fetchRefs: Fetch = async (repo, url, refs) => {
  await Git.run(repo, fetchArgs(url, refs), { ms: Bundle.FETCH_MS });
};

/** The fetch's arguments: `refs` of `url`, each into itself. */
export const fetchArgs = (url: string, refs: ReadonlyArray<string>): ReadonlyArray<string> => [
  "-c",
  "http.lowSpeedLimit=1000",
  "-c",
  "http.lowSpeedTime=60",
  "fetch",
  "-q",
  "--no-tags",
  "--no-write-fetch-head",
  url,
  ...refs.map((r) => `+${r}:${r}`),
];

/** The job's repository, as git fetches it. */
export const cloneUrl = (repo: string) => `https://github.com/${repo}.git`;

export interface World {
  readonly mailbox: Mailbox;
  readonly remote: Remote;
  /** A directory of the phase's own, for its repository and the bundle. */
  readonly work: string;
  readonly fetch?: Fetch;
}

/** Runs a publishing phase on `spec`: what it reported. */
export const publish = async (
  world: World,
  spec: Publisher.PublishingSpec,
): Promise<Publisher.PublishReport> => {
  const repo = await Git.init(join(world.work, "repo.git"));
  // Each ref, then, at the commit of the spec's it is named for.
  const wanted: Array<readonly [string, string]> = [[spec.refs.head, spec.head]];
  if (spec.refs.onto !== null && spec.onto !== null) wanted.push([spec.refs.onto, spec.onto]);
  if (spec.refs.upstream !== null && spec.upstream !== null)
    wanted.push([spec.refs.upstream, spec.upstream]);
  await (world.fetch ?? fetchRefs)(
    repo,
    cloneUrl(spec.repo),
    wanted.map(([ref]) => ref),
  );
  for (const [ref, sha] of wanted) {
    const at = await Git.text(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
    if (at !== sha) throw new Error(`${ref} was fetched at ${at}, not ${sha}`);
  }
  await world.mailbox.fetched();
  const path = join(world.work, "result.bundle");
  await world.mailbox.bundle(spec.parts, path);
  const report = await created(world, repo, spec, path).catch(rejection);
  await world.mailbox.report(report);
  await world.mailbox.done();
  return report;
};

/**
 * A result the bounds or the checks refuse, one GitHub would make other than it is, or a request
 * GitHub refuses as it would again (`Refused`): never transient, so reported, its reason within
 * the report's bound. Anything else is thrown again: the phase ends with no report.
 */
export const rejection = (e: unknown): { readonly _tag: "Rejected"; readonly reason: string } => {
  if (
    e instanceof Bundle.Refused ||
    e instanceof Checks.Rejected ||
    e instanceof Mismatch ||
    e instanceof Refused
  )
    return { _tag: "Rejected", reason: Publisher.reasonWithin(e.message) };
  throw e;
};

const created = async (
  world: World,
  repo: Git.Repo,
  spec: Publisher.PublishingSpec,
  path: string,
): Promise<Publisher.PublishReport> => {
  const result = await Bundle.importBundle(repo, path, spec.pr);
  if (spec.task === "fix") {
    await Checks.check(repo, { type: "fix", head: spec.head }, result);
    const head = await Create.commits(repo, world.remote, {
      base: spec.head,
      head: spec.head,
      result,
    });
    return { _tag: "Created", created: head };
  }
  const onto = spec.onto as string;
  const merged = await Checks.check(
    repo,
    {
      type: "rebase",
      head: spec.head,
      onto,
      update: spec.update ?? "rebase",
      ...(spec.upstream === null ? {} : { upstream: spec.upstream }),
    },
    result,
  );
  const head = merged
    ? await Create.merge(repo, world.remote, { head: spec.head, onto, result })
    : await Create.commits(repo, world.remote, { base: onto, head: spec.head, result });
  return { _tag: "Created", created: head };
};
