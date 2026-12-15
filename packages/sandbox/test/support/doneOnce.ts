// `done` answers once, generated over interleavings: one schedule, by its seed. Every storage transaction, every check of a
// run's files and every part stored waits at a gate, and the schedule picks which goes next, so the
// calls interleave at every await. The calls: one to three `done`s of the run, and any of a cancel,
// an upload, and the run's deadline passing (the clock, then the alarm). After every schedule:
// - the first answer recorded for the run is never replaced;
// - every `done` that was answered `Done` or "past its time" was answered what is recorded, and so
//   is a `done` asked once all is over;
// - the run's files are checked at most once;
// - what is recorded is what the machine took: `Done` only if it took the run's output.
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import * as JR from "../../src/JobRunner.ts";
import type * as J from "../../src/job.ts";
import type * as M from "../../src/mailbox.ts";
import type * as O from "../../src/RunnerObject.ts";
import type * as R from "../../src/runner.ts";
import { requestOf } from "./request.ts";

const request: J.Request = requestOf();
const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "head0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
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

const world = () => {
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
  let checks = 0;
  const lock = Semaphore.makeUnsafe(1);
  const op = <A>(f: () => A) => Effect.sync(f);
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
        const was = s.box?.answered;
        if (was !== undefined && JSON.stringify(box?.answered) !== JSON.stringify(was))
          replaced.push(`${JSON.stringify(was)} -> ${JSON.stringify(box?.answered)}`);
        s.box = box;
      }),
    transaction: (effect) =>
      Effect.andThen(
        gate("a transaction"),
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
      ),
  };
  const alarm: O.Alarm = {
    get: op(() => s.alarm),
    set: (at) =>
      op(() => {
        s.alarm = at;
      }),
    delete: op(() => {
      s.alarm = null;
    }),
  };
  const ports: JR.Ports = {
    containers: {
      start: () => Effect.succeed(true),
      stop: () => Effect.void,
      status: () => Effect.succeed(false),
      destroy: () => Effect.void,
    },
    slots: {
      acquire: () => Effect.succeed("acquired" as const),
      release: () => Effect.void,
    },
    github: {
      readPr: () => Effect.succeed(pr),
      updateBranch: () => Effect.succeed("updated" as const),
      branchSha: () => Effect.succeed("head0"),
    },
    revoke: () => Effect.void,
    deliver: () => Effect.succeed(true),
    specOf: () => "spec",
    check: () =>
      Effect.andThen(
        gate("a check"),
        Effect.sync(() => {
          checks++;
          return { _tag: "Output", output: "out" } as const;
        }),
      ),
    parts: {
      put: () => Effect.as(gate("a part stored"), { sha256: "s" }),
      delete: () => Effect.void,
    },
  };
  return {
    s,
    storage,
    alarm,
    ports,
    waiting,
    replaced,
    checks: () => checks,
    gate: (on: boolean) => {
      gated = on;
    },
  };
};

type Call = "done" | "cancel" | "upload" | "deadline";

/** The calls of a schedule: one to three dones, then each other call or not. */
const callsOf = (next: () => number): ReadonlyArray<Call> => {
  const calls: Array<Call> = [];
  const dones = 1 + Math.floor(next() * 3);
  for (let i = 0; i < dones; i++) calls.push("done");
  for (const other of ["cancel", "upload", "deadline"] as const)
    if (next() < 0.5) calls.push(other);
  return calls;
};

/** One schedule: the violations it found, none if it found none. */
export const schedule = (seed: number) =>
  Effect.gen(function* () {
    const next = prng(seed);
    const w = world();
    const runner = yield* JR.make(w.storage, w.alarm, w.ports);
    yield* runner.start(request);
    const run = ((w.s.job as R.Job).phase as { run: number }).run;
    const caller = { attempt: 1, run };
    yield* runner.spec(caller);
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
              : // The deadline: the clock past it, then the alarm the runtime fires.
                Effect.gen(function* () {
                  const go = Deferred.makeUnsafe<void>();
                  w.waiting.push({ what: "the deadline", go });
                  yield* Deferred.await(go);
                  yield* TestClock.setTime(deadline + Math.floor(next() * 2));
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
      if (picked !== undefined) yield* Deferred.succeed(picked.go, undefined);
    }
    w.gate(false);
    const label = `seed ${seed}, calls ${calls.join(",")}, order ${order.join(" | ")}`;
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
    const recorded = w.s.box?.answered;
    for (const r of w.replaced) bad.push(`${label}: the recorded answer replaced, ${r}`);
    if (w.checks() > 1) bad.push(`${label}: the files checked ${w.checks()} times`);
    for (const exit of exits) {
      if (exit._tag !== "Success" || exit.value._tag !== "Success") {
        bad.push(`${label}: a call failed`);
        continue;
      }
      const { call, answer } = exit.value.value;
      if (call !== "done" || answer === undefined) continue;
      const fixed = answer._tag === "Done" || (answer._tag === "Refused" && answer.status === 410);
      if (fixed && JSON.stringify(answer) !== JSON.stringify(recorded))
        bad.push(`${label}: done told ${JSON.stringify(answer)}, ${JSON.stringify(recorded)} kept`);
    }
    if (recorded !== undefined) {
      const again = yield* runner.done(caller);
      if (JSON.stringify(again) !== JSON.stringify(recorded))
        bad.push(`${label}: done asked again told ${JSON.stringify(again)}`);
      const p = w.s.job?.phase as { ending?: R.Result; result?: R.Result } | undefined;
      const took = (p?.ending ?? p?.result)?._tag === "Output";
      if ((recorded._tag === "Done") !== took)
        bad.push(`${label}: ${recorded._tag} kept, the machine ${took ? "took" : "refused"} it`);
    }
    return bad;
  });
