// While an ending is marked, its step cut or its labels refused, the repo decides nothing: a tick
// that finds the mark only tries to finish it, and a running job's lane step syncs nothing. A PR
// labelled meanwhile waits, unqueued, until the ending's labels can be written; then the next tick
// queues it. Main's sync sets only the refused unit aside (`sameAsMain`, its one named difference).
import { expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const MIN = 60_000;

it.effect("aMarkedEndingHoldsTheTickAndEveryLaneStepUntilItIsFinished", () => {
  const run = Run.onTheLane(
    new Fake((s) => {
      s.required = ["ci"];
      s.addPr(1);
      s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
      s.addForkPr(2);
      s.pr(2).headRepository = Option.some({
        nameWithOwner: "org/r",
        owner: { kind: "Organization" },
      });
      s.checksOn.set("pr-2-v0", new Map([["ci", "Pending"]]));
    }),
  );
  run.withForksLabeled();
  // The fork goes behind its trunk at a minute: its ejection's trigger removal is refused until
  // eight minutes in.
  let refusing = false;
  run.at(MIN, (s) => {
    s.behind.push("pr-2-v0");
    refusing = true;
  });
  run.at(3 * MIN, (s) => {
    s.addPr(3);
    s.pr(3).isDraft = true;
  });
  run.at(8 * MIN, () => {
    refusing = false;
  });
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (refusing && name === "removeLabel" && args[1] === 2 && args[2] === TRIGGER) {
        run.gh.state.failNext.push("removeLabel");
      }
    });
  const marks = Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ pr: number }>`SELECT pr FROM label_heads WHERE label = 'retry-checks:ending'`,
  );
  return Effect.provide(
    Effect.gen(function* () {
      yield* Effect.flatMap(Queue, (q) => q.wake);
      yield* run.alarms(
        Effect.map(Clock.currentTimeMillis, (t) => t >= 7 * MIN),
        2_000,
      );
      expect(yield* marks, "marked").toHaveLength(1);
      expect(yield* run.kinds(3), "nothing decided of a PR labelled meanwhile").toEqual([]);
      yield* run.alarms(
        Effect.map(Clock.currentTimeMillis, (t) => t >= 12 * MIN),
        2_000,
      );
      expect(yield* marks, "finished").toEqual([]);
      expect((yield* run.exits()).filter(([n]) => n === 2).map(([, o]) => o)).toEqual(["ejected"]);
      expect(yield* run.kinds(3)).toContain("enqueued");
    }),
    run.layer,
  );
});
