// The runner's object over in-memory ports: it does only what the machine says, durable before
// visible, each command checked as current before it runs, and a rebuild after a crash at any
// operation re-issuing what is owed and nothing else.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import type * as J from "../src/job.ts";
import * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";

const request = (more: Partial<J.Request> = {}): J.Request => ({
  requesterTag: "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "head0",
  task: "review",
  agent: true,
  publishMode: "move",
  ...more,
});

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

interface State {
  job: R.Job | undefined;
  owed: Array<O.Owed>;
  nextId: number;
  last: number;
  alarm: number | null;
}

/**
 * Storage and an alarm in memory, which outlive the objects built over them. Each object is an
 * instance: once a later one is built, or its operation number `crashAt` comes, every operation
 * of it dies, as an evicted object's do. A transaction that fails leaves what it found.
 */
const memory = () => {
  const s: State = { job: undefined, owed: [], nextId: 1, last: 0, alarm: null };
  let instance = 0;
  let ops = 0;
  let crashAt = Number.POSITIVE_INFINITY;
  let crashed = false;
  const lock = Semaphore.makeUnsafe(1);
  const build = (world: (c: O.Action, s: State) => Effect.Effect<R.Event | undefined>) => {
    const mine = ++instance;
    crashed = false;
    const live = () => {
      if (mine !== instance || crashed) return false;
      if (++ops >= crashAt) {
        crashed = true;
        return false;
      }
      return true;
    };
    const op = <A>(f: () => A) =>
      Effect.suspend(() =>
        live() ? Effect.andThen(Effect.yieldNow, Effect.sync(f)) : Effect.die("evicted"),
      );
    const storage: O.Storage = {
      job: op(() => s.job),
      putJob: (job) =>
        op(() => {
          s.job = job;
        }),
      owed: op(() => [...s.owed]),
      owe: (cs) =>
        op(() => {
          for (const command of cs) s.owed.push({ id: s.nextId++, command });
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
      purge: op(() => {
        s.job = undefined;
        s.owed = [];
      }),
      transaction: (effect) =>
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
    return {
      storage,
      alarm,
      world: {
        run: (c: O.Action) =>
          Effect.andThen(
            op(() => {}),
            world(c, s),
          ),
      },
    };
  };
  return {
    s,
    build,
    crashAt: (n: number) => {
      ops = 0;
      crashAt = n;
    },
    ops: () => ops,
  };
};

/** A world in which a lease is granted, the PR read, a delivery taken; the rest answers nothing. */
const world =
  (ran: Array<{ command: O.Action; job: R.Job | undefined; owed: boolean }>) =>
  (c: O.Action, s: State): Effect.Effect<R.Event | undefined> =>
    Effect.sync(() => {
      ran.push({ command: c, job: s.job, owed: s.owed.some((o) => o.command === c) });
      switch (c._tag) {
        case "AcquireLease":
          return { _tag: "LeaseAcquired", attempt: c.attempt };
        case "ReadPr":
          return { _tag: "PrRead", attempt: c.attempt, pr };
        case "StartContainer":
          return { _tag: "ContainerStarted", attempt: c.attempt, run: c.run };
        case "DestroyRuns":
          return { _tag: "RunsDestroyed", attempt: c.attempt, run: c.run };
        case "CheckContainer":
          return {
            _tag: "ContainerStatus",
            attempt: c.attempt,
            run: c.run,
            check: c.check,
            running: false,
          };
        case "Deliver":
          return { _tag: "Ack", attempt: c.attempt };
        default:
          return undefined;
      }
    });

const phaseOf = (m: { s: State }) => m.s.job?.phase._tag;

const runOf = (job: R.Job | undefined) =>
  job !== undefined && "run" in job.phase ? (job.phase.run as number) : 0;

/** Fires the alarm as the runtime does: it is no longer set while its handler runs. */
const fire = (m: ReturnType<typeof memory>, obj: { alarm: Effect.Effect<void> }) =>
  Effect.gen(function* () {
    const at = m.s.alarm;
    if (at === null) return;
    const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
    if (at > now) yield* TestClock.adjust(at - now);
    m.s.alarm = null;
    yield* obj.alarm;
  });

/** A review's whole life, from its start to its purge. */
const life = (m: ReturnType<typeof memory>, obj: Effect.Success<ReturnType<typeof O.serve>>) =>
  Effect.gen(function* () {
    const reply = yield* obj.start(request(), "d1");
    const job = m.s.job as R.Job;
    const run = runOf(job);
    yield* obj.event({ _tag: "SpecFetched", attempt: job.attempt, run });
    yield* obj.event({
      _tag: "Done",
      attempt: job.attempt,
      run,
      result: { _tag: "Output", output: "{}" },
    });
    return reply;
  });

describe("the runner's object", () => {
  it.effect("does nothing a machine that issues nothing does not ask for", () =>
    Effect.gen(function* () {
      const m = memory();
      const ran: Parameters<typeof world>[0] = [];
      const idle: O.Machine = {
        step: (job) => ({ job, effects: [] }),
        nextAlarm: R.nextAlarm,
        current: () => true,
        sent: R.sent,
      };
      const { storage, alarm, world: w } = m.build(world(ran));
      const obj = yield* O.serve(storage, alarm, w, idle);
      expect(yield* obj.start(request(), "d1")).toEqual({ _tag: "Refused", reason: "Accepting" });
      yield* obj.event({ _tag: "Cancel", digest: "d1" });
      yield* obj.event({ _tag: "LeaseAcquired", attempt: 1 });
      yield* obj.alarm;
      expect(ran).toEqual([]);
      expect(m.s).toEqual({ job: undefined, owed: [], nextId: 1, last: 0, alarm: null });
    }),
  );

  it.effect("stores the record and what it owes before it runs a command or answers", () =>
    Effect.gen(function* () {
      const m = memory();
      const ran: Parameters<typeof world>[0] = [];
      const { storage, alarm, world: w } = m.build(world(ran));
      const obj = yield* O.serve(storage, alarm, w);
      const reply = yield* life(m, obj);
      expect(reply).toEqual({ _tag: "Accepted", acceptedAt: 0 });
      expect(ran.map((r) => r.command._tag)).toEqual([
        "AcquireLease",
        "ReadPr",
        "StartContainer",
        "StopContainer",
        "CheckContainer",
        "Revoke",
        "ReleaseLease",
        "Deliver",
      ]);
      // Each ran while it was owed, by the record stored at the time, and still the job's.
      for (const r of ran) {
        expect(r.owed, r.command._tag).toBe(true);
        expect(R.current(r.job, r.command), r.command._tag).toBe(true);
      }
      expect(m.s.job?.phase._tag).toBe("Delivered");
      expect(m.s.owed).toEqual([]);
      // The purge, a week on, deletes all but the last attempt's number.
      yield* fire(m, obj);
      expect(ran.at(-1)?.command._tag).toBe("Purge");
      expect(m.s).toMatchObject({ job: undefined, owed: [], last: 1, alarm: null });
      // A start after it is a later attempt.
      yield* obj.start(request(), "d1");
      expect(m.s.job?.attempt).toBe(2);
    }),
  );

  it.effect("keeps an alarm while there is a record, never before now", () =>
    Effect.gen(function* () {
      const m = memory();
      const { storage, alarm, world: w } = m.build(world([]));
      const obj = yield* O.serve(storage, alarm, w);
      const check = Effect.gen(function* () {
        const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
        if (m.s.job === undefined) return expect(m.s.alarm).toBe(null);
        expect(m.s.alarm).toBe(R.nextAlarm(m.s.job, now));
      });
      yield* obj.start(request(), "d1");
      yield* check;
      const job = m.s.job as R.Job;
      yield* obj.event({ _tag: "SpecFetched", attempt: job.attempt, run: runOf(job) });
      yield* check;
      yield* TestClock.adjust(10_000);
      yield* obj.event({ _tag: "Cancel", digest: "other" });
      yield* check;
    }),
  );

  it.effect("keeps no alarm for a start refused at capacity, and nothing but its number", () =>
    Effect.gen(function* () {
      const m = memory();
      const {
        storage,
        alarm,
        world: w,
      } = m.build((c, s) =>
        c._tag === "AcquireLease"
          ? Effect.succeed({ _tag: "AtCapacity", attempt: c.attempt })
          : world([])(c, s),
      );
      const obj = yield* O.serve(storage, alarm, w);
      expect(yield* obj.start(request(), "d1")).toEqual({ _tag: "Refused", reason: "AtCapacity" });
      expect(m.s).toMatchObject({ job: undefined, owed: [], alarm: null });
    }),
  );

  it.effect("leaves an alarm already due to fire", () =>
    Effect.gen(function* () {
      const m = memory();
      const { storage, alarm, world: w } = m.build(world([]));
      const obj = yield* O.serve(storage, alarm, w);
      yield* obj.start(request(), "d1");
      yield* TestClock.adjust(60_000);
      // Due, and not yet fired: an event meanwhile does not move it.
      const due = m.s.alarm;
      yield* obj.event({ _tag: "Cancel", digest: "other" });
      expect(m.s.alarm).toBe(due);
    }),
  );

  it.effect("runs what an event owes while another command is in flight, and to its end", () =>
    Effect.gen(function* () {
      const m = memory();
      const ran: Parameters<typeof world>[0] = [];
      let release: () => void = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      let holding = false;
      const {
        storage,
        alarm,
        world: w,
      } = m.build((c, s) =>
        holding && c._tag === "CheckContainer"
          ? Effect.andThen(
              Effect.promise(() => held),
              Effect.succeed(undefined),
            )
          : world(ran)(c, s),
      );
      const obj = yield* O.serve(storage, alarm, w);
      yield* obj.start(request(), "d1");
      const job = m.s.job as R.Job;
      const run = runOf(job);
      yield* obj.event({ _tag: "SpecFetched", attempt: job.attempt, run });
      holding = true;
      // The tick's check hangs; its caller gives up on it.
      const tick = yield* Effect.forkChild(fire(m, obj));
      yield* Effect.yieldNow;
      // Done is stored at once, and what it owes left to the drain in flight.
      yield* obj.event({
        _tag: "Done",
        attempt: job.attempt,
        run,
        result: { _tag: "Output", output: "{}" },
      });
      expect(m.s.job?.phase).toMatchObject({ ending: { _tag: "Output" } });
      // Interrupting the tick waits for its drain, which runs to the end once the check answers.
      const interrupted = yield* Effect.forkChild(Fiber.interrupt(tick));
      holding = false;
      ran.length = 0;
      release();
      yield* Fiber.join(interrupted);
      expect(ran.map((r) => r.command._tag)).toEqual([
        "StopContainer",
        "CheckContainer",
        "Revoke",
        "ReleaseLease",
        "Deliver",
      ]);
    }),
  );

  it.effect("strikes a command that is no longer the job's, and runs none of it", () =>
    Effect.gen(function* () {
      const m = memory();
      const ran: Parameters<typeof world>[0] = [];
      const { storage, alarm, world: w } = m.build(world(ran));
      const obj = yield* O.serve(storage, alarm, w);
      yield* obj.start(request(), "d1");
      ran.length = 0;
      m.s.owed.push({ id: 99, command: { _tag: "ReadPr", attempt: 1 } });
      m.s.owed.push({ id: 100, command: { _tag: "AcquireLease", attempt: 0, acceptedAt: 0 } });
      yield* fire(m, obj);
      expect(ran.map((r) => r.command._tag)).toEqual(["CheckContainer"]);
      expect(m.s.owed).toEqual([]);
    }),
  );

  it.effect("answers other calls while a command waits", () =>
    Effect.gen(function* () {
      const m = memory();
      let release: () => void = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      const {
        storage,
        alarm,
        world: w,
      } = m.build((c, s) =>
        c._tag === "AcquireLease"
          ? Effect.andThen(
              Effect.promise(() => held),
              world([])(c, s),
            )
          : world([])(c, s),
      );
      const obj = yield* O.serve(storage, alarm, w);
      const start = yield* Effect.forkChild(obj.start(request(), "d1"));
      yield* Effect.yieldNow;
      // The lease is being asked for: the object still reads, and takes an event.
      expect((yield* obj.job)?.phase._tag).toBe("Accepting");
      yield* obj.event({ _tag: "Cancel", digest: "d1" });
      release();
      expect(yield* Fiber.join(start)).toEqual({ _tag: "Accepted", acceptedAt: 0 });
    }),
  );

  it.effect("an update sent again after an eviction keeps the move from being told failed", () =>
    Effect.gen(function* () {
      const m = memory();
      /** A world that publishes a rebase; how it answers an update and a read is the caller's. */
      const publishes =
        (update: (c: O.Action) => Effect.Effect<R.Event | undefined>) =>
        (c: O.Action, s: State): Effect.Effect<R.Event | undefined> => {
          if (c._tag === "UpdateBranch") return update(c);
          if (c._tag === "ReadBranch")
            return Effect.succeed({
              _tag: "BranchRead",
              attempt: c.attempt,
              read: c.read,
              sha: "head0",
            });
          return world([])(c, s);
        };
      // The first instance sends the update, and is evicted before its answer comes or the
      // command is struck: GitHub may still apply it, at any time.
      const evicted = yield* Deferred.make<void>();
      const first = m.build(
        publishes(() => Effect.andThen(Deferred.await(evicted), Effect.die("evicted"))),
      );
      const one = yield* O.serve(first.storage, first.alarm, first.world);
      yield* one.start(request({ task: "rebase" }), "d1");
      yield* one.event({ _tag: "SpecFetched", attempt: 1, run: 1 });
      yield* Effect.forkChild(
        one.event({
          _tag: "Prepared",
          attempt: 1,
          run: 1,
          report: { _tag: "Clean", created: "new" },
        }),
      );
      for (let i = 0; i < 40 && m.s.job?.phase._tag !== "Moving"; i++) yield* Effect.yieldNow;
      for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
      expect(m.s.job?.phase).toMatchObject({ _tag: "Moving", unanswered: [1] });
      expect(m.s.owed.map((o) => o.command._tag)).toContain("UpdateBranch");
      // Rebuilt, it sends the update again, as owed, and GitHub refuses that one.
      const second = m.build(
        publishes((c) =>
          Effect.succeed({
            _tag: "BranchUpdateFailed",
            attempt: c.attempt,
            update: (c as Extract<O.Action, { _tag: "UpdateBranch" }>).update,
          }),
        ),
      );
      yield* Deferred.succeed(evicted, undefined);
      const two = yield* O.serve(second.storage, second.alarm, second.world);
      for (let i = 0; i < 200 && m.s.job?.phase._tag === "Moving"; i++) yield* fire(m, two);
      // The first's answer never comes: never "failed", however long; unsure.
      expect(m.s.job?.phase).toMatchObject({
        result: { _tag: "Failure", failure: "MoveUnknown" },
      });
    }),
  );

  it.effect("sends no start the record of its sending made no longer the job's", () =>
    Effect.gen(function* () {
      const m = memory();
      const ran: Parameters<typeof world>[0] = [];
      // The first instance records the start and is evicted as it sends it.
      const evicted = yield* Deferred.make<void>();
      const first = m.build((c, s) =>
        c._tag === "StartContainer"
          ? Effect.andThen(Deferred.await(evicted), Effect.die("evicted"))
          : world([])(c, s),
      );
      const one = yield* O.serve(first.storage, first.alarm, first.world);
      yield* Effect.forkChild(one.start(request(), "d1"));
      for (let i = 0; i < 80 && (m.s.job?.phase as { starts?: number })?.starts !== 1; i++)
        yield* Effect.yieldNow;
      expect(m.s.job?.phase).toMatchObject({ _tag: "Running", starts: 1 });
      yield* Deferred.succeed(evicted, undefined);
      // Rebuilt past the boot deadline, the start it still owes is recorded, and that ends the
      // boot: it is not sent.
      yield* TestClock.adjust(R.BOOT_MS);
      const second = m.build(world(ran));
      const two = yield* O.serve(second.storage, second.alarm, second.world);
      yield* fire(m, two);
      expect(ran.map((r) => r.command._tag)).not.toContain("StartContainer");
      // Two sends recorded, one made: it destroys before it believes the run stopped.
      expect(ran.map((r) => r.command._tag)).toContain("DestroyRuns");
    }),
  );

  it.effect("deletes nothing at a purge once another attempt has begun", () =>
    Effect.gen(function* () {
      const m = memory();
      let obj: Effect.Success<ReturnType<typeof O.serve>> | undefined;
      let restarted: Fiber.Fiber<R.Reply> | undefined;
      const {
        storage,
        alarm,
        world: w,
      } = m.build((c, s) =>
        c._tag === "Purge"
          ? Effect.gen(function* () {
              // A start lands while the purge is deleting the job's files.
              restarted = yield* Effect.forkDetach(
                (obj as NonNullable<typeof obj>).start(request(), "d2"),
              );
              while (s.job === undefined) yield* Effect.yieldNow;
              return undefined;
            })
          : world([])(c, s),
      );
      obj = yield* O.serve(storage, alarm, w);
      yield* life(m, obj);
      yield* fire(m, obj);
      expect(yield* Fiber.join(restarted as Fiber.Fiber<R.Reply>)).toEqual({
        _tag: "Accepted",
        acceptedAt: 7 * 24 * 60 * 60_000,
      });
      expect(m.s.job?.attempt).toBe(2);
      expect(m.s.last).toBe(2);
    }),
  );

  it.effect(
    "rebuilt after a crash at any operation, re-issues what was owed and nothing else",
    () =>
      Effect.gen(function* () {
        // The operations a whole life takes, uncrashed.
        const whole = memory();
        const w0 = whole.build(world([]));
        yield* life(whole, yield* O.serve(w0.storage, w0.alarm, w0.world));
        const total = whole.ops();
        let crashes = 0;
        for (let k = 1; k <= total; k++) {
          const m = memory();
          const ran: Parameters<typeof world>[0] = [];
          m.crashAt(k);
          const first = m.build(world(ran));
          const crashed = yield* Effect.exit(
            Effect.flatMap(O.serve(first.storage, first.alarm, first.world), (obj) => life(m, obj)),
          );
          if (crashed._tag === "Success") continue;
          crashes++;
          const owed = m.s.owed.map((o) => o.command);
          const before = ran.length;
          m.crashAt(Number.POSITIVE_INFINITY);
          const again = m.build(world(ran));
          const obj = yield* O.serve(again.storage, again.alarm, again.world);
          // Activation runs nothing: it sets the alarm, due now if anything is owed.
          expect(ran.length, `crash ${k}`).toBe(before);
          // What is owed runs at once: the alarm is due now.
          if (owed.length > 0)
            expect(m.s.alarm, `crash ${k}`).toBeLessThanOrEqual(
              yield* Effect.clockWith((c) => c.currentTimeMillis),
            );
          m.s.alarm = null;
          yield* Effect.exit(obj.alarm.pipe(Effect.andThen(Effect.void)));
          // What ran first is what was owed, in order, less what was no longer the job's.
          const reissued = ran.slice(before, before + owed.length).map((r) => r.command);
          expect(reissued, `crash ${k}`).toEqual(
            owed.filter((c) => reissued.includes(c)).slice(0, reissued.length),
          );
          for (const r of ran.slice(before))
            expect(R.current(r.job, r.command), `crash ${k}`).toBe(true);
          // The requester and the container say again what they said: the job ends as uncrashed.
          for (let i = 0; i < 4 && m.s.job?.phase._tag !== "Delivered"; i++) {
            const job = m.s.job;
            if (job === undefined) yield* obj.start(request(), "d1");
            else if (job.phase._tag === "Accepting") yield* fire(m, obj);
            else {
              const run = runOf(job);
              yield* obj.event({ _tag: "SpecFetched", attempt: job.attempt, run });
              yield* obj.event({
                _tag: "Done",
                attempt: job.attempt,
                run,
                result: { _tag: "Output", output: "{}" },
              });
              if (phaseOf(m) !== "Delivered") yield* fire(m, obj);
            }
          }
          expect(m.s.job?.phase._tag, `crash ${k}`).toBe("Delivered");
          expect(m.s.owed, `crash ${k}`).toEqual([]);
        }
        // Every operation of the life was one to crash at.
        expect(crashes).toBe(total);
      }),
  );
});
