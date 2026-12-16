// A differential against main: with no cut and no fault, this queue's every observable result
// (events in order, exits, comments, labels, each trunk's lane, marks, jobs, what GitHub was asked
// to write) is main's for the same input. Run once on main with `DIFF_OUT=<file>`, which writes
// each scenario's outcome, then here with `DIFF_AGAINST=<file>`, which compares each to main's.
// The scenarios: the crash-safety corpus played whole, and generated shapes of one or two trunks,
// stacks of two or three, the stored entry and the unit read differing (a layer added on top, a
// layer unstacked keeping its label, the stack retargeted to the other trunk, a layer moved alone
// to it), forks and not, with each of the sync's endings (a fork layer joining the stack, a fork
// blocked behind its trunk, a queued fork pushed to).
import { appendFileSync, readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { play, scenarios } from "../support/crashSafety.ts";
import { generated } from "../support/shapes.ts";

const OUT = process.env.DIFF_OUT;
const AGAINST = process.env.DIFF_AGAINST;

/** The deliberate differences, by scenario name: none for an uncut run but those listed. */
const DIFFERS: ReadonlyArray<string> = [];

const named = new Set(scenarios.map((s) => s.name));
const all = [
  ...scenarios.map((s) => ({ name: s.name, scenario: s })),
  ...generated()
    .filter((g) => !named.has(g.name))
    .map((g) => ({ name: g.name, scenario: { name: g.name, make: g.make } })),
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
        const whole = yield* play(scenario as never);
        // A job's id names its repo (`R/…`) from #510 on: the one known difference, taken out.
        const seen = JSON.parse(
          JSON.stringify({ outcome: whole.outcome, log: whole.run.gh.log }).replaceAll('"R/', '"'),
        ) as unknown;
        if (OUT !== undefined) appendFileSync(OUT, `${JSON.stringify({ name, outcome: seen })}\n`);
        if (AGAINST !== undefined && main.has(name) && !DIFFERS.includes(name)) {
          expect(seen).toEqual(main.get(name));
        }
      }).pipe(Effect.provide(TestClock.layer())),
    );
  }
});
