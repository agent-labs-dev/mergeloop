// The workspace packages with sweeps (a `test:sweeps` script), as a JSON array of CI's `ts-sweeps`
// matrix entries: one for each of a package's shards. A package splits its sweep files over
// `sweepShards` jobs (one by default), each run as `test:sweeps --shard=<shard>/<shards>`, so no
// job of one package's sweeps comes near the job's time limit.
//   node scripts/sweeps-packages.mjs
import { existsSync, readdirSync, readFileSync } from "node:fs";

const entries = [];
for (const dir of ["apps", "packages"])
  for (const d of readdirSync(dir)) {
    const file = `${dir}/${d}/package.json`;
    if (!existsSync(file)) continue;
    const p = JSON.parse(readFileSync(file, "utf8"));
    if (p.scripts?.["test:sweeps"] === undefined) continue;
    const shards = p.sweepShards ?? 1;
    for (let shard = 1; shard <= shards; shard++) {
      const name = shards === 1 ? p.name : `${p.name} ${shard}/${shards}`;
      entries.push({ name, package: p.name, shard, shards });
    }
  }
if (entries.length === 0) throw new Error("no package has sweeps");
entries.sort((a, b) => a.name.localeCompare(b.name));
console.log(JSON.stringify(entries));
