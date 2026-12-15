// The workspace packages with sweeps (a `test:sweeps` script), as a JSON array of CI's `ts-sweeps`
// matrix: each package once, or in `sweepShards` parts (its `package.json`) as `shard` `i/n`, each
// a job of its own, so no part runs past the job's time.
//   node scripts/sweeps-packages.mjs
import { existsSync, readdirSync, readFileSync } from "node:fs";

const jobs = [];
for (const dir of ["apps", "packages"])
  for (const d of readdirSync(dir)) {
    const file = `${dir}/${d}/package.json`;
    if (!existsSync(file)) continue;
    const p = JSON.parse(readFileSync(file, "utf8"));
    if (p.scripts?.["test:sweeps"] === undefined) continue;
    const n = p.sweepShards ?? 1;
    if (!Number.isInteger(n) || n < 1) throw new Error(`${p.name}: sweepShards is a whole number`);
    for (let i = 1; i <= n; i++) jobs.push({ package: p.name, shard: n === 1 ? "" : `${i}/${n}` });
  }
if (jobs.length === 0) throw new Error("no package has sweeps");
jobs.sort((a, b) => a.package.localeCompare(b.package) || a.shard.localeCompare(b.shard));
console.log(JSON.stringify(jobs));
