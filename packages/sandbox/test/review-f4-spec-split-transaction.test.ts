import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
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

const makePorts = (): JR.Ports => ({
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
  specOf: (job) => `spec-${job.attempt}`,
  check: () => Effect.succeed({ _tag: "Output", output: "{}" }),
  parts: {
    put: () => Effect.succeed({ sha256: "abc" }),
    delete: () => Effect.void,
  },
});

describe("spec() durability across eviction between mailbox.spec and SpecFetched", () => {
  it.effect(
    "does not commit forgetSpec/specServed without also committing SpecFetched on the runner record",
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
        let crashOnNextTxn = false;
        let forgotSpec = false;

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
            forgotSpec = true;
          }),
          box: Effect.sync(() => s.box),
          putBox: (box) =>
            Effect.sync(() => {
              s.box = box;
            }),
          transaction: (effect) =>
            Semaphore.withPermit(
              lock,
              Effect.suspend(() => {
                if (crashOnNextTxn) {
                  crashOnNextTxn = false;
                  return Effect.die("evicted between mailbox.spec and object.event(SpecFetched)");
                }
                return effect.pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (forgotSpec) {
                        forgotSpec = false;
                        crashOnNextTxn = true;
                      }
                    }),
                  ),
                );
              }),
            ),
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

        const runner1 = yield* JR.make(storage, alarm, makePorts());
        yield* runner1.start(request);
        const caller = { attempt: 1, run: 1 };

        // Eviction lands after mailbox.spec commits forgetSpec + specServed=true, before SpecFetched.
        // The transaction the crash lands in is the drain's, after the spec's own commit: the
        // answer does not wait on it.
        yield* Effect.exit(runner1.spec(caller));
        yield* Effect.exit(runner1.settled);

        // Rebuilt instance:
        const runner2 = yield* JR.make(storage, alarm, makePorts());
        // Either SpecFetched committed atomically with forgetSpec (Running:working),
        // or the spec was NOT forgotten and retrying spec(caller) still succeeds.
        const retry = yield* runner2.spec(caller);
        const status = yield* runner2.status;
        expect(status?.state === "Running:working" || retry._tag === "Spec").toBe(true);
      }),
  );
});
