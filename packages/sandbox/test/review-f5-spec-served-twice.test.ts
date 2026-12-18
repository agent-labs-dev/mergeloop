import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import * as JR from "../src/JobRunner.ts";
import type * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import * as O from "../src/RunnerObject.ts";
import type * as R from "../src/runner.ts";
import { CREDENTIALS, custodyStore } from "./support/custody.ts";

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

describe("one-time spec is never served twice on replayed StartContainer", () => {
  it.effect(
    "refuses a second spec() call when a replayed StartContainer runs putSpec after spec was served",
    () =>
      Effect.gen(function* () {
        const s = {
          job: undefined as R.Job | undefined,
          owed: [] as Array<O.Owed>,
          nextId: 1,
          last: 0,
          alarm: null as number | null,
          box: undefined as M.Box | undefined,
          spec: undefined as string | undefined,
        };
        const lock = Semaphore.makeUnsafe(1);
        const beforeSecondPutSpec = yield* Deferred.make<void>();
        const allowSecondPutSpec = yield* Deferred.make<void>();
        let pauseNextTxn = false;

        const storage: JR.Storage = {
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
              s.box = undefined;
              s.spec = undefined;
            }),
          spec: Effect.sync(() => s.spec),
          ...custodyStore(),
          putSpec: (spec) =>
            Effect.sync(() => {
              s.spec = spec;
            }),
          forgetSpec: Effect.sync(() => {
            s.spec = undefined;
          }),
          box: Effect.sync(() => s.box),
          putBox: (box) =>
            Effect.sync(() => {
              s.box = box;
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

        let startCalls = 0;
        const ports: JR.Ports = {
          containers: {
            start: () => {
              startCalls++;
              // First execution writes spec, starts container, and object is evicted before strike.
              if (startCalls === 1) return Effect.die("evicted after start #1");
              return Effect.succeed(JR.Did());
            },
            stop: () => Effect.succeed(JR.Did()),
            status: () => Effect.succeed(JR.Did(true)),
            destroy: () => Effect.succeed(JR.Did()),
            destroyAttempt: () => Effect.succeed(JR.Did()),
          },
          slots: {
            acquire: () => Effect.succeed(JR.Did()),
            release: () => Effect.succeed(JR.Did()),
          },
          github: {
            readPr: () => Effect.succeed(JR.Did(pr)),
            updateBranch: () => Effect.succeed(JR.Did()),
            branchSha: () => Effect.succeed(JR.Did("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")),
          },
          credentials: CREDENTIALS,
          deliver: () => Effect.succeed(JR.Did()),
          handed: () => null,
          specOf: (job) => `spec-${job.attempt}`,
          check: () => Effect.succeed({ _tag: "Output", output: "{}" }),
          parts: {
            read: () => Effect.succeed(undefined),
            put: () => Effect.succeed({ sha256: "abc" }),
            delete: () => Effect.void,
          },
        };

        // Instance 1: starts job, writes spec, evicts mid-StartContainer.
        const runner1 = yield* JR.make(storage, alarm, ports);
        yield* Effect.exit(runner1.start(request));
        expect(s.spec).toBe("spec-1");
        expect(s.owed.map((o) => o.command._tag)).toEqual(["StartContainer"]);

        // Instance 2: pauses right before putSpec's transaction of replayed StartContainer so the
        // container from start #1 fetches the spec first.
        const runner2 = yield* JR.make(
          {
            ...storage,
            transaction: (effect) =>
              Effect.suspend(() => {
                if (pauseNextTxn) {
                  pauseNextTxn = false;
                  return Effect.andThen(
                    Deferred.succeed(beforeSecondPutSpec, undefined),
                    Effect.andThen(Deferred.await(allowSecondPutSpec), storage.transaction(effect)),
                  );
                }
                return storage.transaction(effect);
              }),
          },
          alarm,
          ports,
        );

        // Adapted: an owed command is replayed at its retry, not at once on rebuild.
        yield* TestClock.adjust(O.retryAfter(0));
        // Adapted: the spec is now stored in the transaction that records the replayed start, so
        // the window is before that transaction: the replay's first one pauses before it reads.
        pauseNextTxn = true;
        const replayAlarm = yield* Effect.forkChild(runner2.alarm);
        yield* Deferred.await(beforeSecondPutSpec);

        // Container from start #1 fetches the one-time spec.
        const caller = { attempt: 1, run: 1 };
        const first = yield* runner2.spec(caller);
        expect(first._tag).toBe("Spec");
        expect(s.spec).toBeUndefined();
        expect(s.box?.specServed).toBe(true);

        // Now replayed StartContainer runs putSpec and finishes.
        yield* Deferred.succeed(allowSecondPutSpec, undefined);
        yield* Fiber.join(replayAlarm);

        // A second spec() call MUST be refused (410), never served again!
        const second = yield* runner2.spec(caller);
        expect(second).toMatchObject({ _tag: "Refused", status: 410 });
      }),
  );
});
