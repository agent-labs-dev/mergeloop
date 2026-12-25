import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import type * as J from "../src/job.ts";
import * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";

const request: J.Request = {
  requesterTag: "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  task: "rebase",
  agent: true,
  publishMode: "move",
  trunk: "main",
  trunkSha: "7".repeat(40),
  base: null,
  upstream: null,
  ontoRef: null,
  baseSha: null,
  update: "rebase",
  settings: {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "medium",
    verify: [],
    settingsUrl: null,
    onPlan: false,
  },
};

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

describe("UpdateBranch owed past MOVE_MS is not sent on rebuild", () => {
  it.effect("does not execute UpdateBranch when rebuilt after MOVE_MS has already elapsed", () =>
    Effect.gen(function* () {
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

      const evicted = yield* Deferred.make<void>();
      const updatesAfterDeadline: Array<number> = [];

      const makeWorld = (evictOnUpdate: boolean): O.World => ({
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
            if (evictOnUpdate)
              return Effect.andThen(Deferred.await(evicted), Effect.die("evicted"));
            updatesAfterDeadline.push(c.update);
            return Effect.succeed({ _tag: "BranchUpdated", attempt: c.attempt, update: c.update });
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
      });

      const one = yield* O.serve(storage, alarm, makeWorld(true));
      yield* one.start(request, "d1");
      // Adapted: a Publisher's word that it has its spec is its own event, since the fix of F10.
      yield* one.event({ _tag: "PublisherFetched", attempt: 1, run: 1 });
      yield* Effect.forkChild(
        one.event({
          _tag: "Prepared",
          attempt: 1,
          run: 1,
          report: { _tag: "Clean", created: "new0" },
        }),
      );
      for (let i = 0; i < 40 && s.job?.phase._tag !== "Moving"; i++) yield* Effect.yieldNow;
      expect(s.job?.phase._tag).toBe("Moving");
      yield* Deferred.succeed(evicted, undefined);

      // Rebuilt past MOVE_MS: no UpdateBranch should be tried past the move deadline.
      yield* TestClock.adjust(R.MOVE_MS + 10_000);
      const two = yield* O.serve(storage, alarm, makeWorld(false));
      s.alarm = null;
      yield* two.alarm;

      expect(updatesAfterDeadline).toEqual([]);
    }),
  );
});
