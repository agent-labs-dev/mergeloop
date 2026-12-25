// What `expected.jsonl` was made from: everything whose change could change what the Rust
// answers, each with its SHA-256. `regenerate.sh` writes `inputs.sha256`; `stats.test.ts` fails
// when one no longer matches, so answers the Rust never gave for these histories fail the build.
// The core files are those the program's code reads: a run's spend, a review's status and
// findings, a step, a person.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { histories } from "./histories.ts";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const HERE = "packages/handlers/test/fixtures/stats/";

export const INPUTS = [
  `${HERE}Cargo.lock`,
  `${HERE}Cargo.toml`,
  `${HERE}src/main.rs`,
  `${HERE}src/pg.rs`,
  `${HERE}src/web.rs`,
  `${HERE}store.sql.txt`,
  "crates/core/src/lane.rs",
  "crates/core/src/review.rs",
  "crates/core/src/spend.rs",
  "crates/core/src/steps.rs",
] as const;

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export const digest = (): string =>
  [
    ...INPUTS.map((f) => `${sha(readFileSync(`${ROOT}${f}`))}  ${f}\n`),
    `${sha(JSON.stringify(histories()))}  ${HERE}histories.ts: histories()\n`,
  ].join("");

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(digest());
