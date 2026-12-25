// Generated: the review gate's rule in `Pending` holds when one step takes another's writes
// (`absorb`), and `showNow` shows nothing a write covers while any PR it covers has rows to commit.
// Over every pair of steps: the same decision key or another, a write about one PR or about two,
// rows filed or not by each.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GitHub } from "@mergeloop/github";
import { Pending } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

const pr = (n: number) => n as PrNumber;

interface Side {
  readonly key: string;
  readonly prs: ReadonlyArray<number>;
  readonly rows: boolean;
}

/** What a step files: a decision for PR 1 (and PR 2 with it), its rows if any, and a write. */
const file = (p: Pending, name: string, side: Side, shown: Array<string>, rows: Array<string>) => {
  for (const n of side.prs) {
    p.gate.decide(pr(n), side.key);
    if (side.rows)
      p.gate.writeRows(
        pr(n),
        Effect.sync(() => void rows.push(`${name}:${n}`)),
      );
  }
  p.gate.afterCommit(
    side.prs.map(pr),
    Effect.sync(() => void shown.push(name)),
  );
};

/** What the step would do at its commit: its rows, then what it shows. */
const committed = (p: Pending) =>
  Effect.gen(function* () {
    const inner = p as unknown as {
      writes: ReadonlyArray<{ write: Effect.Effect<void> }>;
      after: ReadonlyArray<{ write: Effect.Effect<void> }>;
    };
    for (const w of inner.writes) yield* w.write;
    for (const a of inner.after) yield* a.write;
  });

const SIDES: ReadonlyArray<Side> = ["k", "j"].flatMap((key) =>
  [[1], [1, 2]].flatMap((prs) => [true, false].map((rows) => ({ key, prs, rows }))),
);
const pairs = SIDES.flatMap((first) => SIDES.map((second) => ({ first, second })));
const name = ({ key, prs, rows }: Side) => `${key}[${prs.join(",")}]${rows ? "+rows" : ""}`;

describe("one step taking another's gate writes", () => {
  it.effect.each(pairs.map((c) => ({ ...c, a: name(c.first), b: name(c.second) })))(
    "shows GitHub the later filing about each PR, and files a decision's rows once: $a then $b",
    ({ first, second }) =>
      Effect.gen(function* () {
        const shown: Array<string> = [];
        const rows: Array<string> = [];
        const p = new Pending("a", 100);
        const other = new Pending("b", 100);
        file(p, "first", first, shown, rows);
        file(other, "second", second, shown, rows);
        p.absorb(other);
        yield* committed(p);
        // The second's write covers PR 1: it replaces the first's, which covers PR 1 too.
        expect(shown).toEqual(["second"]);
        // Rows: a PR decided anew has only the second's; the same decision, the first's, once.
        const expected: Array<string> = [];
        for (const n of [1, 2]) {
          const inFirst = first.prs.includes(n);
          const inSecond = second.prs.includes(n);
          if (inSecond && second.rows) {
            if (inFirst && first.key === second.key) {
              if (first.rows) expected.push(`first:${n}`);
            } else expected.push(`second:${n}`);
          } else if (inSecond && inFirst && first.key === second.key && first.rows) {
            expected.push(`first:${n}`);
          } else if (!inSecond && inFirst && first.rows) {
            expected.push(`first:${n}`);
          }
        }
        expect(rows.sort()).toEqual(expected.sort());
      }),
  );
});

describe("a write shown before a merge", () => {
  it.effect.each(
    [
      { prs: [1], rowsOn: [] as ReadonlyArray<number>, shows: true },
      { prs: [1], rowsOn: [1], shows: false },
      { prs: [1, 2], rowsOn: [], shows: true },
      { prs: [1, 2], rowsOn: [1], shows: false },
      { prs: [1, 2], rowsOn: [2], shows: false },
      { prs: [1, 2], rowsOn: [1, 2], shows: false },
    ].map((c) => ({ ...c, of: c.prs.join(","), on: c.rowsOn.join(",") || "none" })),
  )("is shown only while none of its PRs has rows to commit: [$of], rows on $on", (c) =>
    Effect.gen(function* () {
      const shown: Array<string> = [];
      const p = new Pending("a", 100);
      for (const n of c.prs) p.gate.decide(pr(n), "k");
      for (const n of c.rowsOn) p.gate.writeRows(pr(n), Effect.void);
      p.gate.afterCommit(
        c.prs.map(pr),
        Effect.sync(() => void shown.push("pass")),
      );
      const exit = yield* Effect.exit(
        p.showNow([pr(1)]).pipe(Effect.provideService(GitHub, {} as never)),
      );
      expect(Exit.isSuccess(exit)).toBe(c.shows);
      expect(shown).toEqual(c.shows ? ["pass"] : []);
    }),
  );
});
