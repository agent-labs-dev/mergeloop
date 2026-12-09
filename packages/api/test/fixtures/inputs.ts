// What `bodies.rust.jsonl` was made from: every file whose change could change what the Rust
// answers of a fixture, each with its SHA-256. `regenerate.sh` writes `inputs.sha256`;
// `shapes.test.ts` fails when a file no longer matches, so a stale copy of the Rust's types, or
// fixtures the Rust never saw, fail the build.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** The files, from the repo's root. `views.ts` regenerates `views.rs` from crates/web/src. */
export const INPUTS = [
  "crates/core/src/lib.rs",
  "crates/core/src/review.rs",
  "crates/core/Cargo.toml",
  "packages/api/test/fixtures/bodies.jsonl",
  "packages/api/test/fixtures/serde/Cargo.lock",
  "packages/api/test/fixtures/serde/Cargo.toml",
  "packages/api/test/fixtures/serde/src/main.rs",
  "packages/api/test/fixtures/serde/src/views.rs",
] as const;

export const digest = (): string =>
  INPUTS.map(
    (f) =>
      `${createHash("sha256")
        .update(readFileSync(`${ROOT}${f}`))
        .digest("hex")}  ${f}\n`,
  ).join("");

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(digest());
