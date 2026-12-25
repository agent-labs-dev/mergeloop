// The reviewer's round-3 test of R3-F2, as written.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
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

describe("R3-F2: runner_owed stays bounded during a failing Stopping outage", () => {
  it.effect("bounds runner_owed rows over 2 minutes when StopContainer/CheckContainer fail", () =>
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
        purge: () => Effect.void,
        transaction: (e) => Semaphore.withPermit(lock, e),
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
      const world: O.World = {
        run: (c) =>
          c._tag === "AcquireLease"
            ? Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt })
            : c._tag === "ReadPr"
              ? Effect.succeed({ _tag: "PrRead", attempt: c.attempt, pr })
              : c._tag === "StartContainer"
                ? Effect.succeed({ _tag: "ContainerStarted", attempt: c.attempt, run: c.run })
                : c._tag === "StopContainer" || c._tag === "CheckContainer"
                  ? Effect.fail("container api down")
                  : Effect.succeed(undefined),
      };
      const obj = yield* O.serve(storage, alarm, world);
      yield* obj.start(request, "d1");
      yield* obj.event({ _tag: "SpecFetched", attempt: 1, run: 1 });
      yield* obj.event({ _tag: "Cancel", digest: "d1" });
      let maxOwed = s.owed.length;
      for (let t = 0; t < 2 * 60_000; t += 1_000) {
        yield* TestClock.adjust(1_000);
        const now = yield* Clock.currentTimeMillis;
        if (s.alarm !== null && s.alarm <= now) {
          s.alarm = null;
          yield* obj.alarm;
        }
        maxOwed = Math.max(maxOwed, s.owed.length);
      }
      expect(maxOwed).toBeLessThanOrEqual(6);
    }),
  );
});
