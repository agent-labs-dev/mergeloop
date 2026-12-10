// What `bodies.rust.jsonl` was made from: everything whose change could change what the Rust
// answers of a fixture, each with its SHA-256. `regenerate.sh` writes `inputs.sha256`;
// `shapes.test.ts` fails when one no longer matches, so a stale copy of the Rust's types, or
// fixtures the Rust never saw, fail the build. The core types are hashed as their definitions,
// normalised (`coreTypes`), not as whole files: a change elsewhere in `crates/core`, or a comment,
// changes nothing here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { coreTypes } from "./serde/views.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** The files, from the repo's root. `views.rs` is what `views.ts` makes of crates/web/src. */
export const INPUTS = [
  "packages/api/test/fixtures/bodies.jsonl",
  "packages/api/test/fixtures/serde/Cargo.lock",
  "packages/api/test/fixtures/serde/Cargo.toml",
  "packages/api/test/fixtures/serde/src/main.rs",
  "packages/api/test/fixtures/serde/src/views.rs",
] as const;

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export const digest = (): string =>
  [
    ...INPUTS.map((f) => `${sha(readFileSync(`${ROOT}${f}`))}  ${f}\n`),
    `${sha(coreTypes())}  crates/core/src: Provider, Bar, BarText, Depth, Outcome, Verdict\n`,
  ].join("");

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(digest());
