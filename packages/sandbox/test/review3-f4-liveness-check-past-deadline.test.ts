// The reviewer's round-3 test of R3-F4, as written, with the helpers of their round-2 NF3 test file.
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

describe("R3-F4: a liveness check past its deadlines", () => {
  it.effect(
    "R3-F4: does not send liveness CheckContainer past RUN_MS or JOB_CEILING_MS on non-alarm wakeup",
    () =>
      Effect.gen(function* () {
        // Changed: `s` dropped from the destructuring, unused (the compiler refuses it).
        const { storage, alarm } = makeStorage();
        let failChecks = true;
        const sentPastDeadline: Array<R.Command> = [];
        const world: O.World = {
          run: (c) => {
            if (c._tag === "AcquireLease")
              return Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt });
            if (c._tag === "ReadPr")
              return Effect.succeed({ _tag: "PrRead", attempt: c.attempt, pr });
            if (c._tag === "StartContainer")
              return Effect.succeed({ _tag: "ContainerStarted", attempt: c.attempt, run: c.run });
            if (c._tag === "CheckContainer") {
              if (failChecks) return Effect.fail("unanswered");
              sentPastDeadline.push(c);
            }
            return Effect.succeed(undefined);
          },
        };
        const obj = yield* O.serve(storage, alarm, world);
        yield* obj.start(request("review"), "d1");
        yield* obj.event({ _tag: "SpecFetched", attempt: 1, run: 1 });
        // Tick at 30s owes a liveness CheckContainer (inactivityTimeoutMs = 90m) that fails.
        yield* TestClock.adjust(R.TICK_MS);
        yield* obj.alarm;
        // Advance past JOB_CEILING_MS; non-alarm wakeup arrives before alarm.
        yield* TestClock.adjust(R.JOB_CEILING_MS);
        failChecks = false;
        yield* obj.event({ _tag: "Cancel", digest: "wrong-digest" });
        expect(sentPastDeadline).toEqual([]);
      }),
  );
});
