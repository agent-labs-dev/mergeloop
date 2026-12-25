// What `expected.jsonl` was made from: everything whose change could change what the Rust sent
// or answered, each with its SHA-256. `regenerate.sh` writes `inputs.sha256`; `stripeRust.test.ts`
// fails when one no longer matches.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cases } from "./cases.ts";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const HERE = "packages/handlers/test/fixtures/stripe/";

export const INPUTS = [
  `${HERE}Cargo.lock`,
  `${HERE}Cargo.toml`,
  `${HERE}src/main.rs`,
  `${HERE}src/stripe.rs`,
  "crates/billing/src/stripe.rs",
] as const;

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export const digest = (): string =>
  [
    ...INPUTS.map((f) => `${sha(readFileSync(`${ROOT}${f}`))}  ${f}\n`),
    `${sha(JSON.stringify(cases()))}  ${HERE}cases.ts: cases()\n`,
  ].join("");

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(digest());
