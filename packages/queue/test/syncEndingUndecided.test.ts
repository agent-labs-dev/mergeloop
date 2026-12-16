// Generated: a tick that finds an ending marked decides nothing. A fork ejected for its block, its
// trigger removal refused on two ticks, so its mark stands through the second. Between the ticks it
// joins a stack with other PRs, at each place (alone, bottom, middle, top of a stack of two or
// three), the others queued in one entry, each in its own, or not queued. Through the second tick
// nothing of any other PR changes (no event, exit, comment, label or entry), and GitHub is asked
// for nothing but the tick's read, the marked PR's own state and the ending's label writes. The
// third tick finishes the ejection, and what follows is main's.
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const STACK = 100;
type Others = "oneEntry" | "ownEntries" | "notQueued";

/** The stack `layers`, bottom first, under number `STACK`. */
const stack = (s: State, layers: ReadonlyArray<number>) => {
  s.stacks.set(STACK as never, layers as never);
  layers.forEach((n, i) => {
    const pr = s.pr(n);
    pr.stack = Option.some({ number: STACK as never, baseRefName: "main" });
    pr.baseRefName = i === 0 ? "main" : `pr-${layers[i - 1]}`;
  });
};

const CASES: Array<readonly [string, ReadonlyArray<number>, Others]> = [];
for (const others of ["oneEntry", "ownEntries", "notQueued"] as const) {
  CASES.push(["alone", [], others]);
  for (const size of [2, 3]) {
    const rest = size === 2 ? [2] : [2, 3];
    for (let at = 0; at < size; at++) {
      const where = at === 0 ? "bottom" : at === size - 1 ? "top" : "middle";
      const layers = [...rest.slice(0, at), 1, ...rest.slice(at)];
      CASES.push([`${where}Of${size}`, layers, others]);
    }
  }
}

describe("a read with an ending marked", () => {
  for (const [where, layers, others] of CASES) {
    it.effect(`decidesNothingOfAPrSharingAUnitOrEntryWithIt:${where},others${others}`, () => {
      const rest = layers.length === 0 ? [2, 3] : layers.filter((n) => n !== 1);
      const run = Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addForkPr(1);
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
          s.pr(1).headRepository = Option.some({
            nameWithOwner: "org/r",
            owner: { kind: "Organization" },
          });
          if (others === "oneEntry") {
            s.addStack(STACK, rest, rest);
            for (const n of rest) s.pr(n).isDraft = true;
          } else {
            for (const n of rest) {
              s.addPr(n);
              s.pr(n).isDraft = true;
              if (others === "notQueued") s.pr(n).labels = [];
            }
          }
        }),
      );
      run.withForksLabeled();
      let refusals = 0;
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          if (refusals > 0 && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
            refusals -= 1;
            run.gh.state.failNext.push("removeLabel");
          }
        });
      const marks = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql<{ pr: number }>`SELECT pr FROM label_heads WHERE label = 'retry-checks:ending'`,
      );
      return Effect.provide(
        Effect.gen(function* () {
          refusals = 1;
          yield* run.tryTick();
          expect(yield* marks, "marked").toHaveLength(1);
          if (layers.length > 0) stack(run.gh.state, layers);
          const before = {
            events: (yield* run.events()).filter(([n]) => rest.includes(n)),
            exits: (yield* run.exits()).filter(([n]) => rest.includes(n)),
            comments: rest.map((n) => run.commentsOn(n)),
            labels: rest.map((n) => run.labels(n)),
            lane: JSON.stringify(yield* run.lane()),
          };
          refusals = 1;
          yield* TestClock.adjust(Duration.minutes(1));
          const asked = run.calls;
          const calls: Array<string> = [];
          const before2 = run.onCall;
          run.onCall = (n, name, args) =>
            Effect.gen(function* () {
              if (before2 !== undefined) yield* before2(n, name, args);
              calls.push(`${name} ${String(args[1] ?? "")}`);
            });
          yield* run.tryTick();
          run.onCall = before2;
          expect(run.calls).toBeGreaterThan(asked);
          expect(
            calls.filter(
              (c) =>
                c !== "snapshot " &&
                !c.startsWith("snapshot") &&
                c !== "pullRequest 1" &&
                c !== "addLabel 1" &&
                c !== "removeLabel 1",
            ),
            "asked of GitHub with a mark",
          ).toEqual([]);
          expect(yield* marks, "still marked").toHaveLength(1);
          if (layers.length > 0) {
            expect((yield* run.events()).filter(([n]) => rest.includes(n))).toEqual(before.events);
            expect((yield* run.exits()).filter(([n]) => rest.includes(n))).toEqual(before.exits);
            expect(rest.map((n) => run.commentsOn(n))).toEqual(before.comments);
            expect(rest.map((n) => run.labels(n))).toEqual(before.labels);
            expect(JSON.stringify(yield* run.lane())).toEqual(before.lane);
          }
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tryTick();
          expect(yield* marks, "finished").toEqual([]);
        }),
        run.layer,
      );
    });
  }
});
