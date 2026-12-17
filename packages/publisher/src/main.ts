#!/usr/bin/env node
// `mergeloop-publisher --remote <mailbox>`: the Publisher's program, as its image's entrypoint runs
// it (`timeout … mergeloop-publisher --remote http://job.mergeloop.internal/jobs/self`), in the
// place of the image's stub, with the stub's contract:
// - its spec from `GET <remote>/spec`; its phase, publishing or a fork's push, from the spec;
// - `fetched`, its report as `result.json`, then `done`, each in its phase's order;
// - on SIGTERM it exits at once, writing nothing more.
// It works in `--work <dir>` (`/work`, the image's, by default), in a directory of its own made
// there. Exit: 0 once it has reported; 1 when the phase ended with no report, saying why on
// stderr; 2 for arguments it does not take.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { type Mailbox, mailbox } from "./mailbox.ts";
import { publish } from "./publishing.ts";
import { push } from "./push.ts";
import { remote } from "./remote.ts";

export const USAGE = "usage: mergeloop-publisher --remote <mailbox> [--work <dir>]\n";

/** The arguments, or why not. */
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
  return at === "" ? undefined : { remote: at, work };
};

export interface Deps {
  readonly send: typeof fetch;
  readonly mailbox?: Mailbox;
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
    if (spec.phase === "publishing")
      await publish({ mailbox: box, remote: remote(spec.repo, deps.send), work }, spec);
    else await push({ mailbox: box, work }, spec);
    return 0;
  } catch (e) {
    err(`mergeloop-publisher: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
};

if (import.meta.main) {
  process.on("SIGTERM", () => process.exit(143));
  process.exitCode = await main(process.argv.slice(2));
}
