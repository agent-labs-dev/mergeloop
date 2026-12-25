import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import type * as J from "../src/job.ts";
import * as O from "../src/RunnerObject.ts";
import type * as R from "../src/runner.ts";

const request: J.Request = {
  requesterTag: "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  task: "review",
  // Changed: params added, as a review now requires (R3-F5).
  params: {
    answered: [],
    sent_back: [],
    since: null,
    reviewed: null,
    depth: "standard",
    max_turns: 100,
  },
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

interface State {
  job: R.Job | undefined;
  owed: Array<O.Owed>;
  nextId: number;
  last: number;
  alarm: number | null;
}

const makeStorage = () => {
  const s: State = { job: undefined, owed: [], nextId: 1, last: 0, alarm: null };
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

describe("alarm stays armed while owed commands remain", () => {
  it.effect(
    "keeps an alarm armed when GitHubUnavailable drops the record with ReleaseLease owed",
    () =>
      Effect.gen(function* () {
        const { s, storage, alarm } = makeStorage();
        const world: O.World = {
          run: (c) => {
            if (c._tag === "AcquireLease")
              return Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt });
            if (c._tag === "ReadPr")
              return Effect.succeed({ _tag: "GitHubUnavailable", attempt: c.attempt });
            // Simulate Durable Object eviction right as Revoke/ReleaseLease is about to run.
            if (c._tag === "Revoke") return Effect.die("evicted before Revoke/ReleaseLease");
            return Effect.succeed(undefined);
          },
        };
        const obj = yield* O.serve(storage, alarm, world);
        yield* Effect.exit(obj.start(request, "d1"));
        // Record is gone, Revoke and ReleaseLease are still owed in SQLite:
        expect(s.job).toBeUndefined();
        // Adapted: a failing Revoke no longer holds up the ReleaseLease behind it, which ran.
        expect(s.owed.map((o) => o.command._tag)).toEqual(["Revoke"]);
        // Without an alarm set in Durable Object storage, workerd will never wake the object
        // to run Revoke and ReleaseLease.
        expect(s.alarm).not.toBeNull();
      }),
  );

  it.effect("keeps an alarm armed when Purge is owed after the record is dropped", () =>
    Effect.gen(function* () {
      const { s, storage, alarm } = makeStorage();
      let evictOnRevoke = false;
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
          if (c._tag === "Deliver") return Effect.succeed({ _tag: "Ack", attempt: c.attempt });
          if (c._tag === "Revoke" && evictOnRevoke) return Effect.die("evicted before Purge");
          return Effect.succeed(undefined);
        },
      };
      const obj = yield* O.serve(storage, alarm, world);
      yield* obj.start(request, "d1");
      yield* obj.event({ _tag: "SpecFetched", attempt: 1, run: 1 });
      yield* obj.event({
        _tag: "Done",
        attempt: 1,
        run: 1,
        result: { _tag: "Output", output: "{}" },
      });
      expect(s.job?.phase._tag).toBe("Delivered");
      evictOnRevoke = true;
      yield* TestClock.adjust(7 * 24 * 60 * 60_000);
      s.alarm = null;
      yield* Effect.exit(obj.alarm);
      expect(s.job).toBeUndefined();
      // Adapted: a failing Revoke no longer holds up the ReleaseLease and Purge behind it, which ran.
      expect(s.owed.map((o) => o.command._tag)).toEqual(["Revoke"]);
      // No alarm is set, so Purge will never run on its own after eviction.
      expect(s.alarm).not.toBeNull();
    }),
  );
});
