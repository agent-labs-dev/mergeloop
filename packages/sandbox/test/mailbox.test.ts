// The job's mailbox as logic over its ports: the record it keeps per run, the store its parts go
// to, and the runner's machine, which alone says who may speak. Here in-memory storage that
// yields between its reads and writes and outlives a rebuild, a fake part store whose bodies the
// test controls, real machine records, and instances of the object that can be evicted: every
// call an evicted instance makes ends its fiber, so nothing of it runs again, cleanup included.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import type * as J from "../src/job.ts";
import * as M from "../src/mailbox.ts";
import * as R from "../src/runner.ts";

const MiB = 1024 * 1024;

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

/** The machine's record after these events, each made from the record as it then is. */
const machine = (...events: Array<(j: R.Job) => R.Event>): R.Job => {
  let job = R.step(undefined, { _tag: "Start", request, digest: "d", attempt: 1 }, 0).job as R.Job;
  for (const e of events) job = R.step(job, e(job), 0).job as R.Job;
  return job;
};
const cancel = (j: R.Job): R.Event => ({ _tag: "Cancel", digest: j.digest });
const runOf = (j: R.Job) => ("run" in j.phase ? j.phase.run : 0);
const lease = (j: R.Job): R.Event => ({ _tag: "LeaseAcquired", attempt: j.attempt });
const read = (j: R.Job): R.Event => ({ _tag: "PrRead", attempt: j.attempt, pr });
const fetched = (j: R.Job): R.Event => ({ _tag: "SpecFetched", attempt: j.attempt, run: runOf(j) });
const doneEvent = (j: R.Job): R.Event => ({
  _tag: "Done",
  attempt: j.attempt,
  run: runOf(j),
  result: { _tag: "Output", output: "o" },
});

/** A body the test controls: how many bytes it really carries, when it has sent them, and when
 * its store, having written them, returns. */
interface TestBody extends M.Body {
  readonly bytes: number;
  readonly sent: Deferred.Deferred<void>;
  readonly returns: Deferred.Deferred<void>;
  cancelled: boolean;
}

const body = (bytes: number, sent = true, returns = true) =>
  Effect.gen(function* () {
    const s = yield* Deferred.make<void>();
    const r = yield* Deferred.make<void>();
    if (sent) yield* Deferred.succeed(s, undefined);
    if (returns) yield* Deferred.succeed(r, undefined);
    const b: TestBody = {
      bytes,
      sent: s,
      returns: r,
      cancelled: false,
      cancel: Effect.sync(() => {
        b.cancelled = true;
      }),
    };
    return b;
  });

/** The part store: its objects and their sizes, outliving every instance. */
const partStore = () => {
  const objects = new Map<string, number>();
  const handed: Array<M.Body> = [];
  /** Bodies the store read to the end: nothing of them is left to cancel. */
  const consumed = new Set<M.Body>();
  let deletesFail = false;
  /** The store as one instance reaches it: nothing more of it once that instance is evicted. */
  const port = (alive: () => boolean): M.Parts => ({
    read: () => Effect.succeed(undefined),
    put: (key, b, length) =>
      Effect.gen(function* () {
        handed.push(b);
        const t = b as TestBody;
        yield* Deferred.await(t.sent);
        if (!alive()) return yield* Effect.interrupt;
        // As a fixed-length stream does: any other count fails, and nothing is kept.
        if (t.bytes !== length) return yield* Effect.fail(new M.PartFailed({ reason: "length" }));
        objects.set(M.partKey(key), length);
        consumed.add(b);
        yield* Deferred.await(t.returns);
        if (!alive()) return yield* Effect.interrupt;
        return { sha256: `sha-${M.partKey(key)}` };
      }),
    delete: (key) =>
      Effect.suspend(() =>
        !alive()
          ? Effect.interrupt
          : deletesFail
            ? Effect.fail(new M.PartFailed({ reason: "down" }))
            : Effect.sync(() => void objects.delete(M.partKey(key))),
      ),
  });
  return {
    objects,
    handed,
    consumed,
    port,
    failDeletes: (fail: boolean) => {
      deletesFail = fail;
    },
  };
};

/** Storage as one instance reaches it: nothing more of it once that instance is evicted. */
const gated = (s: M.Storage, alive: () => boolean): M.Storage => {
  const g = <A>(e: Effect.Effect<A>) => Effect.suspend(() => (alive() ? e : Effect.interrupt));
  return {
    job: g(s.job),
    spec: g(s.spec),
    forgetSpec: g(s.forgetSpec),
    box: g(s.box),
    putBox: (b) => g(s.putBox(b)),
    // A transaction hands back its result only after others have had their turn: every boundary
    // after a commit is one another call, or an interruption, can land on.
    transaction: (e) =>
      Effect.suspend(() =>
        alive()
          ? Effect.tap(s.transaction(e), () => Effect.andThen(Effect.yieldNow, Effect.yieldNow))
          : Effect.interrupt,
      ),
  };
};

const setup = (job: R.Job | undefined = machine(lease, read)) =>
  Effect.gen(function* () {
    const storage = M.memoryStorage(job, '{"spec":1}');
    const store = partStore();
    let alive = { now: true };
    /** A new instance of the object over the same storage and store; the last one evicted. */
    const instance = () =>
      Effect.gen(function* () {
        alive.now = false;
        const mine = { now: true };
        alive = mine;
        return yield* M.make(
          gated(storage, () => mine.now),
          store.port(() => mine.now),
        );
      });
    const box = yield* instance();
    const who = M.jobboxRun(job, 0) as M.Caller;
    return { storage, store, box, who, instance };
  });

const tag = (a: M.Answer) => (a._tag === "Refused" ? `${a.status} ${a.reason}` : a._tag);
const settleDown = Effect.gen(function* () {
  for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
});
const boxOf = (s: ReturnType<typeof M.memoryStorage>) => s.boxes()[0] as M.Box;
/** What the store holds that no record names: must always be nothing. */
const unrecorded = (s: ReturnType<typeof M.memoryStorage>, objects: Map<string, number>) => {
  const b = s.boxes()[0];
  const named = new Set(
    b === undefined
      ? []
      : [
          ...b.open.map((r) => ({ ...b, ...r })),
          ...b.parts.map((r) => ({ ...b, ...r })),
          ...b.abandoned,
        ].map((k) => M.partKey(k)),
  );
  return [...objects.keys()].filter((k) => !named.has(k));
};

describe("who may speak", () => {
  it("is the machine's running JobBox run alone, until its result", () => {
    expect(M.jobboxRun(undefined, 0)).toBeUndefined();
    expect(M.jobboxRun(machine(), 0)).toBeUndefined();
    expect(M.jobboxRun(machine(lease), 0)).toBeUndefined();
    expect(M.jobboxRun(machine(lease, read), 0)).toEqual({ attempt: 1, run: 1 });
    expect(M.jobboxRun(machine(lease, read, fetched), 0)).toEqual({ attempt: 1, run: 1 });
    expect(M.jobboxRun(machine(lease, read, fetched, doneEvent), 0)).toBeUndefined();
    expect(M.jobboxRun(machine(lease, read, fetched, cancel), 0)).toBeUndefined();
    // A rebase's first container is the publisher's, which has a mailbox of its own.
    const rebase = R.step(
      undefined,
      {
        _tag: "Start",
        request: { ...request, task: "rebase", ontoRef: null, baseSha: null },
        digest: "d",
        attempt: 1,
      },
      0,
    ).job as R.Job;
    const preparing = R.step(R.step(rebase, lease(rebase), 0).job as R.Job, read(rebase), 0)
      .job as R.Job;
    expect(preparing.phase._tag).toBe("Preparing");
    expect(M.jobboxRun(preparing, 0)).toBeUndefined();
  });

  it("falls silent at its boot or run deadline, whether or not the alarm has run", () => {
    const booting = machine(lease, read);
    expect(M.jobboxRun(booting, R.BOOT_MS - 1)).toEqual({ attempt: 1, run: 1 });
    expect(M.jobboxRun(booting, R.BOOT_MS)).toBeUndefined();
    const working = machine(lease, read, fetched);
    expect(M.jobboxRun(working, R.BOOT_MS)).toEqual({ attempt: 1, run: 1 });
    expect(M.jobboxRun(working, R.RUN_MS)).toBeUndefined();
  });

  it.effect("refuses a call past the deadline, on the object's clock", () =>
    Effect.gen(function* () {
      const { box, who, storage } = yield* setup();
      yield* TestClock.adjust(R.BOOT_MS);
      expect(tag(yield* box.spec(who))).toBe("404 not this job's running container");
      expect(storage.boxes()).toEqual([]);
    }),
  );

  it.effect(
    "refuses every call from an earlier attempt or run, and from a job with no JobBox",
    () =>
      Effect.gen(function* () {
        const { box, who, storage } = yield* setup();
        for (const caller of [
          { attempt: who.attempt - 1, run: who.run },
          { attempt: who.attempt, run: who.run + 1 },
          { attempt: who.attempt + 1, run: who.run },
        ]) {
          expect(tag(yield* box.spec(caller))).toBe("404 not this job's running container");
          const b = yield* body(10);
          expect(tag(yield* box.upload(caller, "result.json", 10, b))).toBe(
            "404 not this job's running container",
          );
          expect(b.cancelled).toBe(true);
          expect(tag(yield* box.done(caller))).toBe("404 not this job's running container");
        }
        expect(storage.boxes()).toEqual([]);
        expect(tag(yield* box.spec(who))).toBe("Spec");
      }),
  );
});

/** Spec fetched, its event applied to the machine as the object applies it. */
const ready = Effect.gen(function* () {
  const s = yield* setup();
  const got = yield* s.box.spec(s.who);
  if (got._tag !== "Spec") throw new Error(tag(got));
  const job = s.storage.jobNow();
  s.storage.next(R.step(job, got.event, 0).job, undefined);
  return s;
});

describe("a job that stops speaking", () => {
  it.effect("has nothing committed that lands after it was cancelled, and its bytes deleted", () =>
    Effect.gen(function* () {
      const { box, who, storage, store } = yield* ready;
      const slow = yield* body(5, false);
      const up = yield* Effect.forkChild(box.upload(who, "result.json", 5, slow));
      yield* settleDown;
      const running = storage.jobNow();
      storage.next(R.step(running, cancel(running), 0).job, undefined);
      expect(M.jobboxRun(storage.jobNow(), 0)).toBeUndefined();
      yield* Deferred.succeed(slow.sent, undefined);
      expect(tag(yield* Fiber.join(up))).toBe("409 no longer this job's running container");
      expect(boxOf(storage).parts).toEqual([]);
      expect([...store.objects.keys()]).toEqual([]);
      expect(boxOf(storage).abandoned).toEqual([]);
    }),
  );

  it.effect("gets the same answer to done again, once the machine has taken its result", () =>
    Effect.gen(function* () {
      const { box, who, storage } = yield* ready;
      yield* box.upload(who, "result.json", 3, yield* body(3));
      const first = yield* box.done(who);
      const running = storage.jobNow();
      storage.next(R.step(running, doneEvent(running), 0).job, undefined);
      expect(yield* box.done(who)).toEqual(first);
      expect(tag(yield* box.upload(who, "result.json", 1, yield* body(1)))).toBe(
        "404 not this job's running container",
      );
    }),
  );
});

describe("a mailbox rebuilt", () => {
  it.effect("keeps the record of a part stored and not settled, and deletes its bytes", () =>
    Effect.gen(function* () {
      const { box, who, storage, store, instance } = yield* ready;
      // Stored, and evicted before the store's answer reached the mailbox.
      const held = yield* body(7, true, false);
      yield* Effect.forkChild(box.upload(who, "result.bundle", 7, held));
      yield* settleDown;
      expect([...store.objects.keys()]).toEqual(["1/1/result.bundle/0"]);
      expect(boxOf(storage).open).toEqual([{ name: "result.bundle", seq: 0, length: 7 }]);
      const rebuilt = yield* instance();
      expect([...store.objects.keys()]).toEqual([]);
      expect(boxOf(storage)).toMatchObject({ open: [], abandoned: [], nextSeq: 1 });
      // The sequence moves on; no number is used twice.
      const next = yield* rebuilt.upload(who, "result.bundle", 7, yield* body(7));
      expect(next._tag === "Stored" && next.part.seq).toBe(1);
    }),
  );

  // `Parts` says why an activation may abandon everything open: the store runs in the instance
  // that reserved, so a slow upload cannot outlive it. Its bytes never land after the sweep.
  it.effect(
    "has no upload still writing once it is activated again: the last instance's ended with it",
    () =>
      Effect.gen(function* () {
        const { box, who, storage, store, instance } = yield* ready;
        const slow = yield* body(7, false);
        const up = yield* Effect.forkChild(box.upload(who, "result.bundle", 7, slow));
        yield* settleDown;
        const rebuilt = yield* instance();
        expect(boxOf(storage)).toMatchObject({ open: [], abandoned: [] });
        // The upload's bytes arrive only now, at an instance that is gone: nothing is written.
        yield* Deferred.succeed(slow.sent, undefined);
        yield* settleDown;
        expect(up.pollUnsafe()?._tag).toBe("Failure");
        expect([...store.objects.keys()]).toEqual([]);
        expect(tag(yield* rebuilt.upload(who, "result.bundle", 7, yield* body(7)))).toBe("Stored");
        expect(unrecorded(storage, store.objects)).toEqual([]);
      }),
  );

  it.effect(
    "rebuilt again and again mid-store, never holds more bytes or objects than its bounds",
    () =>
      Effect.gen(function* () {
        const { who, storage, store, instance } = yield* ready;
        let box = yield* instance();
        for (let i = 0; i < 40; i++) {
          yield* Effect.forkChild(
            box.upload(who, "result.bundle", M.PART_MAX, yield* body(M.PART_MAX, true, false)),
          );
          yield* settleDown;
          box = yield* instance();
          expect(store.objects.size).toBeLessThanOrEqual(1);
          expect(unrecorded(storage, store.objects)).toEqual([]);
        }
        expect(boxOf(storage).nextSeq).toBe(M.PARTS_MAX);
        expect(tag(yield* box.upload(who, "result.bundle", 1, yield* body(1)))).toBe(
          "413 32 parts already",
        );
      }),
  );

  it.effect(
    "keeps an abandoned part's record, and its bytes counted, until a deletion succeeds",
    () =>
      Effect.gen(function* () {
        const { box, who, storage, store, instance } = yield* ready;
        yield* Effect.forkChild(
          box.upload(who, "review.json", 2 * MiB, yield* body(2 * MiB, true, false)),
        );
        yield* settleDown;
        store.failDeletes(true);
        const rebuilt = yield* instance();
        expect(boxOf(storage).abandoned).toHaveLength(1);
        expect(M.used(boxOf(storage), "review.json")).toBe(2 * MiB);
        expect(tag(yield* rebuilt.upload(who, "review.json", 1, yield* body(1)))).toBe(
          "413 past review.json's budget",
        );
        store.failDeletes(false);
        const again = yield* instance();
        expect(boxOf(storage).abandoned).toEqual([]);
        expect([...store.objects.keys()]).toEqual([]);
        expect(tag(yield* again.upload(who, "review.json", 1, yield* body(1)))).toBe("Stored");
      }),
  );
});

describe("another attempt", () => {
  it.effect("starts with a mailbox of its own; what the last left in the store is deleted", () =>
    Effect.gen(function* () {
      const { box, who, storage, store } = yield* ready;
      yield* box.upload(who, "result.json", 3, yield* body(3));
      const stuck = yield* body(4, true, false);
      const up = yield* Effect.forkChild(box.upload(who, "result.bundle", 4, stuck));
      yield* settleDown;
      yield* box.done(who);
      const first = machine(lease, read);
      const again = { ...first, attempt: 2, runs: 2, phase: { ...first.phase, run: 2 } } as R.Job;
      storage.next(again, "spec 2");
      const later = M.jobboxRun(again, 0) as M.Caller;
      // Done before the spec: the run's first answer, and so its answer for ever.
      expect(tag(yield* box.done(later))).toBe("409 the spec was not fetched");
      expect(tag(yield* box.spec(later))).toBe("Spec");
      expect(tag(yield* box.done(later))).toBe("409 the spec was not fetched");
      expect(tag(yield* box.spec(who))).toBe("404 not this job's running container");
      // The last attempt's part still being stored is recorded as abandoned, and kept until its
      // store returns; then it is gone.
      expect(boxOf(storage).abandoned.map((x) => M.partKey(x))).toEqual(["1/1/result.bundle/1"]);
      expect(unrecorded(storage, store.objects)).toEqual(["1/1/result.json/0"]);
      yield* Deferred.succeed(stuck.returns, undefined);
      expect(tag(yield* Fiber.join(up))).toBe("409 the part was dropped");
      expect(boxOf(storage).abandoned).toEqual([]);
      expect([...store.objects.keys()]).toEqual(["1/1/result.json/0"]);
    }),
  );
});

describe("what an earlier run left", () => {
  const nextAttempt = (storage: ReturnType<typeof M.memoryStorage>) => {
    const first = machine(lease, read);
    const again = { ...first, attempt: 2, runs: 2, phase: { ...first.phase, run: 2 } } as R.Job;
    storage.next(again, "spec 2");
    return M.jobboxRun(again, 0) as M.Caller;
  };

  it.effect("counts against that run alone, not the next", () =>
    Effect.gen(function* () {
      const { box, who, storage, store } = yield* ready;
      store.failDeletes(true);
      const cut = yield* Effect.forkChild(
        box.upload(who, "review.json", 2 * MiB, yield* body(2 * MiB, true, false)),
      );
      yield* settleDown;
      yield* Fiber.interrupt(cut);
      expect(boxOf(storage).abandoned).toHaveLength(1);
      const later = nextAttempt(storage);
      yield* box.spec(later);
      expect(boxOf(storage).abandoned).toHaveLength(1);
      expect(tag(yield* box.upload(later, "review.json", 2 * MiB, yield* body(2 * MiB)))).toBe(
        "Stored",
      );
    }),
  );

  it.effect("stays recorded through rebuild after rebuild while its bytes cannot be deleted", () =>
    Effect.gen(function* () {
      const { who, storage, store, instance } = yield* ready;
      store.failDeletes(true);
      let box = yield* instance();
      for (let i = 0; i < 2; i++) {
        yield* Effect.forkChild(box.upload(who, "result.json", 3, yield* body(3, true, false)));
        yield* settleDown;
        box = yield* instance();
      }
      expect(boxOf(storage).abandoned.map((a) => a.seq)).toEqual([0, 1]);
      expect(M.used(boxOf(storage), "result.json")).toBe(6);
      expect(unrecorded(storage, store.objects)).toEqual([]);
    }),
  );

  it.effect(
    "still being written when another run takes over, is deleted only once its store returns",
    () =>
      Effect.gen(function* () {
        const { box, who, storage, store } = yield* ready;
        const late = yield* body(4, false);
        const up = yield* Effect.forkChild(box.upload(who, "result.bundle", 4, late));
        yield* settleDown;
        const later = nextAttempt(storage);
        yield* box.spec(later);
        yield* box.done(later);
        // Abandoned, and not swept: its store has not returned.
        expect(boxOf(storage).abandoned.map((a) => M.partKey(a))).toEqual(["1/1/result.bundle/0"]);
        yield* Deferred.succeed(late.sent, undefined);
        expect(tag(yield* Fiber.join(up))).toBe("409 the part was dropped");
        expect([...store.objects.keys()]).toEqual([]);
        expect(boxOf(storage).abandoned).toEqual([]);
      }),
  );

  it.effect(
    "still being written when another run takes over, stays recorded while its bytes cannot be deleted",
    () =>
      Effect.gen(function* () {
        const { box, who, storage, store } = yield* ready;
        const late = yield* body(4, false);
        const up = yield* Effect.forkChild(box.upload(who, "result.bundle", 4, late));
        yield* settleDown;
        const later = nextAttempt(storage);
        yield* box.spec(later);
        yield* box.done(later);
        store.failDeletes(true);
        yield* Deferred.succeed(late.sent, undefined);
        expect(tag(yield* Fiber.join(up))).toBe("409 the part was dropped");
        expect([...store.objects.keys()]).toEqual(["1/1/result.bundle/0"]);
        expect(unrecorded(storage, store.objects)).toEqual([]);
        store.failDeletes(false);
        yield* box.done(later);
        expect([...store.objects.keys()]).toEqual([]);
        expect(boxOf(storage).abandoned).toEqual([]);
      }),
  );

  it.effect("failing to store after another run took it over, stays one record", () =>
    Effect.gen(function* () {
      const { box, who, storage, store } = yield* ready;
      // It carries a byte fewer than it said: its store fails once it is sent.
      const short = yield* body(3, false);
      const up = yield* Effect.forkChild(box.upload(who, "result.json", 4, short));
      yield* settleDown;
      const later = nextAttempt(storage);
      yield* box.spec(later);
      store.failDeletes(true);
      yield* Deferred.succeed(short.sent, undefined);
      expect(tag(yield* Fiber.join(up))).toBe("502 the part was not stored");
      expect(boxOf(storage).abandoned.map((a) => M.partKey(a))).toEqual(["1/1/result.json/0"]);
    }),
  );
});

describe("the spec", () => {
  it.effect("is served once, then forgotten, even to callers at once", () =>
    Effect.gen(function* () {
      const { box, who, storage } = yield* setup();
      const answers = yield* Effect.all([box.spec(who), box.spec(who), box.spec(who)], {
        concurrency: "unbounded",
      });
      expect(answers.map(tag).sort()).toEqual([
        "410 the spec was served",
        "410 the spec was served",
        "Spec",
      ]);
      expect(answers.find((a) => a._tag === "Spec")).toEqual({
        _tag: "Spec",
        body: '{"spec":1}',
        event: { _tag: "SpecFetched", ...who },
      });
      expect(storage.heldSpec()).toBeUndefined();
    }),
  );

  it.effect("comes before any upload or done", () =>
    Effect.gen(function* () {
      const { box, who } = yield* setup();
      expect(tag(yield* box.upload(who, "result.json", 10, yield* body(10)))).toBe(
        "409 the spec was not fetched",
      );
      expect(tag(yield* box.done(who))).toBe("409 the spec was not fetched");
    }),
  );
});

describe("an upload", () => {
  it("has the budgets of the protocol's files", () => {
    expect(M.FILE_MAX).toEqual({
      "result.bundle": 200 * MiB,
      "result.json": MiB,
      "review.json": 2 * MiB,
      "answer.md": 64 * 1024,
    });
    expect([M.PART_MAX, M.IN_FLIGHT_MAX, M.PARTS_MAX]).toEqual([16 * MiB + 1024, 2, 32]);
  });

  it.effect("goes untouched to the store, and is a part of the result once committed", () =>
    Effect.gen(function* () {
      const { box, who, store } = yield* ready;
      const b = yield* body(5);
      const got = yield* box.upload(who, "result.json", 5, b);
      expect(got).toEqual({
        _tag: "Stored",
        part: { name: "result.json", seq: 0, length: 5, sha256: "sha-1/1/result.json/0" },
      });
      expect(store.handed).toEqual([b]);
      expect(b.cancelled).toBe(false);
      expect(yield* box.done(who)).toEqual({
        _tag: "Done",
        parts: [(got as { part: M.Part }).part],
      });
    }),
  );

  it.effect(
    "is refused before anything is stored, its body cancelled, when it breaks a bound",
    () =>
      Effect.gen(function* () {
        const { box, who, store } = yield* ready;
        for (const [name, length, want] of [
          ["notes.txt", 10, "404 not an output file"],
          ["../result.json", 10, "404 not an output file"],
          ["result.json", undefined, "411 a length is required"],
          ["result.json", 0, "400 an empty part"],
          ["result.json", -1, "400 an empty part"],
          ["result.json", 1.5, "400 an empty part"],
          ["result.json", Number.NaN, "400 an empty part"],
          ["result.json", Number.POSITIVE_INFINITY, "400 an empty part"],
          ["result.bundle", M.PART_MAX + 1, "413 a part past 16 MiB"],
          ["result.json", MiB + 1, "413 past result.json's budget"],
          ["answer.md", 64 * 1024 + 1, "413 past answer.md's budget"],
        ] as const) {
          const b = yield* body(10);
          expect(tag(yield* box.upload(who, name, length, b)), `${name} ${length}`).toBe(want);
          expect(b.cancelled, `${name} ${length}`).toBe(true);
        }
        expect(store.handed).toEqual([]);
        expect(
          tag(yield* box.upload(who, "result.bundle", M.PART_MAX, yield* body(M.PART_MAX))),
        ).toBe("Stored");
      }),
  );

  it.effect("takes each file up to its budget, and not a byte past it", () =>
    Effect.gen(function* () {
      const { box, who } = yield* ready;
      expect(tag(yield* box.upload(who, "review.json", 2 * MiB, yield* body(2 * MiB)))).toBe(
        "Stored",
      );
      expect(tag(yield* box.upload(who, "review.json", 1, yield* body(1)))).toBe(
        "413 past review.json's budget",
      );
      for (let i = 0; i < 12; i++)
        expect(tag(yield* box.upload(who, "result.bundle", 16 * MiB, yield* body(16 * MiB)))).toBe(
          "Stored",
        );
      expect(tag(yield* box.upload(who, "result.bundle", 8 * MiB, yield* body(8 * MiB)))).toBe(
        "Stored",
      );
      expect(tag(yield* box.upload(who, "result.bundle", 1, yield* body(1)))).toBe(
        "413 past result.bundle's budget",
      );
    }),
  );

  it.effect("is refused once a file's budget is spent, counting the parts in flight", () =>
    Effect.gen(function* () {
      const { box, who } = yield* ready;
      const slow = yield* body(MiB, false);
      const first = yield* Effect.forkChild(box.upload(who, "result.json", MiB, slow));
      yield* settleDown;
      expect(tag(yield* box.upload(who, "result.json", 1, yield* body(1)))).toBe(
        "413 past result.json's budget",
      );
      yield* Deferred.succeed(slow.sent, undefined);
      expect(tag(yield* Fiber.join(first))).toBe("Stored");
    }),
  );

  it.effect("cancels its body with every refusal, before storing and after", () =>
    Effect.gen(function* () {
      /** An upload's answer, and whether its body was cancelled. */
      const tried = (
        box: Effect.Success<ReturnType<typeof M.make>>,
        c: M.Caller,
        name: string,
        length: number | undefined,
        b: TestBody,
      ) => Effect.map(box.upload(c, name, length, b), (a) => [tag(a), b.cancelled] as const);
      const seen: Array<readonly [string, boolean]> = [];
      {
        const { box, who } = yield* ready;
        seen.push(yield* tried(box, who, "x", 1, yield* body(1)));
        seen.push(yield* tried(box, who, "result.json", undefined, yield* body(1)));
        seen.push(yield* tried(box, who, "result.json", 0, yield* body(0)));
        seen.push(yield* tried(box, who, "result.bundle", M.PART_MAX + 1, yield* body(1)));
        seen.push(yield* tried(box, { ...who, run: 9 }, "result.json", 1, yield* body(1)));
        seen.push(yield* tried(box, who, "answer.md", 64 * 1024 + 1, yield* body(1)));
        // The store fails: a body of another length than the one given.
        seen.push(yield* tried(box, who, "result.json", 2, yield* body(1)));
        const held = [yield* body(1, false), yield* body(1, false)];
        const fibers = [];
        for (const b of held)
          fibers.push(yield* Effect.forkChild(box.upload(who, "result.json", 1, b)));
        yield* settleDown;
        seen.push(yield* tried(box, who, "result.json", 1, yield* body(1)));
        // Done comes while both are stored: each lands refused.
        yield* box.done(who);
        for (const b of held) yield* Deferred.succeed(b.sent, undefined);
        for (const [i, f] of fibers.entries())
          seen.push([tag(yield* Fiber.join(f)), (held[i] as TestBody).cancelled]);
        seen.push(yield* tried(box, who, "result.json", 1, yield* body(1)));
      }
      {
        const { box, who } = yield* setup();
        seen.push(yield* tried(box, who, "result.json", 1, yield* body(1)));
      }
      {
        const { box, who } = yield* ready;
        for (let i = 0; i < M.PARTS_MAX; i++)
          yield* box.upload(who, "result.json", 1, yield* body(1));
        seen.push(yield* tried(box, who, "result.json", 1, yield* body(1)));
      }
      {
        // The job stops while a part is stored; another run takes over while one is.
        const { box, who, storage } = yield* ready;
        const a = yield* body(1, false);
        const fa = yield* Effect.forkChild(box.upload(who, "result.json", 1, a));
        yield* settleDown;
        const job = storage.jobNow();
        storage.next(R.step(job, cancel(job), 0).job, undefined);
        yield* Deferred.succeed(a.sent, undefined);
        seen.push([tag(yield* Fiber.join(fa)), a.cancelled]);
      }
      {
        const { box, who, storage } = yield* ready;
        const a = yield* body(1, false);
        const fa = yield* Effect.forkChild(box.upload(who, "result.json", 1, a));
        yield* settleDown;
        const first = machine(lease, read);
        const next = { ...first, attempt: 2, runs: 2, phase: { ...first.phase, run: 2 } } as R.Job;
        storage.next(next, "spec");
        yield* box.spec(M.jobboxRun(next, 0) as M.Caller);
        yield* Deferred.succeed(a.sent, undefined);
        seen.push([tag(yield* Fiber.join(fa)), a.cancelled]);
      }
      expect(seen).toEqual([
        ["404 not an output file", true],
        ["411 a length is required", true],
        ["400 an empty part", true],
        ["413 a part past 16 MiB", true],
        ["404 not this job's running container", true],
        ["413 past answer.md's budget", true],
        ["502 the part was not stored", true],
        ["429 two parts in flight", true],
        ["409 done already", true],
        ["409 done already", true],
        ["409 done already", true],
        ["409 the spec was not fetched", true],
        [`413 ${M.PARTS_MAX} parts already`, true],
        ["409 no longer this job's running container", true],
        ["409 the part was dropped", true],
      ]);
    }),
  );

  it.effect("cancels its body when it dies, as when it is refused", () =>
    Effect.gen(function* () {
      const { storage, store, who } = yield* ready;
      let dies = false;
      const dying: M.Storage = {
        ...storage,
        transaction: (e) =>
          Effect.tap(storage.transaction(e), () =>
            dies ? Effect.die("commit lost") : Effect.void,
          ),
      };
      const box = yield* M.make(
        storage,
        store.port(() => true),
      );
      const broken = yield* M.make(
        dying,
        store.port(() => true),
      );
      dies = true;
      const b = yield* body(1);
      expect(Exit.isFailure(yield* Effect.exit(broken.upload(who, "result.json", 1, b)))).toBe(
        true,
      );
      expect(b.cancelled).toBe(true);
      expect(tag(yield* box.upload(who, "result.json", 1, yield* body(1)))).toBe("Stored");
    }),
  );

  it.effect("waits its turn: two in flight at most, then 429 until one ends", () =>
    Effect.gen(function* () {
      const { box, who } = yield* ready;
      const a = yield* body(3, false);
      const b = yield* body(3, false);
      const fa = yield* Effect.forkChild(box.upload(who, "result.bundle", 3, a));
      const fb = yield* Effect.forkChild(box.upload(who, "result.bundle", 3, b));
      yield* settleDown;
      const third = yield* body(3);
      expect(tag(yield* box.upload(who, "result.bundle", 3, third))).toBe(
        "429 two parts in flight",
      );
      expect(third.cancelled).toBe(true);
      yield* Deferred.succeed(a.sent, undefined);
      yield* Fiber.join(fa);
      expect(tag(yield* box.upload(who, "result.bundle", 3, yield* body(3)))).toBe("Stored");
      yield* Deferred.succeed(b.sent, undefined);
      yield* Fiber.join(fb);
    }),
  );

  it.effect(
    "cut off while the mailbox lives, cancels its body, deletes its bytes, frees its place",
    () =>
      Effect.gen(function* () {
        const { box, who, storage, store } = yield* ready;
        const bodies = [yield* body(3, true, false), yield* body(3, false)];
        const fibers = [];
        for (const b of bodies)
          fibers.push(yield* Effect.forkChild(box.upload(who, "result.bundle", 3, b)));
        yield* settleDown;
        for (const f of fibers) yield* Fiber.interrupt(f);
        yield* settleDown;
        expect(bodies.map((b) => b.cancelled)).toEqual([true, true]);
        expect([...store.objects.keys()]).toEqual([]);
        expect(boxOf(storage)).toMatchObject({ open: [], abandoned: [], nextSeq: 2 });
        expect(tag(yield* box.upload(who, "result.bundle", 3, yield* body(3)))).toBe("Stored");
      }),
  );

  it.effect("is refused once 32 reservations were made, whether they were stored or not", () =>
    Effect.gen(function* () {
      const { box, who } = yield* ready;
      for (let i = 0; i < M.PARTS_MAX; i++)
        expect(
          tag(yield* box.upload(who, "result.bundle", 2, yield* body(i % 2 === 0 ? 1 : 2))),
        ).not.toBe("413 32 parts already");
      expect(tag(yield* box.upload(who, "result.bundle", 1, yield* body(1)))).toBe(
        "413 32 parts already",
      );
    }),
  );

  for (const [said, sent] of [
    [10, 9],
    [10, 11],
  ] as const) {
    it.effect(
      `whose length says ${said} and sends ${sent} is stored nowhere, and frees its bytes`,
      () =>
        Effect.gen(function* () {
          const { box, who, storage, store } = yield* ready;
          expect(tag(yield* box.upload(who, "result.json", said, yield* body(sent)))).toBe(
            "502 the part was not stored",
          );
          expect(boxOf(storage)).toMatchObject({ open: [], parts: [], abandoned: [], nextSeq: 1 });
          expect(store.objects.size).toBe(0);
          expect(tag(yield* box.upload(who, "result.json", MiB, yield* body(MiB)))).toBe("Stored");
        }),
    );
  }

  it.effect(
    "still arriving when done comes is no part of the result, and its bytes are deleted",
    () =>
      Effect.gen(function* () {
        const { box, who, storage, store } = yield* ready;
        expect(tag(yield* box.upload(who, "result.json", 4, yield* body(4)))).toBe("Stored");
        const slow = yield* body(7, false);
        const late = yield* Effect.forkChild(box.upload(who, "result.bundle", 7, slow));
        yield* settleDown;
        const finished = yield* Effect.all([box.done(who), box.done(who)], {
          concurrency: "unbounded",
        });
        expect(finished[0]).toEqual(finished[1]);
        expect(finished[0]._tag === "Done" && finished[0].parts.map((p) => p.name)).toEqual([
          "result.json",
        ]);
        yield* Deferred.succeed(slow.sent, undefined);
        expect(tag(yield* Fiber.join(late))).toBe("409 done already");
        expect(tag(yield* box.upload(who, "result.json", 1, yield* body(1)))).toBe(
          "409 done already",
        );
        expect(yield* box.done(who)).toEqual(finished[0]);
        expect(boxOf(storage).parts.map((p) => p.name)).toEqual(["result.json"]);
        expect([...store.objects.keys()]).toEqual(["1/1/result.json/0"]);
      }),
  );

  it.effect(
    "parts of one file, sent at once and out of order, are the result in the order reserved",
    () =>
      Effect.gen(function* () {
        const { box, who } = yield* ready;
        const a = yield* body(2, false);
        const b = yield* body(3, false);
        const fa = yield* Effect.forkChild(box.upload(who, "result.bundle", 2, a));
        yield* settleDown;
        const fb = yield* Effect.forkChild(box.upload(who, "result.bundle", 3, b));
        yield* settleDown;
        yield* Deferred.succeed(b.sent, undefined);
        yield* Fiber.join(fb);
        yield* Deferred.succeed(a.sent, undefined);
        yield* Fiber.join(fa);
        const d = yield* box.done(who);
        expect(d._tag === "Done" && d.parts.map((p) => [p.seq, p.length])).toEqual([
          [0, 2],
          [1, 3],
        ]);
      }),
  );
});

// What this mailbox holds a job to, past the protocol it keeps: each file's own budget, a length
// declared before any byte, and nothing taken after done.
describe("stricter than the mailbox it replaces", () => {
  it.effect("bounds each file, needs a length up front, and takes nothing after done", () =>
    Effect.gen(function* () {
      const { box, who } = yield* ready;
      expect(tag(yield* box.upload(who, "answer.md", MiB, yield* body(MiB)))).toBe(
        "413 past answer.md's budget",
      );
      expect(tag(yield* box.upload(who, "result.json", undefined, yield* body(1)))).toBe(
        "411 a length is required",
      );
      yield* box.done(who);
      expect(tag(yield* box.upload(who, "result.json", 1, yield* body(1)))).toBe(
        "409 done already",
      );
    }),
  );
});

describe("the mailbox over interleavings", () => {
  it.effect(
    "never takes a call from another run or a stopped job, never holds bytes past its bounds or unrecorded, and fixes its result at done",
    () =>
      Effect.gen(function* () {
        let rebuilds = 0;
        let stopped = 0;
        let takeovers = 0;
        let cuts = 0;
        for (let seed = 1; seed <= 60; seed++) {
          let s = seed;
          const next = () => {
            s = (s * 48_271) % 2_147_483_647;
            return s / 2_147_483_647;
          };
          const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
          const at = (step: number, what: string) => `seed ${seed}, step ${step}: ${what}`;
          const env = yield* setup();
          const { storage, store } = env;
          let who = env.who;
          let box = env.box;
          /** What earlier runs committed: their results, no longer this box's to name. */
          const earlier = new Set<string>();
          const others: Array<M.Caller> = [
            { attempt: 0, run: 1 },
            { attempt: 1, run: 2 },
          ];
          let flying: Array<{ fiber: Fiber.Fiber<M.Answer>; body: TestBody }> = [];
          let fixed: ReadonlyArray<M.Part> | undefined;
          /**
           * Each run's first refusal of done: what every later done of it is told. `Done` is the
           * mailbox's handing over of the parts, not an answer: the runner checks them and stores
           * the answer.
           */
          const told = new Map<string, M.Answer>();
          const once = (c: M.Caller, a: M.Answer, step: number) => {
            if (a._tag === "Done") return;
            const k = `${c.attempt}/${c.run}`;
            const was = told.get(k);
            if (was === undefined) told.set(k, a);
            else expect(a, at(step, `done of ${k} again`)).toEqual(was);
          };
          /** Interrupts an upload after `k` turns of the scheduler, at whatever step it is. */
          const cut = (f: { fiber: Fiber.Fiber<M.Answer> }, k: number) =>
            Effect.forkChild(
              Effect.gen(function* () {
                for (let i = 0; i < k; i++) yield* Effect.yieldNow;
                f.fiber.interruptUnsafe();
                cuts++;
              }),
            );
          let partsWhenStopped: ReadonlyArray<M.Part> | undefined;
          for (let step = 0; step < 70; step++) {
            const op = pick([
              "spec",
              "upload",
              "upload",
              "upload",
              "send",
              "return",
              "done",
              "done",
              "other",
              "rebuild",
              "stop",
              "takeover",
              "deletes",
              "cut",
              "cut",
            ]);
            if (op === "spec") yield* Effect.forkChild(box.spec(who));
            else if (op === "upload") {
              const name = pick(["result.json", "result.bundle", "review.json", "answer.md", "x"]);
              const length = pick([1, 5, 600 * 1024, 2 * MiB, M.PART_MAX, undefined, 0]);
              const real = (length ?? 1) + pick([0, 0, 0, 1, -1]);
              const b = yield* body(real, next() < 0.5, next() < 0.7);
              const f = {
                fiber: yield* Effect.forkChild(box.upload(who, name, length, b)),
                body: b,
              };
              flying.push(f);
              // Cut off as it begins: at any of its first turns, reserving included.
              if (next() < 0.3) yield* cut(f, Math.floor(next() * 12));
            } else if (op === "send" || op === "return") {
              const open = flying.filter(
                (x) => !Deferred.isDoneUnsafe(op === "send" ? x.body.sent : x.body.returns),
              );
              if (open.length > 0) {
                const f = pick(open);
                yield* Deferred.succeed(op === "send" ? f.body.sent : f.body.returns, undefined);
              }
            } else if (op === "done") {
              const d = yield* box.done(who);
              once(who, d, step);
              if (d._tag === "Done") {
                if (fixed !== undefined) expect(d.parts, at(step, "done again")).toEqual(fixed);
                fixed = d.parts;
              }
            } else if (op === "other") {
              const caller = pick(others);
              const b = yield* body(1);
              const answers = [
                yield* box.spec(caller),
                yield* box.upload(caller, "result.json", 1, b),
                yield* box.done(caller),
              ];
              for (const a of answers.slice(0, 2))
                expect(tag(a), at(step, "another run")).toBe(
                  "404 not this job's running container",
                );
              // Done of a run answered before is told that again; of any other run the record does
              // not hold, refused, unrecorded.
              const d = answers[2] as M.Answer;
              if (told.has(`${caller.attempt}/${caller.run}`)) once(caller, d, step);
              else
                expect(tag(d), at(step, "another run's done")).toBe(
                  "404 not this job's running container",
                );
              expect(b.cancelled, at(step, "another run's body")).toBe(true);
            } else if (op === "takeover") {
              // The next attempt's container, on the same instance, while this run's uploads fly.
              const b = storage.boxes()[0];
              for (const p of b?.parts ?? []) earlier.add(M.partKey({ ...b, ...p } as M.PartKey));
              others.push(who);
              const first = machine(lease, read);
              const job = {
                ...first,
                attempt: who.attempt + 1,
                runs: who.run + 1,
                phase: { ...first.phase, run: who.run + 1 },
              } as R.Job;
              storage.next(job, "spec");
              who = M.jobboxRun(job, 0) as M.Caller;
              fixed = undefined;
              partsWhenStopped = undefined;
              yield* box.spec(who);
            } else if (op === "cut" && flying.length > 0) {
              yield* cut(pick(flying), Math.floor(next() * 12));
            } else if (op === "deletes") {
              store.failDeletes(next() < 0.5);
            } else if (op === "stop") {
              const running = storage.jobNow();
              if (M.jobboxRun(running, 0) !== undefined) {
                storage.next(R.step(running, cancel(running), 0).job, undefined);
                partsWhenStopped = storage.boxes()[0]?.parts ?? [];
                stopped++;
              }
            } else {
              flying = [];
              box = yield* env.instance();
              rebuilds++;
            }
            yield* settleDown;
            // Every upload that ended left its body stored, read to the end, or cancelled.
            for (const f of flying) {
              const exit = f.fiber.pollUnsafe();
              if (exit === undefined) continue;
              const kept = Exit.isSuccess(exit) && exit.value._tag === "Stored";
              if (!kept && !store.consumed.has(f.body))
                expect(
                  f.body.cancelled,
                  at(step, `an upload ended ${Exit.isSuccess(exit) ? tag(exit.value) : "cut off"}`),
                ).toBe(true);
            }
            flying = flying.filter((f) => f.fiber.pollUnsafe() === undefined);
            const b = storage.boxes()[0];
            // The store: within the bounds, and nothing in it that no record names.
            const left = unrecorded(storage, store.objects).filter((k) => !earlier.has(k));
            expect(left, at(step, "unrecorded bytes")).toEqual([]);
            const prefix = `${who.attempt}/${who.run}/`;
            const ours = [...store.objects.keys()].filter((k) => k.startsWith(prefix));
            expect(ours.length, at(step, "objects")).toBeLessThanOrEqual(M.PARTS_MAX);
            for (const k of store.objects.keys())
              expect(Number(k.split("/")[3]), at(step, k)).toBeLessThan(M.PARTS_MAX);
            if (b === undefined) continue;
            expect(same(b, who), at(step, "whose box")).toBe(true);
            expect(b.open.length, at(step, "in flight")).toBeLessThanOrEqual(M.IN_FLIGHT_MAX);
            expect(b.nextSeq, at(step, "reservations")).toBeLessThanOrEqual(M.PARTS_MAX);
            for (const name of Object.keys(M.FILE_MAX) as Array<M.OutputFile>) {
              expect(M.used(b, name), at(step, name)).toBeLessThanOrEqual(M.FILE_MAX[name]);
              const inStore = [...store.objects.entries()]
                .filter(([k]) => k.startsWith(prefix) && k.split("/")[2] === name)
                .reduce((n, [, v]) => n + v, 0);
              expect(inStore, at(step, `${name} in the store`)).toBeLessThanOrEqual(
                M.FILE_MAX[name],
              );
            }
            for (const p of b.parts)
              expect(store.objects.get(M.partKey({ ...b, ...p })), at(step, "a part's bytes")).toBe(
                p.length,
              );
            if (fixed !== undefined)
              expect(
                [...b.parts].sort((x, y) => x.seq - y.seq),
                at(step, "the result after done"),
              ).toEqual(fixed);
            if (partsWhenStopped !== undefined)
              expect(b.parts, at(step, "a part after the job stopped")).toEqual(partsWhenStopped);
          }
          // Every body sent, every store answered: nothing in flight is left, nor unrecorded.
          for (const f of flying) {
            yield* Deferred.succeed(f.body.sent, undefined);
            yield* Deferred.succeed(f.body.returns, undefined);
          }
          for (const f of flying) yield* Fiber.await(f.fiber);
          const b = storage.boxes()[0];
          if (b !== undefined) expect(b.open, `seed ${seed}: left open`).toEqual([]);
          expect(
            unrecorded(storage, store.objects).filter((k) => !earlier.has(k)),
            `seed ${seed}: unrecorded at the end`,
          ).toEqual([]);
          takeovers += earlier.size > 0 || others.length > 2 ? 1 : 0;
        }
        expect(rebuilds).toBeGreaterThan(20);
        expect(stopped).toBeGreaterThan(5);
        expect(takeovers).toBeGreaterThan(20);
        expect(cuts).toBeGreaterThan(20);
      }),
    120_000,
  );
});

const same = (a: M.Caller, b: M.Caller) => a.attempt === b.attempt && a.run === b.run;
