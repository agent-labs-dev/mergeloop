import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each run keeps its state and Durable Object storage in a directory of its own, as
// `apps/server/test/dev-setup.ts` does, for its reasons.
export default function setup() {
  const dir = mkdtempSync(join(tmpdir(), "mergeloop-sandbox-runtime-"));
  process.env.ALCHEMY_DIR = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}
