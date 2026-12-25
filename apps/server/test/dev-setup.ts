import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each run keeps its state, bundles and Durable Object storage in a directory of its own, so a
// run killed before `destroy` leaves nothing the next run reads, and two runs never share state.
// `ALCHEMY_DIR` rather than `Test.make({ dotAlchemy })`: in @alchemy.run/test 2.0.0-beta.88
// `deploy` rebuilds `AlchemyContextLive` from the harness's memoized build, so that option never
// reaches the stack's state or the sidecar. Set here, before any worker reads the environment.
export default function setup() {
  const dir = mkdtempSync(join(tmpdir(), "mergeloop-dev-"));
  process.env.ALCHEMY_DIR = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}
