// The shell's properties, generated: the runner's object and the slots' object, over a platform
// whose every call may do what it was asked, refuse, or answer nothing, with a start or an update
// that answered nothing landing later, or never. Either object is evicted at any storage operation
// or port call, every outside call is made again at any time, for any attempt or run, and the
// clock jumps past any deadline. After every step the properties are checked against what is
// committed; at the end, with every call answered, the job must end and leave nothing behind.
//
// 1. Owed work is always woken: anything owed has an alarm no later than when it is next tried,
//    and a record has one no later than its machine's next.
// 2. One failing command never stops another: once every call answers, everything owed runs and
//    the job ends (checked at the end of each run).
// 3. A call or command for an attempt or run that moved on runs no port: the files of a done are
//    checked only while the machine waits on that run's result.
// 4. The spec is served once per run, whatever is replayed or evicted.
// 5. "Stopped" is said only when nothing of the attempt runs, or can come up after.
// 6. No container runs without its attempt's lease, nor once the machine believes it stopped.
// 7. No start is sent past its boot deadline or the job's ceiling, and no update past the move's.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import * as JR from "../src/JobRunner.ts";
import type * as JobSlots from "../src/JobSlots.ts";
import type * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import type * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";
import * as SlotsObject from "../src/SlotsObject.ts";
import type * as Slots from "../src/slots.ts";

/** Seeds per run; `SHELL_MODEL_SEEDS` asks for more. */
const SEEDS = Number(process.env.SHELL_MODEL_SEEDS ?? 1_000);
const STEPS = 150;
const KEY = "o/r#5";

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

/** A small seeded generator: the same seed, the same run. */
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

/** What the runs reached, across seeds: the machine's states, and what happened to them. */
const reached = new Set<string>();

/** One run of the model. */
const run = (seed: number) =>
  Effect.gen(function* () {
    const rand = prng(seed);
    const pick = <A>(xs: ReadonlyArray<A>): A => xs[Math.floor(rand() * xs.length)] as A;
    const bad: Array<string> = [];
    const now = Clock.currentTimeMillis;
    /** Calls answer at random until the end, then each does what it was asked. */
    let good = false;
    const chance = (p: number) => !good && rand() < p;

    const request: J.Request = {
      requesterTag: "queue",
      installationId: 7,
      repoId: 42,
      requesterId: "w1",
      prNumber: 5,
      expectedHead: "head0",
      task: pick(["review", "fix", "rebase"] as const),
      agent: rand() < 0.7,
      publishMode: rand() < 0.8 ? "move" : "createOnly",
    };
    const digest = yield* JR.digestOf(request);

    // ---- The platform. ----
    const id = (a: number, r: number) => `${a}/${r}`;
    const up = new Map<string, { attempt: number; container: R.Container }>();
    const flying: Array<{ attempt: number; run: number; container: R.Container }> = [];
    const fenced = new Set<string>();
    const fencedAttempts = new Set<number>();
    let branch = "head0";
    const pendingUpdates: Array<{ expectedOld: string; newSha: string }> = [];
    /** Attempts the runner has said "stopped" of, to the slots. */
    const saidStopped = new Set<number>();
    const runs: Array<{ attempt: number; run: number; container: R.Container }> = [];
    const served = new Map<string, number>();

    const comesUp = (a: number, r: number, container: R.Container) => {
      if (fenced.has(id(a, r)) || fencedAttempts.has(a)) return;
      if (saidStopped.has(a)) bad.push(`run ${id(a, r)} came up after "stopped" was said`);
      up.set(id(a, r), { attempt: a, container });
    };

    // ---- The runner's storage, with its alarm, evicted at any operation. ----
    const rs = {
      job: undefined as R.Job | undefined,
      owed: [] as Array<O.Owed>,
      nextId: 1,
      last: 0,
      box: undefined as M.Box | undefined,
      spec: undefined as string | undefined,
      alarm: null as number | null,
    };
    const rlock = Semaphore.makeUnsafe(1);
    let rgen = 0;
    let rEvictIn = 0;
    const rop =
      (gen: number) =>
      <A>(f: () => A): Effect.Effect<A> =>
        Effect.suspend(() => {
          if (rEvictIn > 0 && --rEvictIn === 0) {
            reached.add("evicted at a storage operation");
            rgen++;
          }
          return gen === rgen ? Effect.sync(f) : Effect.die("evicted");
        });
    const runnerStorage = (gen: number): JR.Storage => {
      const op = rop(gen);
      return {
        job: op(() => rs.job),
        putJob: (job) =>
          op(() => {
            rs.job = job;
          }),
        owed: op(() => [...rs.owed]),
        owe: (cs, at) =>
          op(() => {
            for (const command of cs) rs.owed.push({ id: rs.nextId++, command, at, tries: 0 });
          }),
        retry: (i, at) =>
          op(() => {
            rs.owed = rs.owed.map((o) => (o.id === i ? { ...o, at, tries: o.tries + 1 } : o));
          }),
        strike: (i) =>
          op(() => {
            rs.owed = rs.owed.filter((o) => o.id !== i);
          }),
        lastAttempt: op(() => rs.last),
        setLastAttempt: (n) =>
          op(() => {
            rs.last = n;
          }),
        purge: (attempt) =>
          op(() => {
            if (rs.job !== undefined && rs.job.attempt <= attempt) rs.job = undefined;
            if (rs.box !== undefined && rs.box.attempt <= attempt) rs.box = undefined;
            if (rs.job === undefined) rs.spec = undefined;
          }),
        spec: op(() => rs.spec),
        putSpec: (spec) =>
          op(() => {
            rs.spec = spec;
          }),
        forgetSpec: op(() => {
          rs.spec = undefined;
        }),
        box: op(() => rs.box),
        putBox: (box) =>
          op(() => {
            rs.box = box;
          }),
        // All of it, its alarm with it, or none: an eviction rolls it back.
        transaction: (effect) =>
          Semaphore.withPermit(
            rlock,
            Effect.suspend(() => {
              const saved = { ...rs, owed: [...rs.owed] };
              return Effect.onExit(effect, (exit) =>
                Effect.sync(() => {
                  if (exit._tag === "Failure") Object.assign(rs, saved);
                }),
              );
            }),
          ),
      };
    };
    const runnerAlarm = (gen: number): O.Alarm => {
      const op = rop(gen);
      return {
        get: op(() => rs.alarm),
        set: (at) =>
          op(() => {
            rs.alarm = at;
          }),
        delete: op(() => {
          rs.alarm = null;
        }),
      };
    };

    // ---- The slots' storage, with its alarm, evicted at any operation. ----
    const ss = {
      leases: new Map<string, Slots.Lease>(),
      seen: new Map<string, Slots.Seen>(),
      lastRound: null as number | null,
      alarm: null as number | null,
    };
    const slock = Semaphore.makeUnsafe(1);
    let sgen = 0;
    let sEvictIn = 0;
    const sop =
      (gen: number) =>
      <A>(f: () => A): Effect.Effect<A> =>
        Effect.suspend(() => {
          if (sEvictIn > 0 && --sEvictIn === 0) sgen++;
          return gen === sgen ? Effect.sync(f) : Effect.die("evicted");
        });
    const slotsStorage = (gen: number): SlotsObject.Storage => {
      const op = sop(gen);
      return {
        all: op(() => new Map(ss.leases)),
        put: (lease) =>
          op(() => {
            ss.leases.set(lease.key, lease);
          }),
        remove: (key) =>
          op(() => {
            ss.leases.delete(key);
          }),
        seen: op(() => new Map(ss.seen)),
        see: (key, s) =>
          op(() => {
            ss.seen.set(key, s);
          }),
        forget: (key) =>
          op(() => {
            ss.seen.delete(key);
          }),
        lastRound: op(() => ss.lastRound),
        roundBegan: (at) =>
          op(() => {
            ss.lastRound = Math.max(ss.lastRound ?? at, at);
          }),
        transaction: (effect) =>
          Semaphore.withPermit(
            slock,
            Effect.suspend(() => {
              const saved = {
                leases: new Map(ss.leases),
                seen: new Map(ss.seen),
                lastRound: ss.lastRound,
                alarm: ss.alarm,
              };
              return Effect.onExit(effect, (exit) =>
                Effect.sync(() => {
                  if (exit._tag === "Failure") Object.assign(ss, saved);
                }),
              );
            }),
          ),
      };
    };
    const slotsAlarm = (gen: number): SlotsObject.Alarm => {
      const op = sop(gen);
      return {
        get: op(() => ss.alarm),
        set: (at) =>
          op(() => {
            ss.alarm = at;
          }),
        delete: op(() => {
          ss.alarm = null;
        }),
      };
    };

    // ---- The objects, each rebuilt once evicted. ----
    type Runner = Effect.Success<ReturnType<typeof JR.make>>;
    type Slotted = Effect.Success<ReturnType<typeof SlotsObject.serve>>;
    let runner: { gen: number; it: Runner } | undefined;
    let slots: { gen: number; it: Slotted } | undefined;

    /** A port's call, as an evicted instance cannot finish it: it may act, then the answer is lost. */
    const portOf =
      (gen: number) =>
      <A>(act: () => A, unknown: A): Effect.Effect<A> =>
        Effect.suspend(() => {
          if (gen !== rgen) return Effect.die("evicted");
          const answer = act();
          if (chance(0.03)) {
            reached.add("evicted as it called");
            rgen++;
            return Effect.die("evicted as it called");
          }
          return Effect.succeed(chance(0.1) ? unknown : answer);
        });

    const ports = (gen: number): JR.Ports => {
      const port = portOf(gen);
      return {
        containers: {
          start: (c) =>
            port((): JR.Answer<undefined, undefined> => {
              runs.push({ attempt: c.attempt, run: c.run, container: c.container });
              const job = rs.job;
              const b = job?.phase as { bootDeadline?: number; ending?: unknown } | undefined;
              const at = nowSync();
              if (
                job === undefined ||
                (b?.bootDeadline !== undefined && at >= b.bootDeadline) ||
                at >= job.acceptedAt + R.JOB_CEILING_MS
              )
                bad.push(`start ${id(c.attempt, c.run)} sent past its deadline`);
              if (fenced.has(id(c.attempt, c.run)) || fencedAttempts.has(c.attempt))
                return JR.DidNot();
              const r = good ? 0 : rand();
              if (r < 0.6) {
                comesUp(c.attempt, c.run, c.container);
                return JR.Did();
              }
              if (r < 0.7) return JR.DidNot();
              if (r < 0.9) flying.push({ attempt: c.attempt, run: c.run, container: c.container });
              return JR.Unknown;
            }, JR.Unknown),
          stop: (a, r) =>
            port((): JR.Answer => {
              if (!chance(0.15)) up.delete(id(a, r));
              return JR.Did();
            }, JR.Unknown),
          status: (a, r) => port(() => JR.Did(up.has(id(a, r))), JR.Unknown),
          destroy: (a, r) =>
            port((): JR.Answer<undefined, undefined> => {
              if (chance(0.15)) return JR.Unknown;
              fenced.add(id(a, r));
              up.delete(id(a, r));
              return JR.Did();
            }, JR.Unknown),
          destroyAttempt: (a) =>
            port((): JR.Answer<undefined, undefined> => {
              if (chance(0.15)) return JR.Unknown;
              fencedAttempts.add(a);
              for (const [k, v] of up) if (v.attempt === a) up.delete(k);
              return JR.Did();
            }, JR.Unknown),
        },
        slots: {
          acquire: (attempt, acceptedAt) =>
            Effect.gen(function* () {
              const s = yield* slotsNow;
              const got = yield* Effect.exit(
                s.acquire({ key: KEY, installationId: 7, attempt, acceptedAt }),
              );
              if (got._tag === "Failure" || chance(0.1)) return JR.Unknown;
              const t = got.value._tag;
              return t === "Acquired" || t === "Held" ? JR.Did() : JR.DidNot();
            }),
          release: (attempt) =>
            Effect.gen(function* () {
              const s = yield* slotsNow;
              const got = yield* Effect.exit(s.release(KEY, attempt));
              return got._tag === "Failure" || chance(0.1) ? JR.Unknown : JR.Did();
            }),
        },
        github: {
          readPr: () => port(() => JR.Did(pr), JR.Unknown),
          updateBranch: (intent) =>
            port((): JR.Answer<undefined, undefined> => {
              const job = rs.job;
              const p = job?.phase;
              if (p?._tag !== "Moving" || nowSync() >= p.deadline)
                bad.push(`update sent past the move's deadline`);
              if (branch !== intent.expectedOld) return JR.DidNot();
              const r = good ? 0 : rand();
              if (r < 0.35) {
                branch = intent.newSha;
                return JR.Did();
              }
              if (r < 0.55) return JR.DidNot();
              if (r < 0.8) pendingUpdates.push(intent);
              return JR.Unknown;
            }, JR.Unknown),
          branchSha: () => port(() => JR.Did(branch), JR.Unknown),
        },
        revoke: () => port(() => JR.Did(), JR.Unknown),
        deliver: () =>
          port(
            (): JR.Answer<undefined, undefined> => (chance(0.2) ? JR.DidNot() : JR.Did()),
            JR.Unknown,
          ),
        specOf: (job) => `spec of ${job.attempt}`,
        check: (job) =>
          Effect.sync(() => {
            if (R.stateOf(job) !== "Running:working")
              bad.push(`files checked in ${R.stateOf(job)}`);
            return { _tag: "Output", output: "out" } as const;
          }),
        parts: {
          put: () => Effect.succeed({ sha256: "s" }),
          delete: () => Effect.void,
        },
      };
    };

    /** The clock, read where an effect cannot be. */
    let clockNow = yield* now;
    const nowSync = () => clockNow;

    /** The runners' side, as the slots reach it: "stopped" said is remembered. */
    const said = (a: number) => (s: "stopped" | "running") =>
      Effect.sync(() => {
        if (s !== "stopped") return;
        saidStopped.add(a);
        for (const [k, v] of up)
          if (v.attempt === a) bad.push(`"stopped" said of attempt ${a} with ${k} up`);
        for (const f of flying)
          if (
            f.attempt === a &&
            !fenced.has(id(f.attempt, f.run)) &&
            !fencedAttempts.has(f.attempt)
          )
            bad.push(`"stopped" said of attempt ${a} with a start of ${id(a, f.run)} in flight`);
      });
    const runnerPort: JobSlots.Runner = {
      confirm: (lease) =>
        Effect.flatMap(runnerNow, (r) => Effect.tap(r.confirm(lease), said(lease.attempt))),
      reconcile: (lease) =>
        Effect.flatMap(runnerNow, (r) => Effect.tap(r.reconcile(lease), said(lease.attempt))),
      destroy: (lease) => Effect.flatMap(runnerNow, (r) => r.destroy(lease)),
    };

    const runnerNow: Effect.Effect<Runner> = Effect.gen(function* () {
      for (;;) {
        if (runner !== undefined && runner.gen === rgen) return runner.it;
        const gen = rgen;
        const built = yield* Effect.exit(JR.make(runnerStorage(gen), runnerAlarm(gen), ports(gen)));
        if (built._tag === "Success" && gen === rgen) runner = { gen, it: built.value };
      }
    });
    const slotsNow: Effect.Effect<Slotted> = Effect.gen(function* () {
      for (;;) {
        if (slots !== undefined && slots.gen === sgen) return slots.it;
        const gen = sgen;
        const built = yield* Effect.exit(
          SlotsObject.serve(slotsStorage(gen), runnerPort, slotsAlarm(gen)),
        );
        if (built._tag === "Success" && gen === sgen) slots = { gen, it: built.value };
      }
    });

    /** Moves the clock on by `ms`. */
    const advance = (ms: number) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(ms);
        clockNow = yield* now;
      });

    /** Fires an alarm that is armed and due, as the runtime does: unset while it runs. */
    const fireRunner = Effect.gen(function* () {
      if (rs.alarm === null || rs.alarm > clockNow) return;
      rs.alarm = null;
      const r = yield* runnerNow;
      const done = yield* Effect.exit(r.alarm);
      // The runtime tries a failed alarm again: it stays due.
      if (done._tag === "Failure" && rs.alarm === null) rs.alarm = clockNow;
    });
    const fireSlots = Effect.gen(function* () {
      if (ss.alarm === null || ss.alarm > clockNow) return;
      ss.alarm = null;
      const s = yield* slotsNow;
      const done = yield* Effect.exit(s.alarm);
      if (done._tag === "Failure" && ss.alarm === null) ss.alarm = clockNow;
    });

    /** The properties, against what is committed. */
    const check = (step: string) => {
      const at = clockNow;
      if (rs.job !== undefined) reached.add(R.stateOf(rs.job));
      if (rs.owed.some((o) => o.tries > 1)) reached.add("a command tried again");
      if (flying.length > 0) reached.add("a start in flight");
      if (saidStopped.size > 0) reached.add('"stopped" said');
      if (rs.job !== undefined && rs.job.attempt > 1) reached.add("a later attempt");
      const owedAt = Math.min(...rs.owed.map((o) => o.at));
      if (rs.owed.length > 0 && (rs.alarm === null || rs.alarm > Math.max(at, owedAt)))
        bad.push(`${step}: owed with the alarm at ${rs.alarm}, owed due ${owedAt}`);
      if (rs.job !== undefined) {
        const next = R.nextAlarm(rs.job, at);
        if (rs.alarm === null || rs.alarm > Math.max(at, next))
          bad.push(`${step}: ${R.stateOf(rs.job)} with the alarm at ${rs.alarm}, due ${next}`);
      }
      const slotsNext = SlotsObject.nextAlarm(ss.leases, ss.seen, ss.lastRound);
      if (slotsNext !== null && (ss.alarm === null || ss.alarm > Math.max(at, slotsNext)))
        bad.push(`${step}: slots' alarm at ${ss.alarm}, due ${slotsNext}`);
      for (const [k, v] of up) {
        const lease = ss.leases.get(KEY);
        if (lease?.attempt !== v.attempt) bad.push(`${step}: ${k} up without its lease`);
        const job = rs.job;
        if (job === undefined || job.attempt !== v.attempt || !R.containersMay(job))
          bad.push(
            `${step}: ${k} up while the machine has ${job === undefined ? "no record" : R.stateOf(job)}`,
          );
      }
      for (const [k, n] of served)
        if (n > 1) bad.push(`${step}: the spec of ${k} served ${n} times`);
    };

    // ---- The steps. ----
    for (let i = 0; i < STEPS && bad.length === 0; i++) {
      const r = rand();
      if (chance(0.05)) rEvictIn = 1 + Math.floor(rand() * 12);
      if (chance(0.03)) sEvictIn = 1 + Math.floor(rand() * 8);
      const a = Math.max(1, rs.last - (rand() < 0.2 ? 1 : 0));
      const any = runs.length === 0 ? { attempt: a, run: 1, container: "jobbox" } : pick(runs);
      const caller = { attempt: any.attempt, run: any.run };
      let step = "";
      if (r < 0.1) {
        step = "start";
        yield* Effect.exit(Effect.flatMap(runnerNow, (x) => x.start(request)));
      } else if (r < 0.14) {
        step = "cancel";
        yield* Effect.exit(Effect.flatMap(runnerNow, (x) => x.cancel(digest)));
      } else if (r < 0.18) {
        step = "ack";
        yield* Effect.exit(Effect.flatMap(runnerNow, (x) => x.ack(a)));
      } else if (r < 0.3) {
        step = "runner alarm";
        if (rs.alarm !== null && rs.alarm > clockNow) yield* advance(rs.alarm - clockNow);
        yield* fireRunner;
      } else if (r < 0.36) {
        step = "slots alarm";
        if (ss.alarm !== null && ss.alarm > clockNow) yield* advance(ss.alarm - clockNow);
        yield* fireSlots;
      } else if (r < 0.46) {
        step = "time";
        yield* advance(
          pick([
            1_000,
            R.STOP_TICK_MS,
            R.TICK_MS,
            R.STALE_MS,
            R.BOOT_MS,
            R.MOVE_MS,
            R.RUN_MS,
            R.JOB_CEILING_MS,
          ]),
        );
      } else if (r < 0.52) {
        step = "lands";
        const f = flying.splice(Math.floor(rand() * Math.max(1, flying.length)), 1)[0];
        if (f !== undefined) comesUp(f.attempt, f.run, f.container);
        const u = pendingUpdates.shift();
        if (u !== undefined && branch === u.expectedOld) branch = u.newSha;
      } else if (r < 0.55) {
        step = "dies";
        const k = pick([...up.keys(), ""]);
        up.delete(k);
      } else if (r < 0.64) {
        step = `spec ${id(caller.attempt, caller.run)}`;
        const got = yield* Effect.exit(Effect.flatMap(runnerNow, (x) => x.spec(caller)));
        if (got._tag === "Success" && got.value._tag === "Spec") {
          const k = id(caller.attempt, caller.run);
          served.set(k, (served.get(k) ?? 0) + 1);
        }
      } else if (r < 0.68) {
        step = "upload";
        yield* Effect.exit(
          Effect.flatMap(runnerNow, (x) =>
            x.upload(caller, "result.json", 2, { cancel: Effect.void }),
          ),
        );
      } else if (r < 0.74) {
        step = "done";
        yield* Effect.exit(Effect.flatMap(runnerNow, (x) => x.done(caller)));
      } else if (r < 0.79) {
        step = "publisher fetched";
        yield* Effect.exit(
          Effect.flatMap(runnerNow, (x) => x.publisherFetched(caller.attempt, caller.run)),
        );
      } else if (r < 0.85) {
        step = "prepared";
        const report: R.PrepareReport =
          rand() < 0.6 ? { _tag: "Clean", created: "new1" } : { _tag: "Conflict" };
        yield* Effect.exit(
          Effect.flatMap(runnerNow, (x) => x.prepared(caller.attempt, caller.run, report)),
        );
      } else if (r < 0.89) {
        step = "published";
        const report: R.PublishReport =
          rand() < 0.8 ? { _tag: "Created", created: "new1" } : { _tag: "Rejected", reason: "no" };
        yield* Effect.exit(
          Effect.flatMap(runnerNow, (x) => x.published(caller.attempt, caller.run, report)),
        );
      } else if (r < 0.94) {
        step = "slots round";
        yield* Effect.exit(Effect.flatMap(slotsNow, (s) => s.reconcile));
      } else if (r < 0.97) {
        step = "evict runner";
        reached.add("evicted between calls");
        rgen++;
      } else {
        step = "evict slots";
        sgen++;
      }
      rEvictIn = 0;
      sEvictIn = 0;
      check(`seed ${seed} step ${i} (${step})`);
    }

    // ---- The end: every call answers, nothing is evicted, and the job must end clean. ----
    good = true;
    rEvictIn = 0;
    sEvictIn = 0;
    for (const f of flying.splice(0)) comesUp(f.attempt, f.run, f.container);
    for (let i = 0; i < 2_000 && bad.length === 0; i++) {
      const next = Math.min(rs.alarm ?? Infinity, ss.alarm ?? Infinity);
      if (next === Infinity) break;
      if (next > clockNow) yield* advance(next - clockNow);
      yield* fireRunner;
      yield* fireSlots;
      check(`seed ${seed} end ${i}`);
    }
    if (bad.length === 0) {
      if (rs.owed.length > 0)
        bad.push(`seed ${seed}: still owed ${rs.owed.map((o) => o.command._tag).join(",")}`);
      if (rs.job !== undefined) bad.push(`seed ${seed}: never ended, ${R.stateOf(rs.job)}`);
      if (up.size > 0) bad.push(`seed ${seed}: left up ${[...up.keys()].join(",")}`);
      if (ss.leases.size > 0) bad.push(`seed ${seed}: left a lease`);
    }
    return bad;
  });

describe("the shell, generated", () => {
  it.effect(
    `holds its properties for ${SEEDS} seeds of ${STEPS} steps, and ends every job clean`,
    () =>
      Effect.gen(function* () {
        const failures: Array<string> = [];
        for (let seed = 1; seed <= SEEDS && failures.length < 5; seed++)
          failures.push(...(yield* run(seed)).slice(0, 1));
        if (failures.length > 0) console.log(failures.join("\n"));
        expect(failures).toEqual([]);
        console.log(`reached: ${[...reached].sort().join(", ")}`);
        // The states and happenings the properties are about, each reached by some seed.
        for (const want of [
          "Leased",
          "Preparing:booting",
          "Preparing:ending",
          "Running:booting",
          "Running:working",
          "Running:ending",
          "Publishing:booting",
          "Moving:updating",
          "Moving:reading",
          "Moving:confirming",
          "Stopping",
          "Notifying",
          "Delivered",
          "a later attempt",
          "a start in flight",
          "a command tried again",
          '"stopped" said',
          "evicted at a storage operation",
          "evicted as it called",
          "evicted between calls",
        ])
          expect([...reached], want).toContain(want);
      }),
    600_000,
  );
});
