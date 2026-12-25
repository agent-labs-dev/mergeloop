// The statistics routes against the Rust, on the histories of `fixtures/stats/histories.ts`:
// what `/history/stats` and `/history/review` answer each query of each, byte for byte, beside
// what the Rust program of `fixtures/stats/` answers, which runs the Rust's own code over the
// store's SQL as Postgres runs it.
//
// Two differences are on purpose. The first: a run's model. The Rust's history read each run from
// its job's event, and an event from before jobs named their model has none; ours reads the
// proxy's record of the job, which always names the grant's. The histories' runs are written as
// a requester writes them (`runOf`), such a run under the model `unnamed`, where the Rust's is
// null.
//
// The second: a sum of floats. Postgres sums `avg(float8)` one
// value at a time, in an order it does not promise; SQLite (and D1) sum with compensation. So a
// step's mean and a run group's cost can differ in their last digits, and where they do, ours is
// the exact sum rounded once (the program's `exact`) and the Rust's is not. Every other number,
// every order, every null, every count is the Rust's to the byte, but for serde's `1.0`. The
// emulation orders names as production's collation does case (set aside) but not punctuation,
// and computes a percentile without the fused multiply-add PostgreSQL uses on arm64: see
// `src/index.ts` for both, with the other differences.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { compare, expected, verdicts } from "./fixtures/stats/compare.ts";
import { store, web } from "./fixtures/stats/extract.ts";
import { histories } from "./fixtures/stats/histories.ts";
import { digest } from "./fixtures/stats/inputs.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (f: string) => readFileSync(`${ROOT}${f}`, "utf8");
const STATS = "packages/handlers/test/fixtures/stats/";

/** The value at `path` (`/steps/1/mean_secs`) of `json`. */
const at = (json: unknown, path: string): unknown =>
  path
    .split("/")
    .filter((k) => k !== "")
    .reduce((o: unknown, k) => (o as Record<string, unknown>)[k], json);

/** Where a float sum may differ: a step's mean, a run group's cost. */
const SUMS = /^\/(steps\/\d+\/mean_secs|llms\/\d+\/(rebase|fix|review)\/cost_usd)$/;

/** A run the Rust has no model for, which is the grant's in ours (`runOf` writes `unnamed`). */
const unnamed = (d: { readonly path: string; readonly ts: unknown; readonly rust: unknown }) =>
  /^\/llms\/\d+\/model$/.test(d.path) && d.rust === null && d.ts === "unnamed";

describe("the statistics, against the Rust", () => {
  it.effect("answer every query of every history as the Rust's, but for exact sums", () =>
    Effect.gen(function* () {
      const compared = yield* compare();
      const queries = histories().reduce((n, h) => n + h.queries.length, 0);
      expect(compared.length).toBe(2 * queries);
      expect(compared.length).toBe(expected().length);
      const exact = new Map(
        readFileSync(`${ROOT}${STATS}expected.jsonl`, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map(
            (l) =>
              JSON.parse(l) as { history: string; query: number; route: string; exact: string },
          )
          .map((e) => [`${e.history} ${e.query} ${e.route}`, JSON.parse(e.exact) as unknown]),
      );
      const all = verdicts(compared);
      // The histories reach a run with no model: the difference is shown, not assumed away.
      expect(all.some(unnamed)).toBe(true);
      const found = all.filter((d) => !unnamed(d));
      const otherwise = found.filter((d) => !SUMS.test(d.path));
      expect(otherwise).toEqual([]);
      // Where a sum differs, ours is the exact one and the Rust's is not.
      for (const d of found) {
        const e = at(exact.get(d.at), d.path);
        expect([d.at, d.path, d.ts]).toEqual([d.at, d.path, e]);
        expect(d.rust).not.toBe(e);
      }
      // The histories reach the sums: the difference is shown, not assumed away.
      expect(found.length).toBeGreaterThan(0);
    }),
  );
});

describe("the Rust program", () => {
  it("copies the Rust's code as it is now", () => {
    // Else run `fixtures/stats/regenerate.sh`.
    expect(web()).toBe(read(`${STATS}src/web.rs`));
    expect(store()).toBe(read(`${STATS}store.sql.txt`));
  });

  it("ran on every input it says it ran on", () => {
    expect(digest()).toBe(read(`${STATS}inputs.sha256`));
  });

  it("runs on the workspace's serde", () => {
    // Every package both locks hold, one version: the Rust's serde, not a newer one.
    const versions = (lock: string) =>
      new Map(
        [...lock.matchAll(/^name = "([^"]+)"\nversion = "([^"]+)"/gm)].map((m) => [m[1], m[2]]),
      );
    const fixture = versions(read(`${STATS}Cargo.lock`));
    const workspace = versions(read("Cargo.lock"));
    expect(fixture.get("serde")).toBe(workspace.get("serde"));
    expect(fixture.get("serde_json")).toBe(workspace.get("serde_json"));
    for (const [name, version] of fixture) {
      if (workspace.has(name)) expect(version, name).toBe(workspace.get(name));
    }
  });
});
