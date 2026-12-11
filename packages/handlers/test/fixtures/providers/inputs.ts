// What `expected.jsonl` was made from: everything whose change could change what the Rust sends
// or answers, each with its SHA-256. `regenerate.sh` writes `inputs.sha256`; `providers.test.ts`
// fails when one no longer matches, so answers the Rust never gave for these cases fail the build.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cases } from "./cases.ts";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const HERE = "packages/handlers/test/fixtures/providers/";

export const INPUTS = [
  `${HERE}Cargo.lock`,
  `${HERE}Cargo.toml`,
  `${HERE}src/main.rs`,
  `${HERE}src/keys.rs`,
  "crates/resolver/src/keys.rs",
  "crates/resolver/src/chatgpt.rs",
  "crates/core/src/lib.rs",
] as const;

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export const digest = (): string =>
  [
    ...INPUTS.map((f) => `${sha(readFileSync(`${ROOT}${f}`))}  ${f}\n`),
    `${sha(JSON.stringify(cases().map(({ ours: _, ...c }) => c)))}  ${HERE}cases.ts: cases()\n`,
  ].join("");

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(digest());
