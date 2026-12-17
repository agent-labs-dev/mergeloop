import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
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

describe("a failing head-of-line outbox row blocks subsequent commands and alarm rescheduling", () => {
  it.effect(
    "does not let a failing Revoke block ReleaseLease/Deliver or prevent tick from re-arming the alarm",
    () =>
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

        const ran: Array<string> = [];
        const world: O.World = {
          run: (c) => {
            if (c._tag === "Revoke") return Effect.die("revoke endpoint unavailable");
            ran.push(c._tag);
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
            return Effect.succeed(undefined);
          },
        };

        const obj = yield* O.serve(storage, alarm, world);
        yield* obj.start(request, "d1");
        yield* obj.event({ _tag: "SpecFetched", attempt: 1, run: 1 });
        yield* Effect.exit(
          obj.event({
            _tag: "Done",
            attempt: 1,
            run: 1,
            result: { _tag: "Output", output: "{}" },
          }),
        );

        // Simulate alarm firing (workerd clears alarm before calling alarm handler).
        s.alarm = null;
        yield* Effect.exit(obj.alarm);

        // Revoke is always current(), so it stays at index 0 forever: ReleaseLease and Deliver
        // behind it never run, and tick aborts before event({ _tag: "Alarm" }) can re-arm the alarm.
        expect(ran).toContain("ReleaseLease");
        expect(ran).toContain("Deliver");
        expect(s.alarm).not.toBeNull();
      }),
  );
});
