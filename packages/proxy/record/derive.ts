// Writes `src/shapes.json`, the closed shape of every recorded request (`src/shape.ts`), from
// `recordings/`. Run after a re-record, then format it as the repo does, so the diff it makes is
// the shapes' alone, which is what review reads:
//   node record/derive.ts && pnpm exec biome format --write src/shapes.json
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { derive, type Recorded } from "../src/shape.ts";

const here = new URL(".", import.meta.url).pathname;

/** Every request in `recordings/`, in file order. */
export const recorded = (dir = join(here, "..", "recordings")): Array<Recorded> =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap(
      (f) =>
        (JSON.parse(readFileSync(join(dir, f), "utf8")) as { requests: Array<Recorded> }).requests,
    );

if (import.meta.main) {
  writeFileSync(
    join(here, "..", "src", "shapes.json"),
    `${JSON.stringify(derive(recorded()), null, 2)}\n`,
  );
}
