// The images the local platform's tests run (test only): the JobBox and the Publisher as built, each
// with its program bundled in; the JobBox with the stub over its program, for the tests that read
// the stub's report;
// and layers of a test's own over an image, each with only what it copies and with no network.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundle } from "../../../images/bundle.ts";
import {
  build,
  CONTEXT,
  layer,
  PLATFORM,
  scratch,
  sh,
} from "../../../images/test/support/docker.ts";

export const JOBBOX = "mergeloop-images/jobbox:test";
export const JOBBOX_STUB = "mergeloop-images/jobbox:test-stub";
export const PUBLISHER = "mergeloop-images/publisher:test";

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

/** Builds the Publisher's image, its program bundled first; how long it took. */
export const publisher = async (): Promise<number> => {
  await bundle();
  const b = build(join(CONTEXT, "publisher/Dockerfile"), PUBLISHER);
  ok("the Publisher's build", b);
  return b.seconds;
};

/**
 * `base` with a test's own layer over it, as `tag`: the Dockerfile's `steps` after its `FROM`, over
 * a context of `files` (each a name and its bytes). Docker's own builder makes it, which sees the
 * images built here, with no network.
 */
export const testLayer = (
  base: string,
  steps: ReadonlyArray<string>,
  files: Readonly<Record<string, string | Uint8Array>>,
  tag: string,
) => {
  const s = scratch();
  try {
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(s.dir, name), bytes);
    writeFileSync(join(s.dir, "Dockerfile"), [`FROM ${base}`, ...steps, ""].join("\n"));
    const r = sh([
      "docker",
      "build",
      "--network",
      "none",
      "--platform",
      PLATFORM,
      "--progress",
      "plain",
      "-t",
      tag,
      "-f",
      join(s.dir, "Dockerfile"),
      s.dir,
    ]);
    ok(`the layer ${tag}`, r);
  } finally {
    s.done();
  }
};
