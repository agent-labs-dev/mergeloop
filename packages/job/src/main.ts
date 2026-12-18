#!/usr/bin/env node
// `mergeloop-job --remote <mailbox>`: the job program, as the JobBox's entrypoint runs it
// (`timeout … mergeloop-job --remote http://job.mergeloop.internal/jobs/self`), in the place of the
// image's stub, with the stub's contract, as the Rust's `main_remote`:
// - its spec from `GET <remote>/spec`;
// - the job run to its output, which says how it ended however it ended (`runTo`);
// - the output uploaded, then `done`;
// - on SIGTERM, SIGINT or SIGHUP it stops every child it started, each one's process group, and exits at once,
//   writing nothing more.
// Exit: 0 once it has said done; 1 when it could not, saying why on stderr; 2 for arguments it does
// not take.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Group from "./agent/group.ts";
import { runTo } from "./job.ts";
import { CHUNK_BYTES, fetchSpec, upload } from "./remote.ts";

export const USAGE = "usage: mergeloop-job --remote <mailbox>\n";

/** The mailbox's address, or none for arguments it does not take. */
export const parse = (args: ReadonlyArray<string>): string | undefined =>
  args.length === 2 && args[0] === "--remote" && args[1] !== "" ? args[1] : undefined;

/** Runs the job its spec names; its exit status. */
export const main = async (
  args: ReadonlyArray<string>,
  send: typeof fetch = fetch,
  err: (text: string) => void = (t) => process.stderr.write(t),
): Promise<number> => {
  const remote = parse(args);
  if (remote === undefined) {
    err(USAGE);
    return 2;
  }
  try {
    const spec = await fetchSpec(remote, send);
    const out = await mkdtemp(join(tmpdir(), "mergeloop-out-"));
    await runTo(spec, out);
    await upload(remote, out, CHUNK_BYTES, send);
    return 0;
  } catch (e) {
    err(`mergeloop-job: ${reasonOf(e)}\n`);
    return 1;
  }
};

/**
 * Why it could not go on, as stderr says it: the error's message, then its cause's, as a failed
 * fetch gives its cause (the connection refused, the name not found) only there. Never a URL's
 * user or password.
 */
export const reasonOf = (e: unknown): string => {
  // A URL's user and password, wherever a message carries one, as the runtime's own may.
  // Up to the authority's last "@": a password may hold one.
  const bare = (text: string) => text.replace(/\/\/[^\s/?#]*@/g, "//");
  if (!(e instanceof Error)) return bare(String(e));
  const cause = e.cause instanceof Error ? e.cause.message : undefined;
  return bare(cause === undefined || cause === "" ? e.message : `${e.message}: ${cause}`);
};

/** The signals that end it at once, each with the exit status a shell gives it. */
export const SIGNALS: ReadonlyArray<readonly [NodeJS.Signals, number]> = [
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
];

if (import.meta.main) {
  for (const [signal, status] of SIGNALS)
    process.on(signal, () => {
      Group.stopAll();
      process.exit(status);
    });
  process.exitCode = await main(process.argv.slice(2));
}
