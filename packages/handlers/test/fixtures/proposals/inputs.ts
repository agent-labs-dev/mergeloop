// What `expected.jsonl` was made from: everything whose change could change what the Rust
// answers, each with its SHA-256. `regenerate.sh` writes `inputs.sha256`; `proposals.test.ts`
// fails when one no longer matches, so answers the Rust never gave for these cases fail the
// build. The core files are those the program's code reads: the config file and the review's
// settings.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cases } from "./cases.ts";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const HERE = "packages/handlers/test/fixtures/proposals/";

export const INPUTS = [
  `${HERE}Cargo.lock`,
  `${HERE}Cargo.toml`,
  `${HERE}src/main.rs`,
  `${HERE}src/web.rs`,
  "crates/core/src/repo_config.rs",
  "crates/core/src/review.rs",
  "crates/core/src/lib.rs",
  "crates/web/src/skill.md",
] as const;

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export const digest = (): string =>
  [
    ...INPUTS.map((f) => `${sha(readFileSync(`${ROOT}${f}`))}  ${f}\n`),
    `${sha(JSON.stringify(cases()))}  ${HERE}cases.ts: cases()\n`,
  ].join("");

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(digest());
