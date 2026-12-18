import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import * as JR from "../src/JobRunner.ts";
import * as JobSlots from "../src/JobSlots.ts";
import type * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import type * as O from "../src/RunnerObject.ts";
import type * as R from "../src/runner.ts";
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

describe("JobSlots does not free a lease when destroyAttempt answers Unknown", () => {
  it.effect(
    "keeps the lease while container 1/1 is still running and destroyAttempt returns Unknown",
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
            stop: () => Effect.succeed(JR.Unknown),
            status: () => Effect.succeed(JR.Unknown),
            destroy: () => Effect.succeed(JR.Unknown),
            // Container destroy API is unavailable and answers Unknown.
            destroyAttempt: () => Effect.succeed(JR.Unknown),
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

        expect(yield* runner.start(request)).toMatchObject({ _tag: "Accepted" });
        yield* runner.spec({ attempt: 1, run: 1 });
        expect(running.has("1/1")).toBe(true);
        expect(slotsStorage.snapshot().has(KEY)).toBe(true);

        // Lease reaches ceiling + GRACE_MS, then three reconcile rounds run while destroyAttempt
        // answers Unknown.
        yield* TestClock.adjust(Slots.JOB_CEILING_MS + Slots.GRACE_MS);
        yield* slots.reconcile;
        yield* TestClock.adjust(JobSlots.RETRY_MS);
        yield* slots.reconcile;
        yield* TestClock.adjust(JobSlots.RETRY_MS);
        const third = yield* slots.reconcile;
        expect(third.abandoned).toEqual([{ key: KEY, destroyed: false }]);

        // Invariant: a container that was NOT destroyed must never run without its lease!
        expect(running.size === 0 || slotsStorage.snapshot().has(KEY)).toBe(true);
      }),
  );
});
