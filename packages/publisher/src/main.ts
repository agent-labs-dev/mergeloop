#!/usr/bin/env node
// `mergeloop-publisher --remote <mailbox>`: the Publisher's program, as its image's entrypoint runs
// it (`timeout … mergeloop-publisher --remote http://job.mergeloop.internal/jobs/self`), in the
// place of the image's stub, with the stub's contract:
// - its spec from `GET <remote>/spec`; its phase, preparing, publishing or a fork's push, from it;
// - preparing: the PR replayed onto its trunk, and when clean its commits created (`prepare.ts`);
// - `fetched`, its report as `result.json`, then `done`, each in its phase's order;
// - on SIGTERM it stops every git it started, each one's process group, and exits at once,
//   writing nothing more.
// It works in `--work <dir>` (`/work`, the image's, by default; a relative one is the caller's
// working directory's, as git, which runs from `/`, is given it), in a directory of its own made
// there. Exit: 0 once it has reported; 1 when the phase ended with no report, saying why on
// stderr; 2 for arguments it does not take.
import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { Group } from "@mergeloop/job";
import { type Mailbox, mailbox } from "./mailbox.ts";
import { prepare } from "./prepare.ts";
import { type Fetch, publish } from "./publishing.ts";
import { type Push, push } from "./push.ts";
import { type Clock, realClock, remote } from "./remote.ts";

export const USAGE = "usage: mergeloop-publisher --remote <mailbox> [--work <dir>]\n";

/** The arguments, or why not: `work` resolved against the caller's working directory. */
export const parse = (
  args: ReadonlyArray<string>,
): { readonly remote: string; readonly work: string } | undefined => {
  let at = "";
  let work = "/work";
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (value === undefined) return undefined;
    if (flag === "--remote") at = value;
    else if (flag === "--work") work = value;
    else return undefined;
  }
  return at === "" || work === "" ? undefined : { remote: at, work: resolve(work) };
};

/** The longest a phase runs, as the runner's own bound on a Publisher's phase. */
export const PHASE_MS = 20 * 60_000;

export interface Deps {
  readonly send: typeof fetch;
  readonly mailbox?: Mailbox;
  /** How git fetches and pushes: git's own over the gate, by default. */
  readonly fetch?: Fetch;
  readonly push?: Push;
  /** The clock retries wait by; the real one, with the phase's deadline from now, by default. */
  readonly clock?: Clock;
}

/** Runs the phase its spec names; its exit status. */
export const main = async (
  args: ReadonlyArray<string>,
  deps: Deps = { send: fetch },
  err: (text: string) => void = (t) => process.stderr.write(t),
): Promise<number> => {
  const parsed = parse(args);
  if (parsed === undefined) {
    err(USAGE);
    return 2;
  }
  const box = deps.mailbox ?? mailbox(parsed.remote, deps.send);
  try {
    const spec = await box.spec();
    const work = mkdtempSync(join(parsed.work, "phase-"));
    const ports = {
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(deps.push === undefined ? {} : { push: deps.push }),
    };
    const clock = () => deps.clock ?? realClock(Date.now() + PHASE_MS);
    if (spec.phase === "preparing") {
      const at = remote(spec.repo, deps.send, clock());
      await box.report(await prepare({ remote: at, work, fetched: box.fetched, ...ports }, spec));
      await box.done();
    } else if (spec.phase === "publishing") {
      await publish(
        { mailbox: box, remote: remote(spec.repo, deps.send, clock()), work, ...ports },
        spec,
      );
    } else await push({ mailbox: box, work, ...ports }, spec);
    return 0;
  } catch (e) {
    err(`mergeloop-publisher: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
};

if (import.meta.main) {
  // Every git it started is stopped, its whole process group, before it exits.
  process.on("SIGTERM", () => {
    Group.stopAll();
    process.exit(143);
  });
  process.exitCode = await main(process.argv.slice(2));
}
