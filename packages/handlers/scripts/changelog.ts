// Writes `src/changelog.json` from `content/changelog/`: `pnpm --filter @mergeloop/handlers changelog` after adding an entry.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { bundle, stems } from "../src/changelog.ts";

const folder = new URL("../../../content/changelog/", import.meta.url);
const out = bundle(
  stems(readdirSync(folder)).map((s) => [s, readFileSync(new URL(`${s}.md`, folder), "utf8")]),
);
if (!Array.isArray(out)) {
  console.error(`content/changelog/${out.stem}.md: ${out.why}`);
  process.exit(1);
}
writeFileSync(
  new URL("../src/changelog.json", import.meta.url),
  `${JSON.stringify(out, null, 2)}\n`,
);
