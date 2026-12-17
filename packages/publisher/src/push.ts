// The push phase of a fork's publish, driven by its spec (`Publisher.PushSpec`), as the Rust's
// `publish_to_fork` pushes, with the ref moves on the trusted side:
// 1. fetch the ref of the job's repository that holds the created head (the runner made it),
//    through the read row; it must be at that head; say `fetched`;
// 2. push that head to the fork's branch, leased on the branch's head as it was, one `git push`
//    through the fork's row (the token injected by the gate on its two requests alone);
// 3. report `Pushed`, or `Rejected` with git's reason when the push is refused (the lease no longer
//    holding among them), then `done`. Whether the branch moved is the runner's to read.
// A fetch that fails, a ref elsewhere, or a push past its time ends the phase with no report.
import { join } from "node:path";
import type { Publisher } from "@mergeloop/protocol";
import * as Git from "./git.ts";
import type { Mailbox } from "./mailbox.ts";
import { cloneUrl, type Fetch, fetchRefs } from "./publishing.ts";

/** The longest a push may take. */
export const PUSH_MS = 10 * 60_000;
/** How much of git's refusal a report keeps. */
const REASON_KEPT = 1000;

/** How git runs a push on `repo`: `args` after the Publisher's own. */
export type Push = (repo: Git.Repo, args: ReadonlyArray<string>) => Promise<void>;

export const pushWith: Push = async (repo, args) => {
  await Git.run(repo, args, { ms: PUSH_MS });
};

/** The push's arguments: one ref, leased on `before`, never verified by hooks. */
export const pushArgs = (spec: Publisher.PushSpec): ReadonlyArray<string> => [
  "push",
  "-q",
  "--no-verify",
  `--force-with-lease=refs/heads/${spec.branch}:${spec.before}`,
  cloneUrl(spec.fork),
  `${spec.after}:refs/heads/${spec.branch}`,
];

export interface World {
  readonly mailbox: Mailbox;
  readonly work: string;
  readonly fetch?: Fetch;
  readonly push?: Push;
}

/** git's refusal, as a report may carry it: printable, and cut. */
const reasonOf = (e: Git.GitFailed) => {
  const said = e.stderr
    .replace(/[^\x20-\x7e\n]/g, "?")
    .trim()
    .slice(-REASON_KEPT);
  return `the push to the fork was refused${said === "" ? "" : `: ${said}`}`;
};

/** Runs a push phase on `spec`: what it reported. */
export const push = async (
  world: World,
  spec: Publisher.PushSpec,
): Promise<Publisher.PushReport> => {
  const repo = await Git.init(join(world.work, "repo.git"));
  await (world.fetch ?? fetchRefs)(repo, cloneUrl(spec.repo), [spec.ref]);
  const at = await Git.text(repo, ["rev-parse", "--verify", `${spec.ref}^{commit}`]);
  if (at !== spec.after) throw new Error(`${spec.ref} was fetched at ${at}, not ${spec.after}`);
  await world.mailbox.fetched();
  let report: Publisher.PushReport;
  try {
    await (world.push ?? pushWith)(repo, pushArgs(spec));
    report = { _tag: "Pushed" };
  } catch (e) {
    // Refused by git or the fork: reported. Past its time, or anything else: no report.
    if (!(e instanceof Git.GitFailed) || e.bound !== undefined || e.code === null) throw e;
    report = { _tag: "Rejected", reason: reasonOf(e) };
  }
  await world.mailbox.report(report);
  await world.mailbox.done();
  return report;
};
