// The preparing phase's work up to its report: fetch the PR's head and the trunk through the read
// row (`refs`), each of which must then be at the commit of the spec's it is named for, exactly
// (a ref at a tag of it is not); say `fetched`, which closes the read window, before anything of
// what was fetched is read; then the replay (`replay.ts`); then, for a clean one, its commits
// created on GitHub by the publishing run's own creation (`Create.commits`), each with the message
// and author the replay carried, and the report:
// - `Clean`, the last commit created; or the PR's own head, when it is already on its trunk and
//   nothing is created;
// - `Conflict`, for the JobBox, when the replay is not sure;
// - `Rejected`, saying why, when nothing is left once rebased, or when creation refuses the result
//   (its bounds, checked before any request; an object GitHub made other than asked for; a request
//   GitHub refuses as it would again), as the publishing run reports it.
// What fails otherwise (GitHub past its retries, the phase's deadline) ends the phase with no
// report. Nothing it created moves any ref: objects made before it stopped point nowhere.
//
// A ref fetched at another commit (the trunk moved since the spec was written) is `Moved`, thrown
// before `fetched`: the phase ends with no report. The runner reads a Publisher gone without its
// spec fetched as a boot that failed (`BootFailed`), which its requester runs again, with the
// trunk read anew: the kind a moved trunk is.
import { join } from "node:path";
import type { Publisher } from "@mergeloop/protocol";
import * as Create from "./create.ts";
import * as Git from "./git.ts";
import { cloneUrl, type Fetch, fetchRefs, rejection } from "./publishing.ts";
import type { Remote } from "./remote.ts";
import { type Replayed, replay } from "./replay.ts";

/** A ref fetched at another commit than the spec's. */
export class Moved extends Error {
  readonly ref: string;
  readonly at: string;
  readonly wanted: string;
  constructor(ref: string, at: string, wanted: string) {
    super(`${ref} was fetched at ${at}, not ${wanted}`);
    this.ref = ref;
    this.at = at;
    this.wanted = wanted;
  }
}

export interface World {
  /** A directory of the phase's own, for its repository. */
  readonly work: string;
  readonly fetch?: Fetch;
  /** Says `fetched`: called once the refs are checked, before anything fetched is read. */
  readonly fetched: () => Promise<void>;
}

/** The replay of `spec`'s PR onto its trunk, in a repository of its own made under `work`. */
export const prepared = async (world: World, spec: Publisher.PreparingSpec): Promise<Replayed> =>
  (await replayed(world, spec)).replayed;

/** What the preparing phase reports of `spec`, its commits created on `remote` when clean. */
export const prepare = async (
  world: World & { readonly remote: Remote },
  spec: Publisher.PreparingSpec,
): Promise<Publisher.PrepareReport> => {
  const { repo, replayed: r } = await replayed(world, spec);
  if (r._tag === "Conflict") return { _tag: "Conflict" };
  if (r._tag === "Empty") return { _tag: "Rejected", reason: Create.NOTHING_LEFT };
  if (r.commits.length === 0) return { _tag: "Clean", created: spec.head };
  return Create.commits(repo, world.remote, {
    base: spec.onto,
    head: spec.head,
    result: r.head,
    carried: r.commits,
  }).then((created) => ({ _tag: "Clean", created }) as const, rejection);
};

const replayed = async (world: World, spec: Publisher.PreparingSpec) => {
  // A preparing spec always names its trunk's ref; the decoder refuses one that does not.
  if (spec.refs.onto === null) throw new Error("no ref for what it goes onto");
  const repo = await Git.init(join(world.work, "repo.git"));
  const wanted: ReadonlyArray<readonly [string, string]> = [
    [spec.refs.head, spec.head],
    [spec.refs.onto, spec.onto],
  ];
  await (world.fetch ?? fetchRefs)(
    repo,
    cloneUrl(spec.repo),
    wanted.map(([ref]) => ref),
  );
  for (const [ref, sha] of wanted) {
    const at = await Git.text(repo, ["rev-parse", "--verify", "--end-of-options", ref]);
    if (at !== sha) throw new Moved(ref, at, sha);
  }
  await world.fetched();
  const r = await replay(repo, {
    head: spec.head,
    onto: spec.onto,
    upstream: spec.upstream,
    update: spec.update,
  });
  return { repo, replayed: r };
};
