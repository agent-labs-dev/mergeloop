// The runner's object over in-memory ports: it does only what the machine says, durable before
// visible, each command checked as current before it runs, and a rebuild after a crash at any
// operation re-issuing what is owed and nothing else.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import type * as J from "../src/job.ts";
import * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";
import { requestOf } from "./support/request.ts";

const request = (more: Partial<J.Request> = {}): J.Request =>
  requestOf(more.task ?? "review", more);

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
  (ran: Array<{ command: O.Action; job: R.Job | undefined; owed: boolean; now: number }>) =>
  (c: O.Action, s: State): Effect.Effect<R.Event | undefined> =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.sync(() => {
        ran.push({ command: c, job: s.job, owed: s.owed.some((o) => o.command === c), now });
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
      }),
    );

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
        expect(R.current(r.job, r.command, r.now), r.command._tag).toBe(true);
      }
      expect(m.s.job?.phase._tag).toBe("Delivered");
      expect(m.s.owed).toEqual([]);
      // The purge, a week on, is the object's own: it deletes all but the last attempt's number.
      yield* fire(m, obj);
      expect(ran.map((r) => r.command._tag)).not.toContain("Purge");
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
      // The machine's next alarm, as of the step that stored the record: no later event moves it.
      const check = Effect.gen(function* () {
        const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
        if (m.s.job === undefined) return expect(m.s.alarm).toBe(null);
        expect(m.s.alarm).toBe(m.s.job.tickAt);
        expect(m.s.alarm).toBeGreaterThanOrEqual(now);
      });
      yield* obj.start(request(), "d1");
      yield* check;
      const job = m.s.job as R.Job;
      yield* obj.event({ _tag: "SpecFetched", attempt: job.attempt, run: runOf(job) });
      yield* check;
      const before = m.s.alarm;
      yield* TestClock.adjust(10_000);
      // A cancel of another job is not this record's: the alarm stays where the record put it.
      yield* obj.event({ _tag: "Cancel", digest: "other" });
      yield* check;
      expect(m.s.alarm).toBe(before);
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

  it.effect("leaves an alarm already due to fire, exactly where it is", () =>
    Effect.gen(function* () {
      const m = memory();
      const { storage, alarm, world: w } = m.build(world([]));
      const obj = yield* O.serve(storage, alarm, w);
      yield* obj.start(request(), "d1");
      yield* TestClock.adjust(60_000);
      // Due, and not yet fired: an event meanwhile, which changes nothing, does not move it.
      const due = m.s.alarm;
      expect(due).not.toBeNull();
      expect(due as number).toBeLessThan(yield* Clock.currentTimeMillis);
      yield* obj.event({ _tag: "Cancel", digest: "other" });
      expect(m.s.alarm).toBe(due);
    }),
  );

  it.effect(
    "once a command has answered, the alarm is due for what is owed next, not floored",
    () =>
      Effect.gen(function* () {
        const m = memory();
        const built = m.build(world([]));
        // Two commands owed and due; the instance is evicted once the first has answered.
        m.s.owed.push(
          { id: 98, command: { _tag: "Revoke", attempt: 0 }, at: 0, tries: 0 },
          { id: 99, command: { _tag: "Revoke", attempt: 0 }, at: 0, tries: 0 },
        );
        let transactions = 0;
        const obj = yield* O.serve(
          {
            ...built.storage,
            // Its activation, the alarm's, the first command's pick and its answer: then evicted.
            transaction: (e) =>
              Effect.suspend(() =>
                ++transactions > 4 ? Effect.die("evicted") : built.storage.transaction(e),
              ),
          },
          built.alarm,
          built.world,
        );
        m.s.alarm = null;
        yield* Effect.exit(obj.alarm);
        expect(m.s.owed.map((o) => o.id)).toEqual([99]);
        expect(m.s.alarm).toBe(yield* Clock.currentTimeMillis);
      }),
  );

  it.effect(
    "a drain whose last transaction failed sets the alarm, settling, for what is next",
    () =>
      Effect.gen(function* () {
        const m = memory();
        const built = m.build(world([]));
        // Two commands owed and due; the transaction that takes the first one's answer fails once.
        m.s.owed.push(
          { id: 98, command: { _tag: "Revoke", attempt: 0 }, at: 0, tries: 0 },
          { id: 99, command: { _tag: "Revoke", attempt: 0 }, at: 0, tries: 0 },
        );
        let transactions = 0;
        const obj = yield* O.serve(
          {
            ...built.storage,
            // Its activation, the alarm's, the first command's pick; then its answer's fails.
            transaction: (e) =>
              Effect.suspend(() =>
                ++transactions === 4 ? Effect.die("storage failed") : built.storage.transaction(e),
              ),
          },
          built.alarm,
          built.world,
        );
        m.s.alarm = null;
        expect((yield* Effect.exit(obj.alarm))._tag).toBe("Failure");
        // Both still owed: the first at its retry, the second due now; the alarm is not floored.
        expect(m.s.owed.map((o) => o.id)).toEqual([98, 99]);
        expect(m.s.alarm).toBe(yield* Clock.currentTimeMillis);
      }),
  );

  it.effect("an alarm that wakes for nothing sets the next alarm in its own transaction", () =>
    Effect.gen(function* () {
      const m = memory();
      const built = m.build(world([]));
      const obj = yield* O.serve(built.storage, built.alarm, built.world);
      yield* obj.start(request(), "d1");
      // Before the record's tick: the alarm wakes for nothing due.
      const tickAt = (m.s.job as R.Job).tickAt as number;
      expect(tickAt).toBeGreaterThan(yield* Clock.currentTimeMillis);
      // The instance is evicted after its activation and the alarm's first transaction: nothing
      // after them commits.
      let transactions = 0;
      const evicting = yield* O.serve(
        {
          ...built.storage,
          transaction: (e) =>
            Effect.suspend(() =>
              ++transactions > 2 ? Effect.die("evicted") : built.storage.transaction(e),
            ),
        },
        built.alarm,
        built.world,
      );
      // The runtime clears the alarm as it fires it.
      m.s.alarm = null;
      yield* Effect.exit(evicting.alarm);
      expect(m.s.alarm).toBe(tickAt);
      void obj;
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
      let inFlight = false;
      const {
        storage,
        alarm,
        world: w,
      } = m.build((c, s) =>
        holding && c._tag === "CheckContainer"
          ? Effect.andThen(
              Effect.sync(() => {
                inFlight = true;
              }),
              Effect.andThen(
                Effect.promise(() => held),
                Effect.succeed(undefined),
              ),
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
      while (!inFlight) yield* Effect.yieldNow;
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

  it.effect("takes the machine's tick before it runs what is owed, however long that runs", () =>
    Effect.gen(function* () {
      const m = memory();
      const blocked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const {
        storage,
        alarm,
        world: w,
      } = m.build((c, s) =>
        c._tag === "Revoke"
          ? Effect.andThen(
              Deferred.succeed(blocked, undefined),
              Effect.as(Deferred.await(release), undefined),
            )
          : world([])(c, s),
      );
      const obj = yield* O.serve(storage, alarm, w);
      yield* obj.start(request(), "d1");
      const job = m.s.job as R.Job;
      yield* obj.event({ _tag: "SpecFetched", attempt: job.attempt, run: runOf(job) });
      // A command owed and due, whose call does not end until it is let go.
      m.s.owed.push({ id: 99, command: { _tag: "Revoke", attempt: 0 }, at: 0, tries: 0 });
      // Past the run's deadline, the alarm: the deadline is taken before the call goes out.
      yield* TestClock.adjust(R.RUN_MS);
      m.s.alarm = null;
      const ticking = yield* Effect.forkChild(obj.alarm);
      yield* Deferred.await(blocked);
      expect(m.s.job?.phase._tag).toBe("Stopping");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(ticking);
    }),
  );

  it.effect("takes the machine's tick only at its time, not when the alarm wakes for a retry", () =>
    Effect.gen(function* () {
      const m = memory();
      // An update that never answers: owed, and tried again 5 s on.
      const {
        storage,
        alarm,
        world: w,
      } = m.build((c, s) =>
        c._tag === "UpdateBranch" ? Effect.die("no answer") : world([])(c, s),
      );
      const obj = yield* O.serve(storage, alarm, w);
      yield* obj.start(request({ task: "rebase" }), "d1");
      const job = m.s.job as R.Job;
      const run = runOf(job);
      yield* obj.event({ _tag: "PublisherFetched", attempt: job.attempt, run });
      yield* obj.event({
        _tag: "Prepared",
        attempt: job.attempt,
        run,
        report: { _tag: "Clean", created: "new" },
      });
      for (let i = 0; i < 5 && R.stateOf(m.s.job as R.Job) !== "Moving:updating"; i++)
        yield* fire(m, obj);
      expect(R.stateOf(m.s.job as R.Job)).toBe("Moving:updating");
      // The alarm wakes for the update's retry, before the machine's own tick: still updating.
      yield* fire(m, obj);
      const tickAt = (m.s.job as R.Job).tickAt as number;
      const now = yield* Clock.currentTimeMillis;
      expect(now).toBeLessThan(tickAt);
      expect(R.stateOf(m.s.job as R.Job)).toBe("Moving:updating");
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
      m.s.owed.push({ id: 99, command: { _tag: "ReadPr", attempt: 1 }, at: 0, tries: 0 });
      m.s.owed.push({
        id: 100,
        command: { _tag: "AcquireLease", attempt: 0, acceptedAt: 0 },
        at: 0,
        tries: 0,
      });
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
      // Cancelled a second later: the start is told when it was accepted, not when it was cancelled.
      yield* TestClock.adjust(1_000);
      yield* obj.event({ _tag: "Cancel", digest: "d1" });
      release();
      expect(yield* Fiber.join(start)).toEqual({ _tag: "Accepted", acceptedAt: 0 });
      // Cancelled while its lease was asked for: it ends there, told as a cancelled job is.
      expect((yield* obj.job)?.phase).toMatchObject({ result: { failure: "Cancelled" } });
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
              sha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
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
      yield* one.event({ _tag: "PublisherFetched", attempt: 1, run: 1 });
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
      const starting = yield* Effect.forkChild(one.start(request(), "d1"));
      for (let i = 0; i < 80 && (m.s.job?.phase as { starts?: number })?.starts !== 1; i++)
        yield* Effect.yieldNow;
      expect(m.s.job?.phase).toMatchObject({ _tag: "Running", starts: 1 });
      yield* Deferred.succeed(evicted, undefined);
      // The instance is gone: nothing more of it runs.
      yield* Fiber.join(starting);
      // Rebuilt past the boot deadline, the alarm ends the boot before the start it still owes
      // is tried: it is not sent.
      yield* TestClock.adjust(R.BOOT_MS);
      const second = m.build(world(ran));
      const two = yield* O.serve(second.storage, second.alarm, second.world);
      yield* fire(m, two);
      expect(ran.map((r) => r.command._tag)).not.toContain("StartContainer");
      // A send recorded and never answered: it destroys before it believes the run stopped.
      expect(ran.map((r) => r.command._tag)).toContain("DestroyRuns");
    }),
  );

  it.effect("a purge of an attempt deletes nothing of a later one, nor what is owed", () =>
    Effect.gen(function* () {
      const m = memory();
      const { storage, alarm, world: w } = m.build(world([]));
      const obj = yield* O.serve(storage, alarm, w);
      yield* obj.start(request(), "d1");
      // Attempt 2's record, with what it owes, and attempt 1's purge owed after it.
      m.s.job = { ...(m.s.job as R.Job), attempt: 2 };
      m.s.last = 2;
      const revoke = { _tag: "Revoke", attempt: 2 } as const;
      m.s.owed = [
        { id: 50, command: revoke, at: Number.MAX_SAFE_INTEGER, tries: 1 },
        { id: 51, command: { _tag: "Purge", attempt: 1 }, at: 0, tries: 0 },
      ];
      yield* obj.event({ _tag: "Cancel", digest: "other" });
      expect(m.s.job?.attempt).toBe(2);
      expect(m.s.owed.map((o) => o.command)).toEqual([revoke]);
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
          // Activation runs nothing: it sets the alarm, for the first owed to be tried.
          expect(ran.length, `crash ${k}`).toBe(before);
          if (owed.length > 0) {
            const first = Math.min(...m.s.owed.map((o) => o.at));
            expect(m.s.alarm, `crash ${k}`).not.toBeNull();
            expect(m.s.alarm as number, `crash ${k}`).toBeLessThanOrEqual(first);
            // By the time the last is due, every one is.
            const last = Math.max(...m.s.owed.map((o) => o.at));
            const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
            if (last > now) yield* TestClock.adjust(last - now);
          }
          m.s.alarm = null;
          yield* Effect.exit(obj.alarm.pipe(Effect.andThen(Effect.void)));
          // What was owed ran, in order, unless the record no longer wanted it: superseded by
          // what the machine's tick issued, or past its time. Nothing ran that was not current.
          const sent = ran.slice(before).map((r) => r.command);
          const after = yield* Effect.clockWith((c) => c.currentTimeMillis);
          const reissued = owed.filter((c) => sent.includes(c));
          expect(
            sent.filter((c) => owed.includes(c)),
            `crash ${k}`,
          ).toEqual(reissued);
          for (const c of owed)
            if (!sent.includes(c))
              expect(R.current(m.s.job, c, after), `crash ${k}: ${c._tag} not run`).toBe(false);
          for (const r of ran.slice(before))
            expect(R.current(r.job, r.command, r.now), `crash ${k}`).toBe(true);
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
    // Each crash point is a life rebuilt: sized for every one of them on a loaded runner.
    60_000,
  );

  // Owed work is always woken: whatever is evicted, an alarm is set for what is owed.
  it.effect("keeps the alarm, once the record is gone, for what is still owed", () =>
    Effect.gen(function* () {
      const m = memory();
      // The PR cannot be read: the record goes, and its Revoke and ReleaseLease are owed. Neither
      // answers, as when the object is evicted while they run.
      const {
        storage,
        alarm,
        world: w,
      } = m.build((c, s) =>
        c._tag === "ReadPr"
          ? Effect.succeed({ _tag: "GitHubUnavailable", attempt: c.attempt })
          : c._tag === "Revoke" || c._tag === "ReleaseLease"
            ? Effect.die("evicted while it ran")
            : world([])(c, s),
      );
      const obj = yield* O.serve(storage, alarm, w);
      yield* obj.start(request(), "d1");
      expect(m.s.job).toBeUndefined();
      expect(m.s.owed.map((o) => o.command._tag)).toEqual(["Revoke", "ReleaseLease"]);
      expect(m.s.alarm).not.toBeNull();
      expect(m.s.alarm as number).toBeLessThanOrEqual(Math.min(...m.s.owed.map((o) => o.at)));
    }),
  );

  it.effect("sets the alarm for what is owed before the machine's own next, days on", () =>
    Effect.gen(function* () {
      const m = memory();
      let failing = false;
      const {
        storage,
        alarm,
        world: w,
      } = m.build((c, s) =>
        failing && c._tag === "Revoke" ? Effect.die("no answer") : world([])(c, s),
      );
      const obj = yield* O.serve(storage, alarm, w);
      yield* life(m, obj);
      for (let i = 0; i < 10 && phaseOf(m) !== "Delivered"; i++) yield* fire(m, obj);
      expect(m.s.job?.phase._tag).toBe("Delivered");
      // A week on, the purge: the record goes with a Revoke that does not answer.
      failing = true;
      yield* fire(m, obj);
      expect(m.s.owed.map((o) => o.command._tag)).toEqual(["Revoke"]);
      const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
      expect(m.s.alarm).toBe(now + O.retryAfter(0));
    }),
  );

  // One command never stops another.
  it.effect("runs what is owed behind a command that does not answer, and tries it again", () =>
    Effect.gen(function* () {
      const m = memory();
      const ran: Parameters<typeof world>[0] = [];
      let revokes = 0;
      const {
        storage,
        alarm,
        world: w,
      } = m.build((c, s) =>
        c._tag === "Revoke"
          ? Effect.andThen(
              Effect.sync(() => revokes++),
              Effect.die("no answer"),
            )
          : world(ran)(c, s),
      );
      const obj = yield* O.serve(storage, alarm, w);
      const job = yield* Effect.andThen(obj.start(request(), "d1"), storage.job);
      const run = runOf(job);
      yield* obj.event({ _tag: "SpecFetched", attempt: 1, run });
      yield* obj.event({
        _tag: "Done",
        attempt: 1,
        run,
        result: { _tag: "Output", output: "{}" },
      });
      yield* fire(m, obj);
      // Behind the Revoke that never answers, the release and the delivery ran.
      expect(ran.map((r) => r.command._tag)).toContain("ReleaseLease");
      expect(ran.map((r) => r.command._tag)).toContain("Deliver");
      expect(m.s.owed.map((o) => o.command._tag)).toEqual(["Revoke"]);
      // And it is tried again, at its retry, on the alarm, each time later.
      const tries = revokes;
      const at = m.s.owed[0]?.at as number;
      expect(m.s.alarm as number).toBeLessThanOrEqual(at);
      for (let i = 0; i < 10 && revokes === tries; i++) yield* fire(m, obj);
      expect(revokes).toBe(tries + 1);
      // Each retry further off than the last.
      const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
      const row = m.s.owed[0] as O.Owed;
      expect(row.tries).toBeGreaterThanOrEqual(2);
      expect(row.at).toBe(now + O.retryAfter(row.tries - 1));
      expect(O.retryAfter(row.tries - 1)).toBeGreaterThan(O.retryAfter(0));
      expect(m.s.alarm as number).toBeLessThanOrEqual(m.s.owed[0]?.at as number);
    }),
  );

  it.effect("on the alarm, steps the machine before it runs what is owed", () =>
    Effect.gen(function* () {
      const m = memory();
      const ran: Parameters<typeof world>[0] = [];
      const { storage, alarm, world: w } = m.build(world(ran));
      // Rebuilt with an update owed and the move's deadline past: the machine stops trying.
      const intent = {
        ref: "feat",
        expectedOld: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
        newSha: "new",
      };
      m.s.job = {
        request: request(),
        digest: "d1",
        attempt: 1,
        acceptedAt: 0,
        runs: 2,
        checks: 0,
        phase: {
          _tag: "Moving",
          intent,
          deadline: R.MOVE_MS,
          awaiting: "updating",
          reads: 0,
          updates: 1,
          unanswered: [],
        },
      };
      m.s.last = 1;
      m.s.owed = [
        {
          id: 1,
          command: { _tag: "UpdateBranch", attempt: 1, intent, update: 1 },
          at: 0,
          tries: 0,
        },
      ];
      yield* TestClock.adjust(R.MOVE_MS);
      const obj = yield* O.serve(storage, alarm, w);
      yield* fire(m, obj);
      expect(ran.map((r) => r.command._tag)).not.toContain("UpdateBranch");
    }),
  );
});
