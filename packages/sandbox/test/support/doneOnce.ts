// `done` answers once, generated over interleavings: one schedule, by its seed. Every storage
// transaction, every check of a run's files and every part stored waits at a gate, and the
// schedule picks which goes next, so the calls interleave at every await. The calls: one to three
// `done`s of the run, and any of a cancel, an upload, a later run of the attempt taking the box,
// and the run's deadline passing (the clock, just before, at or just after it, then the alarm).
// Every other schedule first lets time pass after the spec is fetched: the next crossing of a time
// the package counts by (`gapOf`), so the sweeps take every one. After every schedule:
// - the first answer recorded for the run is never replaced;
// - every `done` that was answered, whatever the answer, was answered what is recorded for the
//   run, and so is a `done` asked once all is over, of a fresh instance;
// - the run's files are checked at most once by each instance, but again once after a commit
//   whose outcome its call could not know;
// - what is recorded is what the machine took: `Done` only if it took the run's output.
// A schedule runs with no fault, with a failure after any one of its committed transactions (the
// drain's after a done's answer among them: its writes stay, the call fails), or with the object
// evicted at any one of its gates (every operation of that instance dies from then on). With no
// fault, no call fails.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import * as JR from "../../src/JobRunner.ts";
import type * as J from "../../src/job.ts";
import * as M from "../../src/mailbox.ts";
import type * as O from "../../src/RunnerObject.ts";
import type * as R from "../../src/runner.ts";
import { requestOf } from "../../src/testing.ts";
import { CREDENTIALS, custodyStore } from "./custody.ts";
import { crossing } from "./times.ts";

const request: J.Request = requestOf();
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

const prng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Something waiting at a gate: let go when the schedule picks it. */
interface Waiting {
  readonly what: string;
  readonly go: Deferred.Deferred<void>;
}

type Fault = "none" | "after a commit" | "evicted";

const world = (fault: Fault, at: number) => {
  const s = {
    job: undefined as R.Job | undefined,
    owed: [] as Array<O.Owed>,
    nextId: 1,
    last: 0,
    alarm: null as number | null,
    box: undefined as M.Box | undefined,
    spec: undefined as string | undefined,
  };
  const waiting: Array<Waiting> = [];
  let gated = false;
  const gate = (what: string) =>
    Effect.suspend(() => {
      if (!gated) return Effect.void;
      const go = Deferred.makeUnsafe<void>();
      waiting.push({ what, go });
      return Deferred.await(go);
    });
  const replaced: Array<string> = [];
  /** Files checked, by the instance that checked them. */
  const checks = new Map<number, number>();
  /** The live instance: an evicted one's every operation dies. */
  let gen = 0;
  let committed = 0;
  let gates = 0;
  const lock = Semaphore.makeUnsafe(1);
  const storageOf = (mine: number): JR.Storage => {
    const op = <A>(f: () => A): Effect.Effect<A> =>
      Effect.suspend(() => (mine === gen ? Effect.sync(f) : Effect.die("evicted")));
    const storage: JR.Storage = {
      job: op(() => s.job),
      putJob: (job) =>
        op(() => {
          s.job = job;
        }),
      owed: op(() => [...s.owed]),
      owe: (cs, at) =>
        op(() => {
          for (const command of cs) s.owed.push({ id: s.nextId++, command, at, tries: 0 });
        }),
      retry: (id, at) =>
        op(() => {
          s.owed = s.owed.map((o) => (o.id === id ? { ...o, at, tries: o.tries + 1 } : o));
        }),
      strike: (id) =>
        op(() => {
          s.owed = s.owed.filter((o) => o.id !== id);
        }),
      lastAttempt: op(() => s.last),
      setLastAttempt: (n) =>
        op(() => {
          s.last = n;
        }),
      purge: (attempt) =>
        op(() => {
          if (s.job !== undefined && s.job.attempt <= attempt) s.job = undefined;
          if (s.box !== undefined && s.box.attempt <= attempt) s.box = undefined;
        }),
      spec: op(() => s.spec),
      ...custodyStore(),
      putSpec: (spec) =>
        op(() => {
          s.spec = spec;
        }),
      forgetSpec: op(() => {
        s.spec = undefined;
      }),
      box: op(() => s.box),
      putBox: (box) =>
        op(() => {
          // Every run's stored answer, as the box before it held them, is still there after.
          const before = s.box;
          const runs = [
            ...(before === undefined ? [] : [{ attempt: before.attempt, run: before.run }]),
            ...(before?.earlier ?? []),
          ];
          for (const c of runs) {
            const was = M.storedAnswer(before, c);
            const now = M.storedAnswer(box, c);
            if (was !== undefined && JSON.stringify(now) !== JSON.stringify(was))
              replaced.push(
                `${c.attempt}/${c.run}: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`,
              );
          }
          s.box = box;
        }),
      transaction: (effect) =>
        Effect.andThen(
          gate("a transaction"),
          Effect.flatMap(
            Semaphore.withPermit(
              lock,
              Effect.suspend(() => {
                const saved = { ...s, owed: [...s.owed] };
                return Effect.onExit(effect, (exit) =>
                  Effect.sync(() => {
                    if (exit._tag === "Failure") Object.assign(s, saved);
                  }),
                );
              }),
            ),
            // Committed, its writes kept; then, once, the call fails.
            (a) =>
              fault === "after a commit" && gated && ++committed === at
                ? Effect.fail("failed after its commit" as never)
                : Effect.succeed(a),
          ),
        ),
    };
    return storage;
  };
  const alarmOf = (mine: number): O.Alarm => {
    const op = <A>(f: () => A): Effect.Effect<A> =>
      Effect.suspend(() => (mine === gen ? Effect.sync(f) : Effect.die("evicted")));
    return {
      get: op(() => s.alarm),
      set: (when) =>
        op(() => {
          s.alarm = when;
        }),
      delete: op(() => {
        s.alarm = null;
      }),
    };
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
    specOf: () => "spec",
    check: () =>
      Effect.andThen(
        gate("a check"),
        Effect.sync(() => {
          checks.set(gen, (checks.get(gen) ?? 0) + 1);
          return { _tag: "Output", output: "out" } as const;
        }),
      ),
    parts: {
      read: () => Effect.succeed(undefined),
      put: () => Effect.as(gate("a part stored"), { sha256: "s" }),
      delete: () => Effect.void,
    },
  };
  return {
    s,
    storageOf,
    alarmOf,
    ports,
    waiting,
    replaced,
    checks,
    gen: () => gen,
    /** A gate let go: the one `at` evicts the object instead, if that is the fault. */
    release: (picked: Waiting) =>
      Effect.suspend(() => {
        if (fault === "evicted" && ++gates === at) gen++;
        return Deferred.succeed(picked.go, undefined);
      }),
    gate: (on: boolean) => {
      gated = on;
    },
  };
};

/** An object's storage, alarm and ports in memory, with no fault and no gate. */
export const memoryWorld = () => {
  const w = world("none", 0);
  return { s: w.s, storage: w.storageOf(0), alarm: w.alarmOf(0), ports: w.ports };
};

/** How long passes between the spec's fetch and the calls: none, or the seed's crossing. */
export const gapOf = (seed: number) => (seed % 2 === 0 ? crossing(seed / 2) : 0);

type Call = "done" | "cancel" | "upload" | "deadline" | "a later run";

/** The calls of a schedule: one to three dones, then each other call or not. */
const callsOf = (next: () => number): ReadonlyArray<Call> => {
  const calls: Array<Call> = [];
  const dones = 1 + Math.floor(next() * 3);
  for (let i = 0; i < dones; i++) calls.push("done");
  for (const other of ["cancel", "upload", "deadline", "a later run"] as const)
    if (next() < 0.5) calls.push(other);
  return calls;
};

/** One schedule: the violations it found, none if it found none. */
export const schedule = (seed: number) =>
  Effect.gen(function* () {
    const next = prng(seed);
    const fault: Fault = (["none", "after a commit", "evicted"] as const)[seed % 3] ?? "none";
    const w = world(fault, 1 + Math.floor(next() * 12));
    const instance = () => JR.make(w.storageOf(w.gen()), w.alarmOf(w.gen()), w.ports);
    const runner = yield* instance();
    yield* runner.start(request);
    const run = ((w.s.job as R.Job).phase as { run: number }).run;
    const caller = { attempt: 1, run };
    yield* runner.spec(caller);
    yield* TestClock.adjust(gapOf(seed));
    const deadline = ((w.s.job as R.Job).phase as { deadline: number }).deadline;
    const calls = callsOf(next);
    const digest = w.s.job?.digest as string;
    w.gate(true);
    const fibers = [];
    for (const call of calls) {
      const effect: Effect.Effect<{ call: Call; answer: M.Answer | undefined }> =
        call === "done"
          ? Effect.map(runner.done(caller), (a) => ({ call, answer: a as M.Answer | undefined }))
          : call === "cancel"
            ? Effect.as(runner.cancel(digest), { call, answer: undefined })
            : call === "upload"
              ? Effect.as(runner.upload(caller, "result.json", 3, { cancel: Effect.void }), {
                  call,
                  answer: undefined,
                })
              : call === "a later run"
                ? // A later run of the attempt takes the box, as its spec fetch would: this run is
                  // no longer live, and an answer stored for it after is kept beside the box.
                  Effect.gen(function* () {
                    const go = Deferred.makeUnsafe<void>();
                    w.waiting.push({ what: "a later run", go });
                    yield* Deferred.await(go);
                    const job = w.s.job;
                    if (job !== undefined) {
                      const later = job.runs + 1;
                      w.s.job = {
                        ...job,
                        runs: later,
                        phase: { ...job.phase, run: later } as R.Job["phase"],
                      };
                      const box = w.s.box;
                      if (box !== undefined)
                        w.s.box = {
                          ...M.fresh({ attempt: box.attempt, run: later }),
                          earlier: [
                            ...(box.earlier ?? []),
                            ...(box.answered === undefined
                              ? []
                              : [{ attempt: box.attempt, run: box.run, answer: box.answered }]),
                          ],
                        };
                    }
                    return { call, answer: undefined };
                  })
                : // The deadline: the clock past it, then the alarm the runtime fires.
                  Effect.gen(function* () {
                    const go = Deferred.makeUnsafe<void>();
                    w.waiting.push({ what: "the deadline", go });
                    yield* Deferred.await(go);
                    const at = deadline - 1 + Math.floor(next() * 3);
                    if (at > (yield* Clock.currentTimeMillis)) yield* TestClock.setTime(at);
                    w.s.alarm = null;
                    yield* runner.alarm;
                    return { call, answer: undefined };
                  });
      fibers.push(yield* Effect.forkChild(Effect.exit(effect)));
    }
    const order: Array<string> = [];
    for (let guard = 0; guard < 500; guard++) {
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      if (w.waiting.length === 0) break;
      const [picked] = w.waiting.splice(Math.floor(next() * w.waiting.length), 1);
      order.push(picked?.what ?? "");
      if (picked !== undefined) yield* w.release(picked);
    }
    w.gate(false);
    const label = `seed ${seed}, ${fault}, calls ${calls.join(",")}, order ${order.join(" | ")}`;
    const exits = [];
    for (const f of fibers) {
      const exit = f.pollUnsafe();
      if (exit === undefined) {
        yield* Fiber.interrupt(f);
        return [`${label}: a call never returned`];
      }
      exits.push(exit);
    }
    const bad: Array<string> = [];
    const recorded = M.storedAnswer(w.s.box, caller);
    for (const r of w.replaced) bad.push(`${label}: the recorded answer replaced, ${r}`);
    // A transaction that fails as it commits leaves its outcome unknown to its call: a done whose
    // answer's commit failed so has the files checked again. Else once by each instance.
    for (const [g, n] of w.checks)
      if (n > (fault === "after a commit" ? 2 : 1))
        bad.push(`${label}: the files checked ${n} times by instance ${g}`);
    for (const exit of exits) {
      if (exit._tag !== "Success" || exit.value._tag !== "Success") {
        if (fault === "none") bad.push(`${label}: a call failed`);
        continue;
      }
      const { call, answer } = exit.value.value;
      if (call !== "done" || answer === undefined) continue;
      // Every answer a done gave, whatever it is, is the one stored.
      if (JSON.stringify(answer) !== JSON.stringify(recorded))
        bad.push(`${label}: done told ${JSON.stringify(answer)}, ${JSON.stringify(recorded)} kept`);
    }
    if (recorded !== undefined) {
      // Asked again of an instance built now: what is stored is the answer.
      const fresh = fault === "evicted" ? yield* instance() : runner;
      const again = yield* fresh.done(caller);
      if (JSON.stringify(again) !== JSON.stringify(recorded))
        bad.push(`${label}: done asked again told ${JSON.stringify(again)}`);
      const p = w.s.job?.phase as { ending?: R.Result; result?: R.Result } | undefined;
      const took = (p?.ending ?? p?.result)?._tag === "Output";
      if ((recorded._tag === "Done") !== took)
        bad.push(`${label}: ${recorded._tag} kept, the machine ${took ? "took" : "refused"} it`);
    }
    return bad;
  });

/** Every state a run can be in when its first done comes. */
export const STATES = [
  "before its spec is fetched",
  "live",
  "a moment before its deadline",
  "at its deadline",
  "a moment past its deadline",
  "cancelled",
  "its attempt moved on",
  "a later run of its attempt holds the box",
  "its box purged",
] as const;
export type State = (typeof STATES)[number];

/**
 * A run's first done in `state`, the alarm run after reaching it or not; then the object evicted,
 * and a second done of a fresh instance. What it breaks, as text: the two answers differ, or
 * differ from what is stored, or nothing is stored for a run the record still holds, or the files
 * are checked more than once.
 */
export const firstDone = (state: State, alarm: boolean) =>
  Effect.gen(function* () {
    const w = world("none", 0);
    const label = `first done ${state}${alarm ? ", the alarm run" : ""}`;
    const runner = yield* JR.make(w.storageOf(0), w.alarmOf(0), w.ports);
    yield* runner.start(request);
    const caller = { attempt: 1, run: ((w.s.job as R.Job).phase as { run: number }).run };
    if (state !== "before its spec is fetched") yield* runner.spec(caller);
    const deadline = ((w.s.job as R.Job).phase as { deadline: number | null }).deadline;
    const to = (at: number) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        at > now ? TestClock.setTime(at) : Effect.void,
      );
    if (deadline !== null && state === "a moment before its deadline") yield* to(deadline - 1);
    if (deadline !== null && state === "at its deadline") yield* to(deadline);
    if (deadline !== null && state === "a moment past its deadline") yield* to(deadline + 1);
    if (state === "cancelled") yield* runner.cancel(w.s.job?.digest as string);
    if (state === "its attempt moved on" && w.s.job !== undefined)
      // A later attempt's record, as a start that replaced this one stores it.
      w.s.job = { ...w.s.job, attempt: 2, runs: w.s.job.runs + 1 };
    if (state === "a later run of its attempt holds the box" && w.s.job !== undefined) {
      // A later run's box, as its spec fetch makes one: this run no longer live, its box replaced.
      const run = w.s.job.runs + 1;
      w.s.job = { ...w.s.job, runs: run, phase: { ...w.s.job.phase, run } as R.Job["phase"] };
      if (w.s.box !== undefined) w.s.box = { ...w.s.box, run, done: false, parts: [] };
    }
    if (state === "its box purged") yield* w.storageOf(0).transaction(w.storageOf(0).purge(1));
    if (alarm) {
      w.s.alarm = null;
      yield* runner.alarm;
    }
    const bad: Array<string> = [];
    const first = yield* runner.done(caller);
    const fresh = yield* JR.make(w.storageOf(0), w.alarmOf(0), w.ports);
    const second = yield* fresh.done(caller);
    const stored = M.storedAnswer(w.s.box, caller);
    if (JSON.stringify(first) !== JSON.stringify(second))
      bad.push(`${label}: told ${JSON.stringify(first)}, then ${JSON.stringify(second)}`);
    // The record holds the run, so its answer is stored; else it is derived, and none is.
    const held = w.s.job !== undefined && w.s.job.attempt === caller.attempt;
    if (held && JSON.stringify(stored) !== JSON.stringify(first))
      bad.push(`${label}: told ${JSON.stringify(first)}, ${JSON.stringify(stored)} stored`);
    if (!held && stored !== undefined && JSON.stringify(stored) !== JSON.stringify(first))
      bad.push(`${label}: told ${JSON.stringify(first)}, ${JSON.stringify(stored)} stored`);
    for (const [g, n] of w.checks) if (n > 1) bad.push(`${label}: checked ${n} times by ${g}`);
    for (const r of w.replaced) bad.push(`${label}: an answer replaced, ${r}`);
    return { bad, first };
  });
