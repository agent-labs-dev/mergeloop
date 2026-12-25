import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as J from "../src/job.ts";
import * as M from "../src/mailbox.ts";
import * as R from "../src/runner.ts";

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
const running = (attempt: number): R.Job => {
  let job = R.step(undefined, { _tag: "Start", request, digest: "d", attempt }, 0).job as R.Job;
  job = R.step(job, { _tag: "LeaseAcquired", attempt }, 0).job as R.Job;
  return R.step(
    job,
    {
      _tag: "PrRead",
      attempt,
      pr: {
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
      },
    },
    0,
  ).job as R.Job;
};

// Pause the reservation transaction after releasing its lock, before handing back its result.
// The Storage contract permits a yield here, just as it permits yielding reads and writes.
const setup = Effect.gen(function* () {
  const memory = M.memoryStorage(running(1), "spec");
  const reserved = yield* Deferred.make<void>();
  const resume = yield* Deferred.make<void>();
  let armed = true;
  const storage: M.Storage = {
    ...memory,
    transaction: (effect) =>
      Effect.gen(function* () {
        const value = yield* memory.transaction(effect);
        if (armed && memory.boxes()[0]?.open.length === 1) {
          armed = false;
          yield* Deferred.succeed(reserved, undefined);
          yield* Deferred.await(resume);
        }
        return value;
      }),
  };
  const objects = new Set<string>();
  const parts: M.Parts = {
    read: () => Effect.succeed(undefined),
    put: (key) =>
      Effect.sync(() => {
        objects.add(M.partKey(key));
        return { sha256: "sha" };
      }),
    delete: (key) =>
      Effect.sync(() => {
        objects.delete(M.partKey(key));
      }),
  };
  const box = yield* M.make(storage, parts);
  const who = { attempt: 1, run: 1 };
  expect((yield* box.spec(who))._tag).toBe("Spec");
  let cancelled = false;
  const body: M.Body = {
    cancel: Effect.sync(() => {
      cancelled = true;
    }),
  };
  return { memory, reserved, resume, objects, box, who, body, cancelled: () => cancelled };
});

describe("reservation ownership", () => {
  it.effect("cleans up an upload interrupted as its reservation transaction returns", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      const upload = yield* Effect.forkChild(s.box.upload(s.who, "result.json", 1, s.body));
      yield* Deferred.await(s.reserved);
      // Request interruption without waiting: an interruption-safe acquisition may finish
      // handing back the reservation before it runs its cancellation cleanup.
      yield* Effect.sync(() => upload.interruptUnsafe());
      yield* Deferred.succeed(s.resume, undefined);
      yield* Fiber.await(upload);
      expect(s.memory.boxes()[0]?.open).toEqual([]);
      expect(s.memory.boxes()[0]?.abandoned).toEqual([]);
      expect(s.cancelled()).toBe(true);
    }),
  );

  it.effect("keeps ownership before a concurrent run takeover can sweep the reservation", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      const upload = yield* Effect.forkChild(s.box.upload(s.who, "result.json", 1, s.body));
      yield* Deferred.await(s.reserved);
      s.memory.next(running(2), "next spec");
      const next = { attempt: 2, run: 1 };
      expect((yield* s.box.spec(next))._tag).toBe("Spec");
      yield* s.box.done(next);
      yield* Deferred.succeed(s.resume, undefined);
      expect((yield* Fiber.join(upload))._tag).toBe("Refused");
      expect([...s.objects]).toEqual([]);
      expect(s.memory.boxes()[0]?.abandoned).toEqual([]);
    }),
  );
});
