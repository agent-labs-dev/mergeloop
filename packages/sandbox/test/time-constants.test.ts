// Every time constant in the package is in `test/support/times.ts`, which the generated tests
// take their durations and gaps from: a constant added without it fails here.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { around, CROSSINGS, TIMES } from "./support/times.ts";

const src = new URL("../src/", import.meta.url);

describe("the package's time constants", () => {
  it("are each listed, by file and name, with its value", () => {
    const named = new Set(TIMES.map(([name]) => name));
    const missing: Array<string> = [];
    for (const file of readdirSync(src).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(new URL(file, src), "utf8");
      for (const m of text.matchAll(/\bconst (\w+_MS)\b/g)) {
        const name = `${file.slice(0, -3)} ${m[1]}`;
        if (!named.has(name)) missing.push(name);
      }
    }
    expect(missing).toEqual([]);
  });

  it("are each crossed: just below, at and just above", () => {
    for (const [name, ms] of TIMES)
      for (const d of around(ms)) expect(CROSSINGS, `${name}: ${d}`).toContain(d);
  });
});
