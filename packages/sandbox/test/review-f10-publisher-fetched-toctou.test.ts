import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as JR from "../src/JobRunner.ts";
import type * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import type * as O from "../src/RunnerObject.ts";
import type * as R from "../src/runner.ts";
import { CREDENTIALS, custodyStore } from "./support/custody.ts";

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

describe("publisherFetched cannot forge SpecFetched for Running:booting", () => {
  it.effect(
    "does not transition Running:booting to Running:working when Preparing advances mid-call",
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
        const sawPreparing = yield* Deferred.make<void>();
        const resumePublisherFetched = yield* Deferred.make<void>();
        let interceptNextRead = false;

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
          transaction: (effect) =>
            Effect.gen(function* () {
              const res = yield* Semaphore.withPermit(lock, effect);
              if (interceptNextRead) {
                interceptNextRead = false;
                yield* Deferred.succeed(sawPreparing, undefined);
                yield* Deferred.await(resumePublisherFetched);
              }
              return res;
            }),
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

        const ports: JR.Ports = {
          containers: {
            start: () => Effect.succeed(JR.Did()),
            stop: () => Effect.succeed(JR.Did()),
            status: () => Effect.succeed(JR.Did(false)),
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

        const runner = yield* JR.make(storage, alarm, ports);
        yield* runner.start(request);
        yield* runner.publisherFetched(1, 1);
        expect((yield* runner.status)?.state).toBe("Preparing:working");

        // Start publisherFetched(1, 2) while phase is Preparing; pause after its phase check.
        interceptNextRead = true;
        const raced = yield* Effect.forkChild(runner.publisherFetched(1, 2));
        yield* Deferred.await(sawPreparing);

        // Preparing reports Conflict -> transitions to Running:booting (run 2).
        yield* runner.prepared(1, 1, { _tag: "Conflict" });
        expect((yield* runner.status)?.state).toBe("Running:booting");

        // Resume publisherFetched(1, 2): it must NOT move Running:booting to Running:working!
        yield* Deferred.succeed(resumePublisherFetched, undefined);
        yield* Fiber.join(raced);

        expect((yield* runner.status)?.state).toBe("Running:booting");
      }),
  );
});
