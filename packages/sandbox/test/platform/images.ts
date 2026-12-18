// The images the local platform's tests run (test only): the JobBox as built, with its program
// bundled in, and the same with the stub over that program, for the tests that read the stub's
// report.
import { join } from "node:path";
import { bundle } from "../../../images/bundle.ts";
import { build, CONTEXT, layer } from "../../../images/test/support/docker.ts";

export const JOBBOX = "mergeloop-images/jobbox:test";
export const JOBBOX_STUB = "mergeloop-images/jobbox:test-stub";

const ok = (what: string, r: { status: number | null; stderr: string }) => {
  if (r.status !== 0) throw new Error(`${what} failed:\n${r.stderr.slice(-4000)}`);
};

/** Builds the JobBox, its program bundled first, and the stub over its program; how long it took. */
export const jobbox = async (): Promise<number> => {
  await bundle();
  const b = build(join(CONTEXT, "jobbox/Dockerfile"), JOBBOX);
  ok("the JobBox's build", b);
  const l = layer(JOBBOX, [["stub/stub.mjs", "/usr/local/bin/mergeloop-job"]], JOBBOX_STUB);
  ok("the stub's layer", l);
  return b.seconds + l.seconds;
};
