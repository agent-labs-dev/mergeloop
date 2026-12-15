// The workspace packages with sweeps (a `test:sweeps` script), as a JSON array of their names: the
// matrix of CI's `ts-sweeps` job.
//   node scripts/sweeps-packages.mjs
import { existsSync, readdirSync, readFileSync } from "node:fs";

const names = [];
for (const dir of ["apps", "packages"])
  for (const d of readdirSync(dir)) {
    const file = `${dir}/${d}/package.json`;
    if (!existsSync(file)) continue;
    const p = JSON.parse(readFileSync(file, "utf8"));
    if (p.scripts?.["test:sweeps"] !== undefined) names.push(p.name);
  }
if (names.length === 0) throw new Error("no package has sweeps");
console.log(JSON.stringify(names.sort()));
