// A queued fork's drop whose trigger removal GitHub refuses, finished by the next tick: recorded
// with its exit; a PR GitHub no longer has leaves with its exit, no label written; and a repo
// GitHub answers it does not find (naming no PR) fails the tick, the mark kept.
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const marks = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql<{ pr: number }>`SELECT pr FROM label_heads WHERE label = 'retry-checks:ending'`,
);

for (const then of ["kept", "deleted", "repoGone"] as const) {
  it.effect(`aQueuedForksDropRefusedOnce${then[0]?.toUpperCase()}${then.slice(1)}`, () => {
    const run = Run.new(
      new Fake((s) => {
        s.addForkPr(1);
        s.pr(1).isDraft = true;
      }),
    );
    run.config = { ...run.config, webhooks: true };
    run.withForksLabeled();
    let refuse = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (refuse && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
          refuse = false;
          run.gh.state.failNext.push("removeLabel");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tryTick();
        expect((yield* run.lane()).length).toBe(1);
        run.gh.state.push(1, "pr-1-v1");
        refuse = true;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tryTick();
        expect(yield* marks).toHaveLength(1);
        if (then === "deleted") run.gh.state.prs.delete(1);
        if (then === "repoGone") {
          run.gh.state.pr(1).state = "CLOSED";
          run.gh.state.notFoundNext.push("pullRequest");
        }
        yield* TestClock.adjust(Duration.minutes(1));
        const ticked = yield* run.tryTick();
        const exits = (yield* run.exits()).filter(([n]) => n === 1).map(([, o]) => o);
        if (then === "repoGone") {
          expect(ticked._tag).toBe("Failure");
          expect(yield* marks).toHaveLength(1);
          expect(exits).toEqual([]);
          return;
        }
        expect(exits).toEqual(["dequeued"]);
        expect(yield* marks).toEqual([]);
        // Its drop's comment says why; no word of leaving follows it.
        expect(run.commentsOn(1).filter((c) => c.startsWith("Left the queue"))).toEqual([]);
      }),
      run.layer,
    );
  });
}
