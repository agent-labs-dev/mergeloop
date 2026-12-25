import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import * as JR from "../src/JobRunner.ts";
import * as JobSlots from "../src/JobSlots.ts";
import type * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import type * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";
import * as Slots from "../src/slots.ts";
import { CREDENTIALS, custodyStore } from "./support/custody.ts";

const KEY = "job-1";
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

describe("confirm and reconcile do not free a lease while the runner can still start a container", () => {
  it.effect(
    "JobSlots.reconcile does not free attempt 1's lease before runner starts Publishing run 2",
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

        const running = new Set<string>();
        const stopWorks = false;
        const slotsStorage = JobSlots.memoryStorage();
        let runnerRef: Effect.Success<ReturnType<typeof JR.make>> | undefined;

        const slots = yield* JobSlots.make(slotsStorage, {
          confirm: (lease) => (runnerRef as NonNullable<typeof runnerRef>).confirm(lease),
          reconcile: (lease) => (runnerRef as NonNullable<typeof runnerRef>).reconcile(lease),
          destroy: (lease) => (runnerRef as NonNullable<typeof runnerRef>).destroy(lease),
        });

        const ports: JR.Ports = {
          containers: {
            start: (c) =>
              Effect.sync(() => {
                running.add(`${c.attempt}/${c.run}`);
                return JR.Did();
              }),
            stop: (attempt, run) =>
              Effect.sync(() => {
                if (stopWorks) running.delete(`${attempt}/${run}`);
                return JR.Did();
              }),
            status: (attempt, run) => Effect.sync(() => JR.Did(running.has(`${attempt}/${run}`))),
            destroy: (attempt, run) =>
              Effect.sync(() => {
                running.delete(`${attempt}/${run}`);
                return JR.Did();
              }),
            destroyAttempt: (attempt) =>
              Effect.sync(() => {
                for (const k of [...running]) if (k.startsWith(`${attempt}/`)) running.delete(k);
                return JR.Did();
              }),
          },
          slots: {
            acquire: (attempt, acceptedAt) =>
              Effect.map(
                slots.acquire({
                  key: KEY,
                  installationId: request.installationId,
                  attempt,
                  acceptedAt,
                }),
                (got) => (got._tag === "Acquired" || got._tag === "Held" ? JR.Did() : JR.DidNot()),
              ),
            release: (attempt) => Effect.as(slots.release(KEY, attempt), JR.Did()),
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

        const runner = yield* JR.make(storage, alarm, ports);
        runnerRef = runner;

        // 1. Start a "fix" job: acquires lease in JobSlots, starts JobBox 1/1.
        expect(yield* runner.start(request)).toMatchObject({ _tag: "Accepted" });
        expect(slotsStorage.snapshot().get(KEY)?.attempt).toBe(1);
        yield* runner.spec({ attempt: 1, run: 1 });

        // 2. JobBox reports Done(Output) -> enters Running:ending. Stop doesn't stop 1/1 yet.
        yield* runner.done({ attempt: 1, run: 1 });
        expect((yield* runner.status)?.state).toBe("Running:ending");

        // 3. Lease reaches ceiling + GRACE_MS (100 min). JobSlots runs reconcile:
        //    runner.reconcile destroys 1/1, confirm sees status(1/1) === false, returns "stopped",
        //    and JobSlots FREES attempt 1's lease!
        yield* TestClock.adjust(Slots.JOB_CEILING_MS + Slots.GRACE_MS);
        const report = yield* slots.reconcile;
        // Adapted: these two lines asserted the defect, the lease freed while the runner can
        // still start a container; the runner now says "running", and the lease is kept.
        expect(report.released).not.toContain(KEY);
        expect(slotsStorage.snapshot().has(KEY)).toBe(true);

        // 4. Five seconds later, the runner's own STOP_TICK_MS alarm fires: CheckContainer sees
        //    1/1 stopped, so runner leaves Running:ending and starts Publishing run 1/2!
        yield* TestClock.adjust(R.STOP_TICK_MS);
        yield* runner.alarm;

        // Invariant: no container may run without a held lease in JobSlots!
        expect(running.size === 0 || slotsStorage.snapshot().has(KEY)).toBe(true);
      }),
  );
});
