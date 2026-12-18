import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import * as JR from "../src/JobRunner.ts";
import type * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import type * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";
import { CREDENTIALS, custodyStore } from "./support/custody.ts";

const request: J.Request = {
  requesterTag: "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  task: "fix",
  params: { failures: [{ name: "test", details: "1 test failed" }] },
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

describe("DestroyRuns in an earlier phase does not fence later runs of the same attempt", () => {
  it.effect(
    "allows a fix job's Publishing phase (run 2) to start after Running (run 1) ran DestroyRuns",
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

        // Adapted: the port as its contract now reads: a destroy fences the run it names, and
        // its start in flight; the attempt's other runs are untouched.
        const destroyedRuns = new Set<string>();
        const destroyedAttempts = new Set<number>();
        const running = new Set<string>();
        let evictFirstStart = true;

        const ports: JR.Ports = {
          containers: {
            start: (c) =>
              Effect.suspend((): Effect.Effect<JR.Answer<undefined, undefined>> => {
                if (destroyedRuns.has(`${c.attempt}/${c.run}`) || destroyedAttempts.has(c.attempt))
                  return Effect.succeed(JR.DidNot());
                if (evictFirstStart) {
                  evictFirstStart = false;
                  running.add(`${c.attempt}/${c.run}`);
                  return Effect.die("evicted mid-start");
                }
                running.add(`${c.attempt}/${c.run}`);
                return Effect.succeed(JR.Did());
              }),
            stop: (attempt, run) =>
              Effect.sync(() => {
                running.delete(`${attempt}/${run}`);
                return JR.Did();
              }),
            status: (attempt, run) => Effect.sync(() => JR.Did(running.has(`${attempt}/${run}`))),
            destroy: (attempt, run) =>
              Effect.sync(() => {
                destroyedRuns.add(`${attempt}/${run}`);
                running.delete(`${attempt}/${run}`);
                return JR.Did();
              }),
            destroyAttempt: (attempt) =>
              Effect.sync(() => {
                destroyedAttempts.add(attempt);
                for (const k of [...running]) if (k.startsWith(`${attempt}/`)) running.delete(k);
                return JR.Did();
              }),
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
          check: () => Effect.succeed({ _tag: "Output", output: "bundle-ok" }),
          parts: {
            read: () => Effect.succeed(undefined),
            put: () => Effect.succeed({ sha256: "abc" }),
            delete: () => Effect.void,
          },
        };

        // Instance 1 starts run 1/1 and evicts mid-StartContainer (leaving starts = 1 unanswered).
        const runner1 = yield* JR.make(storage, alarm, ports);
        yield* Effect.exit(runner1.start(request));

        // Instance 2: run 1/1 (brought up by start #1) fetches spec and finishes Done(Output).
        const runner2 = yield* JR.make(storage, alarm, ports);
        yield* runner2.spec({ attempt: 1, run: 1 });
        yield* runner2.done({ attempt: 1, run: 1 });
        // Running:ending had starts = 1 unanswered -> ran DestroyRuns(1, 1) -> containers.destroy(1)!
        yield* TestClock.adjust(R.STOP_TICK_MS);
        yield* runner2.alarm;

        // Publishing (attempt 1, run 2) must be able to start, not fail with NotStarted!
        expect((yield* runner2.status)?.state).toBe("Publishing:booting");
      }),
  );
});
