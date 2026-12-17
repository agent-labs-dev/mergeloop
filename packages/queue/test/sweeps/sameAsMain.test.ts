// A differential against main: with no cut and no fault, this queue's every observable result
// (events in order, every exit whole, comments, labels, each trunk's lane as stored with every
// entry whole, marks, jobs, what GitHub was asked to write) is main's for the same input. Run once on main with `DIFF_OUT=<file>`, which writes
// each scenario's outcome, then here with `DIFF_AGAINST=<file>`, which compares each to main's.
// The scenarios: the crash-safety corpus played whole, and generated shapes of one or two trunks,
// stacks of two or three, the stored entry and the unit read differing (a layer added on top, a
// layer unstacked keeping its label, the stack retargeted to the other trunk, a layer moved alone
// to it), forks and not, with each of the sync's endings (a fork layer joining the stack, a fork
// blocked behind its trunk, a queued fork pushed to).
import { appendFileSync, readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { outcome, scenarios } from "../support/crashSafety.ts";
import { type Env, type Run, seed } from "../support/Run.ts";
import { generated } from "../support/shapes.ts";

const OUT = process.env.DIFF_OUT;
const AGAINST = process.env.DIFF_AGAINST;

/**
 * The deliberate differences, by scenario name: none for an uncut run but those listed. A sync
 * ending's label write GitHub refuses: main's sync sets the unit aside and syncs on, and decides it
 * again next tick; here its mark stays, as some of its labels may be written, and holds the repo
 * until its labels are written, so a PR labelled meanwhile is queued after, and each tick writes the
 * ending's labels again.
 */
const DIFFERS: ReadonlyArray<string> = [
  "refused: a fork layer's ejection, its trigger removal refused for three minutes",
  // A run acts only for its enqueue: once the sync ejects its PR, it retires without a word.
  // Main's run lived on: a second exit, `cancelled`, and a comment that the label was removed.
  "running: forkStackHere, sandbox",
  "running: forkStackThere, sandbox",
  // So with GitHub's merge pending: main's run saw it land and said "Merged as" after the
  // ejection; here it asks after the merge no more, and records nothing past the ejection.
  "running: forkStackHere, mergeStatus",
  "running: forkStackThere, mergeStatus",
];

const named = new Set(scenarios.map((s) => s.name));
const all = [
  ...scenarios.map((s) => ({ name: s.name, scenario: s })),
  ...generated()
    .filter((g) => !named.has(g.name))
    .map((g) => ({ name: g.name, scenario: { name: g.name, make: g.make, seed: g.seed } })),
];

const main =
  AGAINST === undefined
    ? new Map<string, unknown>()
    : new Map(
        readFileSync(AGAINST, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l) as { name: string; outcome: unknown })
          .map((r) => [r.name, r.outcome] as const),
      );

describe.skipIf(OUT === undefined && AGAINST === undefined)("with no cut, the same as main", () => {
  for (const { name, scenario } of all) {
    it.effect(name, () =>
      Effect.gen(function* () {
        const { make, seed: before } = scenario as {
          make: () => Run;
          seed?: (run: Run) => Effect.Effect<void, unknown, Env>;
        };
        const run = make();
        const played = yield* Effect.provide(
          Effect.gen(function* () {
            yield* TestClock.setTime(0);
            if (before !== undefined) yield* seed(before(run));
            yield* run.webhook();
            yield* run.quiet();
            const store = yield* RepoStore;
            // Each trunk's lane as stored, every entry whole, empty lanes too; and every exit whole.
            const lanes = (yield* store.lanes).map((l) => [l.trunk, l.lane]);
            const exits = yield* store.exits(
              {
                limit: 1000,
                outcomes: [],
                days: Option.none(),
                before: Option.none(),
                author: Option.none(),
                pr: Option.none(),
              },
              Number.MAX_SAFE_INTEGER,
            );
            return { outcome: yield* outcome(run), lanes, exits };
          }),
          run.layer,
        );
        // A job's id names its repo (`R/…`) from #510 on: the one known difference, taken out.
        const seen = JSON.parse(
          JSON.stringify({ ...played, log: run.gh.log }).replaceAll('"R/', '"'),
        ) as unknown;
        if (OUT !== undefined) appendFileSync(OUT, `${JSON.stringify({ name, outcome: seen })}\n`);
        if (AGAINST !== undefined && main.has(name) && !DIFFERS.includes(name)) {
          expect(seen).toEqual(main.get(name));
        }
      }).pipe(Effect.provide(TestClock.layer())),
    );
  }
});
