import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import type * as J from "../src/job.ts";
import * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";

// Changed: the result cast, as the shape now depends on the task (R3-F5).
const request = (task: J.Task): J.Request =>
  ({
    requesterTag: "queue",
    installationId: 7,
    repoId: 42,
    requesterId: "w1",
    prNumber: 5,
    expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
    task,
    // Changed: a review's params added, as it now requires (R3-F5).
    ...(task === "review"
      ? {
          params: {
            answered: [],
            sent_back: [],
            since: null,
            reviewed: null,
            depth: "standard",
            max_turns: 100,
          },
        }
      : {}),
    agent: true,
    publishMode: "move",
    trunk: "main",
    trunkSha: "7".repeat(40),
    base: null,
    upstream: null,
    update: "rebase",
    settings: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "medium",
      verify: [],
      settingsUrl: null,
      onPlan: false,
    },
  }) as J.Request;

const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
};

const makeStorage = () => {
  const s = {
    job: undefined as R.Job | undefined,
    owed: [] as Array<O.Owed>,
    nextId: 1,
    last: 0,
    alarm: null as number | null,
  };
  const lock = Semaphore.makeUnsafe(1);
  const storage: O.Storage = {
    job: Effect.sync(() => s.job),
    putJob: (job) =>
      Effect.sync(() => {
        s.job = job;
      }),
    owed: Effect.sync(() => [...s.owed]),
    owe: (cs, at) =>
      Effect.sync(() => {
        for (const command of cs) s.owed.push({ id: s.nextId++, command, at, tries: 0 });
      }),
    retry: (id, at) =>
      Effect.sync(() => {
        s.owed = s.owed.map((o) => (o.id === id ? { ...o, at, tries: o.tries + 1 } : o));
      }),
    strike: (id) =>
      Effect.sync(() => {
        s.owed = s.owed.filter((o) => o.id !== id);
      }),
    lastAttempt: Effect.sync(() => s.last),
    setLastAttempt: (n) =>
      Effect.sync(() => {
        s.last = n;
      }),
    purge: (attempt) =>
      Effect.sync(() => {
        if (s.job !== undefined && s.job.attempt > attempt) return;
        s.job = undefined;
      }),
    transaction: (effect) => Semaphore.withPermit(lock, effect),
  };
  const alarm: O.Alarm = {
    get: Effect.sync(() => s.alarm),
    set: (at) =>
      Effect.sync(() => {
        s.alarm = at;
      }),
    delete: Effect.sync(() => {
      s.alarm = null;
    }),
  };
  return { s, storage, alarm };
};

describe("Property 7: commands past deadline or superseded by a later update are not sent", () => {
  it.effect("does not send ReadBranch past CONFIRM_MS when woken by a non-alarm call", () =>
    Effect.gen(function* () {
      const { s, storage, alarm } = makeStorage();
      let failReads = true;
      const readsPastDeadline: Array<number> = [];
      let deadline = 0;

      const world: O.World = {
        run: (c) => {
          if (c._tag === "AcquireLease")
            return Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt });
          if (c._tag === "ReadPr")
            return Effect.succeed({ _tag: "PrRead", attempt: c.attempt, pr });
          if (c._tag === "StartContainer")
            return Effect.succeed({ _tag: "ContainerStarted", attempt: c.attempt, run: c.run });
          if (c._tag === "CheckContainer")
            return Effect.succeed({
              _tag: "ContainerStatus",
              attempt: c.attempt,
              run: c.run,
              check: c.check,
              running: false,
            });
          if (c._tag === "UpdateBranch")
            return Effect.succeed({
              _tag: "BranchUpdateFailed",
              attempt: c.attempt,
              update: c.update,
            });
          if (c._tag === "ReadBranch") {
            if (failReads) return Effect.fail("unanswered");
            if (deadline > 0) readsPastDeadline.push(c.read);
            return Effect.succeed({
              _tag: "BranchRead",
              attempt: c.attempt,
              read: c.read,
              sha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
            });
          }
          return Effect.succeed(undefined);
        },
      };

      const obj = yield* O.serve(storage, alarm, world);
      yield* obj.start(request("rebase"), "d1");
      yield* obj.event({ _tag: "PublisherFetched", attempt: 1, run: 1 });
      yield* obj.event({
        _tag: "Prepared",
        attempt: 1,
        run: 1,
        report: { _tag: "Clean", created: "new0" },
      });
      // UpdateBranch(1) failed -> Moving:waiting. Advance past MOVE_MS -> Moving:confirming, owes ReadBranch.
      yield* TestClock.adjust(R.MOVE_MS);
      yield* obj.alarm;
      expect(R.stateOf(s.job as R.Job)).toBe("Moving:confirming");
      deadline = ((s.job as R.Job).phase as Extract<R.Phase, { _tag: "Moving" }>).deadline;

      // Advance past CONFIRM_MS; now a non-alarm call (Cancel, ignored by Moving:confirming)
      // triggers drain before alarm runs.
      yield* TestClock.adjust(R.CONFIRM_MS + 10_000);
      failReads = false;
      yield* obj.event({ _tag: "Cancel", digest: "d1" });

      expect(readsPastDeadline).toEqual([]);
    }),
  );

  it.effect("does not send Deliver past NOTIFY_FOR_MS when woken by a non-alarm call", () =>
    Effect.gen(function* () {
      const { s, storage, alarm } = makeStorage();
      let failDeliver = true;
      let deliveriesPastDeadline = 0;

      const world: O.World = {
        run: (c) => {
          if (c._tag === "AcquireLease")
            return Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt });
          if (c._tag === "ReadPr")
            return Effect.succeed({ _tag: "PrRead", attempt: c.attempt, pr });
          if (c._tag === "StartContainer")
            return Effect.succeed({ _tag: "ContainerStarted", attempt: c.attempt, run: c.run });
          if (c._tag === "CheckContainer")
            return Effect.succeed({
              _tag: "ContainerStatus",
              attempt: c.attempt,
              run: c.run,
              check: c.check,
              running: false,
            });
          if (c._tag === "Deliver") {
            if (failDeliver) return Effect.fail("unanswered");
            deliveriesPastDeadline++;
            return Effect.succeed(undefined);
          }
          return Effect.succeed(undefined);
        },
      };

      const obj = yield* O.serve(storage, alarm, world);
      yield* obj.start(request("review"), "d1");
      yield* obj.event({ _tag: "SpecFetched", attempt: 1, run: 1 });
      yield* obj.event({
        _tag: "Done",
        attempt: 1,
        run: 1,
        result: { _tag: "Output", output: "{}" },
      });
      expect(R.stateOf(s.job as R.Job)).toBe("Notifying");

      // Advance past NOTIFY_FOR_MS (24h); a non-alarm call triggers drain before alarm runs.
      yield* TestClock.adjust(R.NOTIFY_FOR_MS + 10_000);
      failDeliver = false;
      yield* obj.event({ _tag: "Cancel", digest: "d1" });

      expect(deliveriesPastDeadline).toBe(0);
    }),
  );

  it.effect(
    "does not re-send stale UpdateBranch(1) once Moving:updating has moved to update 2",
    () =>
      Effect.gen(function* () {
        const { s, storage, alarm } = makeStorage();
        let failUpdate1 = true;
        const sentUpdates: Array<number> = [];

        const world: O.World = {
          run: (c) => {
            if (c._tag === "AcquireLease")
              return Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt });
            if (c._tag === "ReadPr")
              return Effect.succeed({ _tag: "PrRead", attempt: c.attempt, pr });
            if (c._tag === "StartContainer")
              return Effect.succeed({ _tag: "ContainerStarted", attempt: c.attempt, run: c.run });
            if (c._tag === "CheckContainer")
              return Effect.succeed({
                _tag: "ContainerStatus",
                attempt: c.attempt,
                run: c.run,
                check: c.check,
                running: false,
              });
            if (c._tag === "UpdateBranch") {
              sentUpdates.push(c.update);
              if (failUpdate1) return Effect.fail("unanswered");
              return Effect.succeed({
                _tag: "BranchUpdateFailed",
                attempt: c.attempt,
                update: c.update,
              });
            }
            if (c._tag === "ReadBranch")
              return Effect.succeed({
                _tag: "BranchRead",
                attempt: c.attempt,
                read: c.read,
                sha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
              });
            return Effect.succeed(undefined);
          },
        };

        const obj = yield* O.serve(storage, alarm, world);
        yield* obj.start(request("rebase"), "d1");
        yield* obj.event({ _tag: "PublisherFetched", attempt: 1, run: 1 });
        yield* obj.event({
          _tag: "Prepared",
          attempt: 1,
          run: 1,
          report: { _tag: "Clean", created: "new0" },
        });
        // UpdateBranch(1) fails at t = 0 (at = 5s), t = 5s (at = 15s), t = 15s (at = 35s).
        // Now UpdateBranch(1).at (35s) > Moving:updating's TICK_MS alarm (30s).
        expect(sentUpdates).toEqual([1]);
        yield* TestClock.adjust(5_000);
        yield* obj.event({ _tag: "Cancel", digest: "d1" });
        yield* TestClock.adjust(10_000);
        yield* obj.event({ _tag: "Cancel", digest: "d1" });
        expect(sentUpdates).toEqual([1, 1, 1]);

        // At t = 30s, alarm moves Moving:updating -> Moving:reading -> ReadBranch(a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0) ->
        // Moving:updating (updates = 2). UpdateBranch(1) was skipped because its at = 35s > 30s.
        // UpdateBranch(2) runs and fails (or is still owed); if UpdateBranch(2) is unanswered,
        // at t = 35s stale UpdateBranch(1) becomes due in Moving:updating (updates = 2) and is sent!
        yield* TestClock.adjust(15_000);
        yield* obj.alarm;
        expect(R.stateOf(s.job as R.Job)).toBe("Moving:updating");
        expect(((s.job as R.Job).phase as Extract<R.Phase, { _tag: "Moving" }>).updates).toBe(2);

        // Advance to t = 35s: UpdateBranch(1) is now due while updates === 2!
        failUpdate1 = false;
        yield* TestClock.adjust(5_000);
        yield* obj.event({ _tag: "Cancel", digest: "d1" });

        // UpdateBranch(1) MUST NOT be sent once the job has moved on to update 2!
        expect(sentUpdates.slice(3)).not.toContain(1);
        void s;
      }),
  );
});
