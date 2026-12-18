// The shell's properties, generated: two runner objects, each a job of its own key, and the slots'
// object they share, over a platform whose every call is in flight until a later step answers it:
// done, done with its answer lost, never landed, or failed. Every outside call, and every alarm, runs
// as a fiber of its own, so calls interleave across their awaits; an alarm fires while commands are
// in flight. Any object is evicted at any storage operation, as a call answers, or between steps; a
// storage operation fails with the object still alive; the slots' clock runs apart from the
// runners'; their slots are few, so a job finds them full; one kind of command may fail for good.
// Time passes by the step, now and then by the seed's next crossing of a time the package counts by
// (`./times.ts`), so a call in flight across it takes that long; the seeds between them take every
// one (`crossed`).
//
// Checked after every step, against what is committed, and at the boundaries as calls are made:
// 1. Owed work is always woken: anything owed has an alarm no later than when it is next tried, or,
//    while a command is in flight, a floor `STOP_TICK_MS` on; a record's no later than its tick;
//    the slots' no later than their rows need. No alarm is armed for now while a command is in flight.
// 2. One failing command never stops another: at the end, every call answering but the kind broken
//    for good, everything else owed runs, and the job ends.
// 3. Nothing is judged against a record that moved on: no command is sent that the properties do not
//    want sent (by an oracle of its own, apart from the machine's table); the files of a done are
//    checked only while the machine waits on that run; a purge names an attempt something owes; a
//    destroy of every run of an attempt comes from the slots only.
// 4. The spec of a run is served once; served, the record has its fetch in the same commit; and a
//    JobBox's run is fetched only once its spec was served.
// 5. "Stopped" is said only when nothing of the attempt runs or is starting, and nothing of it comes
//    up after.
// 6. No container runs without its attempt's lease, nor once the machine can have none; the slots
//    never hold more leases than they have slots.
// 7. Nothing is sent past its own deadline: checked by the same oracle, and as each call is made.
// 8. A start is answered as the job it asks for: one asking for another request than the live
//    job's is refused as `IdReused`.
//
// Besides: once the slots have taken an attempt's release, no lease of that attempt is held again
// (6); a run's files are checked in flight, as the deadline or a cancel comes, and every `done`
// told `Done` or "past its time" is told the first such answer for its run, and what the machine
// recorded (3). Calls in flight are answered in any order: at random, or the newest first, so an
// acquire can land after its release.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import * as JR from "../../src/JobRunner.ts";
import type * as JobSlots from "../../src/JobSlots.ts";
import type * as J from "../../src/job.ts";
import type * as M from "../../src/mailbox.ts";
import * as O from "../../src/RunnerObject.ts";
import * as R from "../../src/runner.ts";
import * as SlotsObject from "../../src/SlotsObject.ts";
import type * as Slots from "../../src/slots.ts";
import { requestOf } from "../../src/testing.ts";
import { CREDENTIALS, custodyStore } from "./custody.ts";
import { crossing } from "./times.ts";
import { wanted } from "./wanted.ts";

export const STEPS = 160;
const KEYS = ["o/r#5", "o/r#6"] as const;

const pr = (n: number): J.Pr => ({
  number: n,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
});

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

/** How a call in flight is answered. */
type Settle = "answer" | "lost" | "unanswered" | "fail";

/** What the runs reached, across seeds: the machine's states, and what happened to them. */
export const reached = new Set<string>();

/** Every crossing a step of time took, across seeds. */
export const crossed = new Set<number>();

/** One run of the model: the properties it found broken, each named. */
export const run = (seed: number) =>
  Effect.gen(function* () {
    const rand = prng(seed);
    const pick = <A>(xs: ReadonlyArray<A>): A => xs[Math.floor(rand() * xs.length)] as A;
    const bad: Array<string> = [];
    let where = "start";
    /** How many crossings this seed's steps of time took. */
    let crossings = 0;
    const flag = (property: string, what: string) => {
      bad.push(`seed ${seed} (${profile}${calm ? ", calm" : ""}), ${where}: [${property}] ${what}`);
      if (process.env.SHELL_MODEL_SEED !== undefined && bad.length === 1)
        for (const x of runners)
          console.log(
            JSON.stringify({
              key: x.key,
              now: clockNow,
              alarm: x.s.alarm,
              state: x.s.job === undefined ? null : R.stateOf(x.s.job),
              tickAt: x.s.job?.tickAt,
              gen: x.gen,
              instance: x.instance?.gen,
              calls: x.calls,
              draining: x.draining,
              callsOf: [...x.callsOf],
              owed: x.s.owed.map((o) => [o.command._tag, o.at, o.tries]),
            }),
          );
    };
    /** Calls answer at random until the end, then each does what it was asked. */
    let good = false;
    /**
     * What the seed leans to: a mix, or the steps one family of properties needs most, so each is
     * reached often enough to be caught within the seeds CI runs. Stopping: cancels, deadlines,
     * starts that never answer, the slots asking. Leases: the slots' rounds and alarms, acquires
     * answered after their release, runners that do not answer. Moving: rebases, updates and reads
     * in flight. Spec: the container's calls, and done with its check in flight.
     */
    const profile = pick(["mix", "mix", "stopping", "leases", "moving", "spec"] as const);
    reached.add(`a seed leaning to ${profile}`);
    /**
     * A calm seed: faults a third as often, and calls from the live run, so jobs get far. Never one
     * leaning to stopping or leases, which need the faults.
     */
    const calm = profile !== "stopping" && profile !== "leases" && rand() < 0.35;
    const BASE = {
      start: 8,
      cancel: 3,
      ack: 3,
      answer: 26,
      alarm: 7,
      slotsAlarm: 3,
      time: 6,
      land: 4,
      dies: 1,
      spec: 6,
      upload: 3,
      done: 4,
      publisherFetched: 4,
      prepared: 5,
      published: 4,
      round: 6,
      evict: 4,
      slotsEvict: 3,
      acquireAgain: 1,
    };
    type Action = keyof typeof BASE;
    const LEAN: Record<typeof profile, Partial<Record<Action, number>>> = {
      mix: {},
      stopping: { cancel: 8, round: 3, alarm: 2, land: 2, prepared: 3, publisherFetched: 2 },
      leases: {
        round: 4,
        slotsAlarm: 3,
        time: 2,
        start: 2,
        cancel: 4,
        evict: 2,
        slotsEvict: 2,
        acquireAgain: 8,
      },
      moving: { alarm: 2, time: 2, land: 3 },
      spec: { spec: 3, publisherFetched: 3, done: 3, upload: 2 },
    };
    const weights = Object.entries(BASE).map(
      ([a, w]) => [a as Action, w * (LEAN[profile][a as Action] ?? 1)] as const,
    );
    const total = weights.reduce((n, [, w]) => n + w, 0);
    const act = (): Action => {
      let r = rand() * total;
      for (const [a, w] of weights) {
        r -= w;
        if (r < 0) return a;
      }
      return "slotsEvict";
    };
    const chance = (p: number) => !good && rand() < (calm ? p / 3 : p);
    let clockNow = yield* Clock.currentTimeMillis;
    /** The runners' clock: what a call from the slots to a runner runs on, not the slots'. */
    const runnersClock = yield* Clock.Clock;
    // Leaning to leases, the slots' clock is often behind: an acquire lands looking fresh to them
    // after its runner has given it up.
    const skew =
      profile === "leases"
        ? pick([0, -20_000, -59_000, -59_000, 59_000])
        : pick([0, 0, 20_000, -20_000, 59_000, -59_000]);
    const limits = { perInstallation: pick([1, 2]), total: pick([1, 2]) };
    const broken = pick(["none", "none", "Revoke", "Deliver", "ReleaseLease"] as const);
    if (skew !== 0) reached.add("the slots' clock apart");
    if (broken !== "none") reached.add(`${broken} broken for good`);

    /** Calls in flight, each answered by a later step. */
    const pending: Array<{
      readonly key: string;
      readonly d: Deferred.Deferred<Settle>;
      /** What the call is, when it matters to how the seed leans. */
      readonly what?: string;
    }> = [];
    /** Copies of acquires to deliver again at the end of the step, delayed in the platform. */
    const copies: Array<{ key: string; attempt: number; acceptedAt: number }> = [];
    /** Runs `effect` as a fiber of its own, as an outside call or the runtime's alarm is. */
    const fork = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.asVoid(Effect.forkDetach(Effect.exit(effect)));
    /** Storage operations made, by every object: quiet once none is made for a while. */
    let ops = 0;
    /** Lets the fibers run until each waits on a call in flight: no storage touched meanwhile. */
    const settleDown = Effect.gen(function* () {
      for (let round = 0; round < 200; round++) {
        const before = ops;
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        if (ops === before) return;
      }
    });

    // ---- The slots, on their own clock, evicted at any operation. ----
    const ss = {
      leases: new Map<string, Slots.Lease>(),
      seen: new Map<string, Slots.Seen>(),
      fences: new Map<string, Slots.Fence>(),
      lastRound: null as number | null,
      alarm: null as number | null,
    };
    const slock = Semaphore.makeUnsafe(1);
    let sgen = 0;
    let sEvictIn = 0;
    let slotsCalling = 0;
    const skewed = <A, E>(effect: Effect.Effect<A, E>) =>
      Clock.clockWith((c) =>
        Effect.provideService(effect, Clock.Clock, {
          ...c,
          currentTimeMillisUnsafe: () => c.currentTimeMillisUnsafe() + skew,
          currentTimeMillis: Effect.map(c.currentTimeMillis, (t) => t + skew),
          currentTimeNanosUnsafe: () => c.currentTimeNanosUnsafe() + BigInt(skew) * 1_000_000n,
          currentTimeNanos: Effect.map(c.currentTimeNanos, (t) => t + BigInt(skew) * 1_000_000n),
        }),
      );
    const sop =
      (gen: number) =>
      <A>(f: () => A): Effect.Effect<A> =>
        Effect.suspend(() => {
          ops++;
          if (sEvictIn > 0 && --sEvictIn === 0) {
            reached.add("the slots evicted at a storage operation");
            sgen++;
          }
          return gen === sgen ? Effect.sync(f) : Effect.die("evicted");
        });
    const slotsStorage = (gen: number): SlotsObject.Storage => {
      const op = sop(gen);
      return {
        all: op(() => new Map(ss.leases)),
        put: (lease) => op(() => void ss.leases.set(lease.key, lease)),
        remove: (key) => op(() => void ss.leases.delete(key)),
        seen: op(() => new Map(ss.seen)),
        see: (key, s) => op(() => void ss.seen.set(key, s)),
        forget: (key) => op(() => void ss.seen.delete(key)),
        fences: op(() => new Map(ss.fences)),
        fence: (key, f) => op(() => void ss.fences.set(key, f)),
        lift: (key) => op(() => void ss.fences.delete(key)),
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
                fences: new Map(ss.fences),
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

    // ---- The runners: one job each. ----
    type Instance = Effect.Success<ReturnType<typeof JR.make>>;
    interface Runner {
      readonly key: string;
      readonly n: number;
      readonly request: J.Request;
      readonly digest: string;
      s: {
        job: R.Job | undefined;
        owed: Array<O.Owed>;
        nextId: number;
        last: number;
        box: M.Box | undefined;
        spec: string | undefined;
        alarm: number | null;
      };
      readonly lock: Semaphore.Semaphore;
      gen: number;
      evictIn: number;
      failIn: number;
      calls: number;
      /** Whether the live instance has a drain running, read before each check. */
      draining: boolean;
      /** A storage operation failed since its alarm last fired: a drain's floor may be left. */
      faulted: boolean;
      /** Calls in flight of each instance, by its generation. */
      callsOf: Map<number, number>;
      unreachable: boolean;
      instance: { gen: number; it: Instance } | undefined;
      runs: Array<{ attempt: number; run: number; container: R.Container }>;
      served: Map<string, number>;
      saidStopped: Set<number>;
      up: Map<string, { attempt: number; container: R.Container }>;
      flying: Array<{ attempt: number; run: number; container: R.Container }>;
      /** Starts in flight that land only once everything else is over. */
      slow: Array<{ attempt: number; run: number; container: R.Container }>;
      fenced: Set<string>;
      fencedAttempts: Set<number>;
      /** Attempts whose release the slots have taken. */
      released: Set<number>;
      /** The first answer `done` was told for each run, `Done` or "past its time". */
      told: Map<string, string>;
      /** A request other than the job's, for the same key. */
      readonly other: J.Request;
      /** Whether the machine took each run's `Done`, as it last stepped one. */
      taken: Map<string, boolean>;
      /** Every request a record was stored with, as canonical text. */
      stored: Set<string>;
      /** Acquires sent: the platform may deliver a copy of one again, late. */
      acquires: Array<{ attempt: number; acceptedAt: number }>;
      branch: string;
      pendingUpdates: Array<{ expectedOld: string; newSha: string }>;
    }
    const id = (a: number, r: number) => `${a}/${r}`;

    const runners: Array<Runner> = [];
    for (const [n, key] of KEYS.entries()) {
      const request: J.Request = requestOf(
        pick(
          profile === "moving" || profile === "stopping"
            ? (["rebase", "rebase", "fix"] as const)
            : profile === "spec"
              ? (["review", "fix", "review"] as const)
              : (["review", "fix", "fix", "rebase", "rebase"] as const),
        ),
        {
          requesterId: `w${n}`,
          prNumber: 5 + n,
          agent: rand() < 0.8,
          publishMode: rand() < 0.85 ? "move" : "createOnly",
        },
      );
      runners.push({
        key,
        n,
        request,
        digest: yield* JR.digestOf(request),
        s: {
          job: undefined,
          owed: [],
          nextId: 1,
          last: 0,
          box: undefined,
          spec: undefined,
          alarm: null,
        },
        lock: Semaphore.makeUnsafe(1),
        gen: 0,
        evictIn: 0,
        failIn: 0,
        calls: 0,
        draining: false,
        faulted: false,
        callsOf: new Map(),
        unreachable: false,
        instance: undefined,
        runs: [],
        served: new Map(),
        saidStopped: new Set(),
        up: new Map(),
        flying: [],
        slow: [],
        fenced: new Set(),
        fencedAttempts: new Set(),
        released: new Set(),
        told: new Map(),
        taken: new Map(),
        stored: new Set(),
        acquires: [],
        other: requestOf(request.task === "review" ? "fix" : "review", {
          requesterId: `w${n}`,
          prNumber: 5 + n,
        }),
        branch: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
        pendingUpdates: [],
      });
    }

    const comesUp = (x: Runner, a: number, r: number, container: R.Container) => {
      if (x.fenced.has(id(a, r)) || x.fencedAttempts.has(a)) return;
      if (x.saidStopped.has(a))
        flag("5", `${x.key} run ${id(a, r)} came up after "stopped" was said`);
      x.up.set(id(a, r), { attempt: a, container });
    };

    const rop =
      (x: Runner, gen: number) =>
      <A>(f: () => A): Effect.Effect<A> =>
        Effect.suspend(() => {
          ops++;
          if (x.evictIn > 0 && --x.evictIn === 0) {
            reached.add("evicted at a storage operation");
            x.gen++;
          }
          if (gen !== x.gen) return Effect.die("evicted");
          if (x.failIn > 0 && --x.failIn === 0) {
            reached.add("a storage operation failed, the object alive");
            x.faulted = true;
            return Effect.die("storage failed");
          }
          return Effect.sync(f);
        });
    const runnerStorage = (x: Runner, gen: number): JR.Storage => {
      const op = rop(x, gen);
      const s = () => x.s;
      return {
        job: op(() => s().job),
        putJob: (job) =>
          op(() => {
            s().job = job;
            if (job !== undefined) x.stored.add(JR.canonical(job.request));
          }),
        owed: op(() => [...s().owed]),
        owe: (cs, at) =>
          op(() => {
            for (const command of cs) s().owed.push({ id: s().nextId++, command, at, tries: 0 });
          }),
        retry: (i, at) =>
          op(() => {
            s().owed = s().owed.map((o) => (o.id === i ? { ...o, at, tries: o.tries + 1 } : o));
          }),
        strike: (i) =>
          op(() => {
            s().owed = s().owed.filter((o) => o.id !== i);
          }),
        lastAttempt: op(() => s().last),
        setLastAttempt: (n) =>
          op(() => {
            s().last = n;
          }),
        purge: (attempt) =>
          op(() => {
            // A purge names an attempt a Purge owed names: never more than that attempt's.
            if (!s().owed.some((o) => o.command._tag === "Purge" && o.command.attempt === attempt))
              flag("3", `${x.key} purged attempt ${attempt}, which no purge owed names`);
            const job = s().job;
            if (job !== undefined && job.attempt <= attempt) s().job = undefined;
            const box = s().box;
            if (box !== undefined && box.attempt <= attempt) s().box = undefined;
            if (s().job === undefined) s().spec = undefined;
          }),
        spec: op(() => s().spec),
        ...custodyStore(),
        putSpec: (spec) =>
          op(() => {
            s().spec = spec;
          }),
        forgetSpec: op(() => {
          s().spec = undefined;
        }),
        box: op(() => s().box),
        putBox: (box) =>
          op(() => {
            s().box = box;
          }),
        transaction: (effect) =>
          Semaphore.withPermit(
            x.lock,
            Effect.suspend(() => {
              const saved = { ...x.s, owed: [...x.s.owed] };
              // What the machine took rolls back with the rows it was stepped in.
              const taken = new Map(x.taken);
              return Effect.onExit(effect, (exit) =>
                Effect.sync(() => {
                  if (exit._tag === "Failure") {
                    Object.assign(x.s, saved);
                    x.taken = taken;
                  }
                }),
              );
            }),
          ),
      };
    };
    const runnerAlarm = (x: Runner, gen: number): O.Alarm => {
      const op = rop(x, gen);
      return {
        get: op(() => x.s.alarm),
        set: (at) =>
          op(() => {
            // Set for now while its own drain has a call in flight: the runtime would spin on it.
            if ((x.callsOf.get(gen) ?? 0) > 0 && at <= clockNow)
              flag("1", `${x.key} set its alarm for now while a command was in flight`);
            x.s.alarm = at;
          }),
        delete: op(() => {
          x.s.alarm = null;
        }),
      };
    };

    /**
     * A port's call, in flight until a step answers it. `act` is what the platform does, run as
     * it lands: done, its answer then lost; never landed; or the call failed. An instance evicted
     * meanwhile never takes its answer.
     */
    const inflight = <A>(
      x: Runner,
      gen: number,
      act: Effect.Effect<A>,
      unknown: A,
      /** A call a drain makes: the slots' destroy of an attempt is not one. */
      drained = true,
      what?: string,
    ): Effect.Effect<A> =>
      Effect.gen(function* () {
        if (gen !== x.gen) return yield* Effect.die("evicted");
        const d = yield* Deferred.make<Settle>();
        pending.push({ key: x.key, d, what });
        x.calls++;
        if (drained) x.callsOf.set(gen, (x.callsOf.get(gen) ?? 0) + 1);
        const how = yield* Deferred.await(d).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              x.calls--;
              if (drained) x.callsOf.set(gen, (x.callsOf.get(gen) ?? 1) - 1);
            }),
          ),
        );
        if (how === "fail") return yield* Effect.die("the call failed");
        if (how === "unanswered") return unknown;
        const a = yield* act;
        if (gen !== x.gen) return yield* Effect.die("evicted as it answered");
        return how === "lost" ? unknown : a;
      });

    /** The slots' refusal of an acquire, noted. */
    const answeredNot = (tag: string): JR.Answer<undefined, undefined> => {
      reached.add(`slots answered ${tag}`);
      return JR.DidNot();
    };

    /** The runner's commands, judged by the oracle as the object finds each current. */
    const machine = (x: Runner): O.Machine => ({
      ...O.MACHINE,
      // Whether each `Done` was taken: the record's result is the one it carried.
      step: (job, e, now) => {
        const out = R.step(job, e, now);
        if (e._tag === "Done" && job !== undefined && job.attempt === e.attempt) {
          const p = out.job?.phase as { ending?: unknown; result?: unknown } | undefined;
          x.taken.set(id(e.attempt, e.run), p?.ending === e.result || p?.result === e.result);
        }
        return out;
      },
      current: (job, c, now) => {
        const found = R.current(job, c, now);
        if (found && !wanted(job, c, now))
          flag(
            c._tag === "UpdateBranch" ||
              c._tag === "StartContainer" ||
              c._tag === "ReadBranch" ||
              c._tag === "Deliver"
              ? "7"
              : "3",
            `${x.key} found ${c._tag} current, which the properties do not want sent`,
          );
        return found;
      },
    });

    const ports = (x: Runner, gen: number): JR.Ports => {
      const call = <A>(act: () => A, unknown: A) => inflight(x, gen, Effect.sync(act), unknown);
      const breaks = (tag: string) => broken === tag;
      return {
        containers: {
          start: (c) =>
            Effect.suspend(() => {
              x.runs.push({ attempt: c.attempt, run: c.run, container: c.container });
              return call((): JR.Answer<undefined, undefined> => {
                if (x.fenced.has(id(c.attempt, c.run)) || x.fencedAttempts.has(c.attempt))
                  return JR.DidNot();
                const r = good
                  ? 0
                  : rand() * (profile === "stopping" ? 0.5 : 1) +
                    (profile === "stopping" ? 0.4 : 0);
                if (r < 0.6) {
                  comesUp(x, c.attempt, c.run, c.container);
                  return JR.Did();
                }
                if (r < 0.7) return JR.DidNot();
                if (r < 0.9)
                  (rand() < (profile === "stopping" ? 0.85 : 0.5) ? x.slow : x.flying).push({
                    attempt: c.attempt,
                    run: c.run,
                    container: c.container,
                  });
                return JR.Unknown;
              }, JR.Unknown);
            }),
          stop: (a, r) =>
            call((): JR.Answer => {
              if (!chance(0.15)) x.up.delete(id(a, r));
              return JR.Did();
            }, JR.Unknown),
          status: (a, r) => call(() => JR.Did(x.up.has(id(a, r))), JR.Unknown),
          destroy: (a, r) =>
            inflight(
              x,
              gen,
              Effect.sync((): JR.Answer<undefined, undefined> => {
                x.fenced.add(id(a, r));
                x.up.delete(id(a, r));
                return JR.Did();
              }),
              JR.Unknown,
              true,
              "destroy",
            ),
          destroyAttempt: (a) =>
            Effect.suspend(() => {
              if (slotsCalling === 0)
                flag(
                  "6",
                  `${x.key} destroyed every run of attempt ${a}, asked by none but the slots`,
                );
              return inflight(
                x,
                gen,
                Effect.sync((): JR.Answer<undefined, undefined> => {
                  x.fencedAttempts.add(a);
                  for (const [k, v] of x.up) if (v.attempt === a) x.up.delete(k);
                  return JR.Did();
                }),
                JR.Unknown,
                false,
              );
            }),
        },
        slots: {
          acquire: (attempt, acceptedAt) =>
            Effect.andThen(
              Effect.sync(() => x.acquires.push({ attempt, acceptedAt })),
              inflight(
                x,
                gen,
                Effect.map(
                  Effect.exit(
                    skewed(
                      Effect.flatMap(slotsNow, (s) =>
                        s.acquire({ key: x.key, installationId: 7, attempt, acceptedAt }),
                      ),
                    ),
                  ),
                  (got): JR.Answer<undefined, undefined> =>
                    got._tag === "Failure"
                      ? JR.Unknown
                      : got.value._tag === "Acquired" || got.value._tag === "Held"
                        ? JR.Did()
                        : answeredNot(got.value._tag),
                ),
                JR.Unknown,
              ),
            ),
          release: (attempt, acceptedAt) =>
            breaks("ReleaseLease")
              ? Effect.succeed(JR.Unknown)
              : inflight(
                  x,
                  gen,
                  Effect.map(
                    Effect.exit(
                      skewed(
                        Effect.flatMap(slotsNow, (s) => s.release(x.key, attempt, acceptedAt)),
                      ),
                    ),
                    (got): JR.Answer => {
                      if (got._tag === "Failure") return JR.Unknown;
                      x.released.add(attempt);
                      // Leaning to leases, a copy of the attempt's acquire, delayed, often lands
                      // right after: while it may still look fresh.
                      const copy = x.acquires.filter((q) => q.attempt === attempt).at(-1);
                      if (profile === "leases" && copy !== undefined && rand() < 0.5)
                        copies.push({ key: x.key, ...copy });
                      return JR.Did();
                    },
                  ),
                  JR.Unknown,
                ),
        },
        github: {
          readPr: () => call(() => JR.Did(pr(x.request.prNumber)), JR.Unknown),
          updateBranch: (intent) =>
            call((): JR.Answer<undefined, undefined> => {
              if (x.branch !== intent.expectedOld) return JR.DidNot();
              // Leaning to moving, an update mostly lands late, or its answer never comes.
              const r = good ? 0 : profile === "moving" ? 0.35 + rand() * 0.65 : rand();
              if (r < 0.35) {
                x.branch = intent.newSha;
                return JR.Did();
              }
              if (r < 0.55) return JR.DidNot();
              if (r < 0.8) x.pendingUpdates.push(intent);
              return JR.Unknown;
            }, JR.Unknown),
          branchSha: () => call(() => JR.Did(x.branch), JR.Unknown),
        },
        credentials: {
          ...CREDENTIALS,
          revoke: () =>
            breaks("Revoke") ? Effect.succeed(JR.Unknown) : call(() => JR.Did(), JR.Unknown),
        },
        deliver: () =>
          breaks("Deliver")
            ? Effect.succeed(JR.Unknown)
            : call(
                (): JR.Answer<undefined, undefined> => (chance(0.2) ? JR.DidNot() : JR.Did()),
                JR.Unknown,
              ),
        handed: () => null,
        specOf: (job) => `spec of ${job.attempt}`,
        // The files' check takes its time: a deadline or a cancel can come meanwhile.
        check: (job) =>
          Effect.suspend(() => {
            if (R.stateOf(job) !== "Running:working")
              flag("3", `${x.key} checked files in ${R.stateOf(job)}`);
            const out = { _tag: "Output", output: "out" } as const;
            return inflight(x, gen, Effect.succeed(out), out, false);
          }),
        parts: {
          read: () => Effect.succeed(undefined),
          put: () => Effect.succeed({ sha256: "s" }),
          delete: () => Effect.void,
        },
      };
    };

    const runnerNow = (x: Runner): Effect.Effect<Instance> =>
      Effect.gen(function* () {
        for (let i = 0; ; i++) {
          if (x.instance !== undefined && x.instance.gen === x.gen) return x.instance.it;
          const gen = x.gen;
          const built = yield* Effect.exit(
            JR.make(runnerStorage(x, gen), runnerAlarm(x, gen), ports(x, gen), machine(x)),
          );
          if (built._tag === "Success" && gen === x.gen) x.instance = { gen, it: built.value };
          if (i > 20) x.failIn = 0;
        }
      });

    /** The runners as the slots reach them: "stopped" said is remembered, and checked. */
    const said = (x: Runner, a: number) => (s: "stopped" | "running") =>
      Effect.sync(() => {
        if (s !== "stopped") return;
        x.saidStopped.add(a);
        reached.add('"stopped" said');
        for (const [k, v] of x.up)
          if (v.attempt === a) flag("5", `${x.key}: "stopped" said of attempt ${a} with ${k} up`);
        for (const f of [...x.flying, ...x.slow])
          if (f.attempt === a && !x.fenced.has(id(a, f.run)) && !x.fencedAttempts.has(a))
            flag("5", `${x.key}: "stopped" said of attempt ${a} with ${id(a, f.run)} starting`);
      });
    const asSlots = <A, E>(x: Runner, f: (it: Instance) => Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        if (x.unreachable) return yield* Effect.fail("the runner did not answer");
        slotsCalling++;
        return yield* Effect.flatMap(runnerNow(x), f).pipe(
          Effect.provideService(Clock.Clock, runnersClock),
          Effect.ensuring(Effect.sync(() => slotsCalling--)),
        );
      });
    const byKey = (key: string) => runners.find((x) => x.key === key) as Runner;
    const runnerPort: JobSlots.Runner = {
      confirm: (lease) =>
        asSlots(byKey(lease.key), (it) =>
          Effect.tap(it.confirm(lease), said(byKey(lease.key), lease.attempt)),
        ),
      reconcile: (lease) =>
        asSlots(byKey(lease.key), (it) =>
          Effect.tap(it.reconcile(lease), said(byKey(lease.key), lease.attempt)),
        ),
      destroy: (lease) => asSlots(byKey(lease.key), (it) => it.destroy(lease)),
    };

    type Slotted = Effect.Success<ReturnType<typeof SlotsObject.serve>>;
    let slots: { gen: number; it: Slotted } | undefined;
    const slotsNow: Effect.Effect<Slotted> = Effect.gen(function* () {
      for (;;) {
        if (slots !== undefined && slots.gen === sgen) return slots.it;
        const gen = sgen;
        const built = yield* Effect.exit(
          skewed(SlotsObject.serve(slotsStorage(gen), runnerPort, slotsAlarm(gen), limits)),
        );
        if (built._tag === "Success" && gen === sgen) slots = { gen, it: built.value };
      }
    });

    const advance = (ms: number) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(ms);
        clockNow = yield* Clock.currentTimeMillis;
      });

    /** An alarm armed and due fires, as the runtime fires it: unset while it runs, retried if it fails. */
    const fireRunner = (x: Runner) =>
      Effect.gen(function* () {
        if (x.s.alarm === null || x.s.alarm > clockNow) return;
        x.s.alarm = null;
        x.faulted = false;
        if (x.calls > 0) reached.add("an alarm fired with a command in flight");
        const it = yield* runnerNow(x);
        yield* fork(
          Effect.onExit(it.alarm, (exit) =>
            Effect.sync(() => {
              if (exit._tag === "Failure" && x.s.alarm === null) x.s.alarm = clockNow;
            }),
          ),
        );
      });
    /** The slots' alarm handlers running: the runtime has their alarm unset meanwhile. */
    let slotsFiring = 0;
    const fireSlots = Effect.gen(function* () {
      if (ss.alarm === null || ss.alarm > clockNow + skew) return;
      ss.alarm = null;
      const s = yield* slotsNow;
      slotsFiring++;
      yield* fork(
        Effect.onExit(skewed(s.alarm), (exit) =>
          Effect.sync(() => {
            slotsFiring--;
            if (exit._tag === "Failure" && ss.alarm === null) ss.alarm = clockNow + skew;
          }),
        ),
      );
    });

    /** Whether each live instance has a drain running. */
    const looked = Effect.gen(function* () {
      for (const x of runners)
        x.draining =
          x.instance !== undefined && x.instance.gen === x.gen
            ? yield* x.instance.it.draining
            : false;
    });

    /** What `done` told `caller`: the first answer for its run, and what the machine recorded. */
    const told = (x: Runner, caller: M.Caller) => (a: M.Answer) =>
      Effect.sync(() => {
        const fixed = a._tag === "Done" || (a._tag === "Refused" && a.status === 410);
        if (!fixed) return;
        const k = id(caller.attempt, caller.run);
        const said = JSON.stringify(a);
        const first = x.told.get(k);
        if (first === undefined) x.told.set(k, said);
        else if (first !== said) flag("3", `${x.key} done of ${k} told ${said}, first ${first}`);
        reached.add(a._tag === "Done" ? "done told Done" : "done told past its time");
        // `Done` only if the machine took the run's result; past its time only if it did not.
        if ((a._tag === "Done") !== (x.taken.get(k) === true))
          flag("3", `${x.key} done of ${k} told ${a._tag}, the machine took ${x.taken.get(k)}`);
      });

    /** A start of another request: accepted only as a job of its own, stored with it. */
    const startedOther = (x: Runner) => (reply: R.Reply) =>
      Effect.sync(() => {
        if (reply._tag === "IdReused") reached.add("a start of another request refused");
        if (reply._tag === "Accepted" && !x.stored.has(JR.canonical(x.other)))
          flag("8", `${x.key} a start of another request accepted, as the job of another`);
      });

    /** The properties, against what is committed. */
    const check = () => {
      const at = clockNow;
      for (const x of runners) {
        const s = x.s;
        if (s.job !== undefined) reached.add(R.stateOf(s.job));
        if (s.job !== undefined && s.job.attempt > 1) reached.add("a later attempt");
        if (x.flying.length > 0) reached.add("a start in flight");
        if (x.slow.length > 0) reached.add("a start in flight to land last");
        if (s.owed.some((o) => o.tries > 1)) reached.add("a command tried again");
        // 1. The alarm.
        const dead = x.instance === undefined || x.instance.gen !== x.gen;
        // A drain's floor, while one runs; or left by one whose last write failed, or whose
        // object is gone, until the alarm it left wakes it.
        const floor = x.draining || dead || x.faulted ? R.STOP_TICK_MS : 0;
        const owedAt = Math.min(...s.owed.map((o) => o.at));
        if (s.owed.length > 0 && (s.alarm === null || s.alarm > Math.max(at, owedAt) + floor))
          flag("1", `${x.key} owes with the alarm at ${s.alarm}, due ${owedAt}`);
        if (s.job !== undefined) {
          const next = s.job.tickAt ?? R.nextAlarm(s.job, at);
          if (s.alarm === null || s.alarm > Math.max(at, next) + floor)
            flag(
              "1",
              `${x.key} ${R.stateOf(s.job)} with the alarm at ${s.alarm}, its tick ${next}`,
            );
        }
        // 4. The spec.
        for (const [k, n] of x.served)
          if (n > 1) flag("4", `${x.key} served the spec of ${k} ${n} times`);
        const p = s.job?.phase;
        const box = s.box;
        if (s.job !== undefined && p?._tag === "Running") {
          const mine = box !== undefined && box.attempt === s.job.attempt && box.run === p.run;
          if (mine && box.specServed && !p.fetched)
            flag(
              "4",
              `${x.key} served the spec of ${id(s.job.attempt, p.run)}, the run still booting`,
            );
          if (p.fetched && !(mine && box.specServed))
            flag("4", `${x.key} fetched ${id(s.job.attempt, p.run)} with no spec served`);
        }
        // 6. Leases.
        const held = ss.leases.get(x.key);
        if (held !== undefined && x.released.has(held.attempt))
          flag("6", `${x.key} holds a lease of attempt ${held.attempt}, released`);
        for (const [k, v] of x.up) {
          if (ss.leases.get(x.key)?.attempt !== v.attempt)
            flag("6", `${x.key} ${k} up without its lease`);
          const job = s.job;
          if (job === undefined || job.attempt !== v.attempt || !R.containersMay(job))
            flag(
              "6",
              `${x.key} ${k} up while the machine has ${job === undefined ? "no record" : R.stateOf(job)}`,
            );
        }
      }
      if (ss.leases.size > limits.total)
        flag("6", `${ss.leases.size} leases for ${limits.total} slots`);
      const slotsNext = SlotsObject.nextAlarm(ss.leases, ss.seen, ss.lastRound, ss.fences);
      const slotsDead = slots === undefined || slots.gen !== sgen || slotsFiring > 0;
      if (
        slotsNext !== null &&
        !slotsDead &&
        (ss.alarm === null || ss.alarm > Math.max(at + skew, slotsNext))
      )
        flag("1", `the slots' alarm at ${ss.alarm}, due ${slotsNext}`);
    };

    /** Answers one call in flight, as the platform does: any of them, or the newest. */
    const settleOne = (how: Settle, newest = false) =>
      Effect.gen(function* () {
        const i = newest ? pending.length - 1 : Math.floor(rand() * pending.length);
        const [p] = pending.splice(i, 1);
        if (p !== undefined) yield* Deferred.succeed(p.d, how);
      });

    // ---- The steps. ----
    for (let i = 0; i < STEPS && bad.length === 0; i++) {
      const x = pick(runners);
      const action = act();
      if (chance(0.04)) x.evictIn = 1 + Math.floor(rand() * 10);
      if (chance(0.03)) x.failIn = 1 + Math.floor(rand() * 10);
      if (chance(0.02)) sEvictIn = 1 + Math.floor(rand() * 8);
      x.unreachable = chance(profile === "leases" ? 0.2 : 0.1) ? !x.unreachable : x.unreachable;
      const runs =
        x.runs.length === 0 ? [{ attempt: 1, run: 1, container: "jobbox" as const }] : x.runs;
      // Most calls come from the record's own run; the rest from any run ever started.
      const live = x.s.job?.phase as { run?: number } | undefined;
      const any = pick(runs);
      const caller =
        live?.run !== undefined && x.s.job !== undefined && rand() < (calm ? 0.95 : 0.7)
          ? { attempt: x.s.job.attempt, run: live.run }
          : { attempt: any.attempt, run: any.run };
      const it = runnerNow(x);
      // In a calm seed, or one leaning to stopping or moving, half the time the container side makes the call
      // its state waits for.
      const state = x.s.job === undefined ? undefined : R.stateOf(x.s.job);
      if (
        (calm || profile === "stopping" || profile === "moving") &&
        rand() < 0.5 &&
        state !== undefined &&
        live?.run !== undefined
      ) {
        const own = { attempt: (x.s.job as R.Job).attempt, run: live.run };
        const phase = (x.s.job as R.Job).phase._tag;
        where = `step ${i}, ${x.key} the container, as ${state} waits`;
        if (state.endsWith(":booting"))
          yield* fork(
            Effect.flatMap(it, (o) =>
              phase === "Running"
                ? Effect.tap(o.spec(own), (a) =>
                    Effect.sync(() => {
                      if (a._tag === "Spec") {
                        const k = id(own.attempt, own.run);
                        x.served.set(k, (x.served.get(k) ?? 0) + 1);
                      }
                    }),
                  )
                : o.publisherFetched(own.attempt, own.run),
            ),
          );
        else if (state === "Running:working")
          yield* fork(
            Effect.flatMap(it, (o) =>
              Effect.andThen(
                o.upload(own, "result.json", 2, { cancel: Effect.void }),
                Effect.tap(o.done(own), told(x, own)),
              ),
            ),
          );
        else if (state === "Preparing:working")
          yield* fork(
            Effect.flatMap(it, (o) =>
              o.prepared(
                own.attempt,
                own.run,
                rand() < (profile === "stopping" ? 0.3 : 0.7)
                  ? { _tag: "Clean", created: "new1" }
                  : { _tag: "Conflict" },
              ),
            ),
          );
        else if (state === "Publishing:working")
          yield* fork(
            Effect.flatMap(it, (o) =>
              o.published(own.attempt, own.run, { _tag: "Created", created: "new1" }),
            ),
          );
        // Leaning to stopping, the requester mostly cancels while a conflict's destroy is in flight.
        else if (
          profile === "stopping" &&
          state === "Preparing:conflict" &&
          pending.some((p) => p.key === x.key && p.what === "destroy") &&
          rand() < 0.7
        )
          yield* fork(Effect.flatMap(it, (o) => o.cancel(x.digest)));
        else yield* settleOne("answer");
      } else if (action === "start") {
        const other = rand() < 0.25;
        where = `step ${i}, ${x.key} start${other ? " of another request" : ""}`;
        yield* fork(
          Effect.flatMap(it, (o) =>
            other ? Effect.tap(o.start(x.other), startedOther(x)) : o.start(x.request),
          ),
        );
      } else if (action === "cancel") {
        where = `step ${i}, ${x.key} cancel`;
        yield* fork(Effect.flatMap(it, (o) => o.cancel(x.digest)));
      } else if (action === "ack") {
        where = `step ${i}, ${x.key} ack`;
        yield* fork(
          Effect.flatMap(it, (o) => o.ack(Math.max(1, x.s.last - (rand() < 0.2 ? 1 : 0)))),
        );
      } else if (action === "answer") {
        // Leaning to stopping, a destroy in flight is as often as not never answered.
        const destroying = pending.findIndex((p) => p.what === "destroy");
        const neverAnswered = profile === "stopping" && destroying >= 0 && rand() < 0.5;
        const [lost] = neverAnswered ? pending.splice(destroying, 1) : [];
        if (lost !== undefined) {
          where = `step ${i}, a destroy never answered`;
          yield* Deferred.succeed(lost.d, "unanswered");
        } else {
          const newest = rand() < (profile === "leases" ? 0.6 : 0.3);
          where = `step ${i}, a call answered${newest ? ", the newest" : ""}`;
          // A calm seed's calls mostly answer; the rest often never land.
          yield* settleOne(
            pick(
              calm
                ? ([
                    "answer",
                    "answer",
                    "answer",
                    "answer",
                    "answer",
                    "lost",
                    "unanswered",
                    "fail",
                  ] as const)
                : profile === "stopping"
                  ? ([
                      "answer",
                      "answer",
                      "lost",
                      "unanswered",
                      "unanswered",
                      "unanswered",
                    ] as const)
                  : ([
                      "answer",
                      "answer",
                      "answer",
                      "lost",
                      "unanswered",
                      "unanswered",
                      "fail",
                    ] as const),
            ),
            newest,
          );
        }
      } else if (action === "alarm") {
        where = `step ${i}, ${x.key} alarm`;
        if (x.s.alarm !== null && x.s.alarm > clockNow) yield* advance(x.s.alarm - clockNow);
        yield* fireRunner(x);
      } else if (action === "slotsAlarm") {
        where = `step ${i}, the slots' alarm`;
        if (ss.alarm !== null && ss.alarm > clockNow + skew)
          yield* advance(ss.alarm - clockNow - skew);
        yield* fireSlots;
      } else if (action === "time") {
        where = `step ${i}, time`;
        const across = !calm && rand() < 0.25 ? crossing(seed * 3 + crossings++) : undefined;
        if (across !== undefined) crossed.add(across);
        yield* advance(
          across ??
            pick(
              calm
                ? [1_000, R.STOP_TICK_MS, R.TICK_MS, R.STALE_MS, R.MOVE_MS]
                : profile === "leases"
                  ? [
                      1_000,
                      1_000,
                      R.STOP_TICK_MS,
                      R.STALE_MS,
                      SlotsObject.RETRY_MS,
                      R.JOB_CEILING_MS,
                    ]
                  : profile === "stopping"
                    ? [
                        R.STOP_TICK_MS,
                        R.TICK_MS,
                        R.STALE_MS,
                        SlotsObject.RETRY_MS,
                        SlotsObject.RETRY_MS,
                        R.JOB_CEILING_MS,
                        R.JOB_CEILING_MS,
                      ]
                    : profile === "moving"
                      ? [R.STOP_TICK_MS, R.TICK_MS, R.MOVE_MS, R.CONFIRM_MS, R.CONFIRM_MS]
                      : [
                          1_000,
                          1_000,
                          R.STOP_TICK_MS,
                          R.STOP_TICK_MS,
                          R.STOP_TICK_MS,
                          R.TICK_MS,
                          R.TICK_MS,
                          R.STALE_MS,
                          R.BOOT_MS,
                          R.MOVE_MS,
                          R.CONFIRM_MS,
                          R.RUN_MS,
                          R.JOB_CEILING_MS,
                          10 * 60_000,
                        ],
            ),
        );
        if (calm) reached.add("a calm seed");
      } else if (action === "land") {
        where = `step ${i}, ${x.key} a start or update lands`;
        const f = x.flying.splice(Math.floor(rand() * Math.max(1, x.flying.length)), 1)[0];
        if (f !== undefined) comesUp(x, f.attempt, f.run, f.container);
        const u = x.pendingUpdates.shift();
        if (u !== undefined && x.branch === u.expectedOld) x.branch = u.newSha;
      } else if (action === "dies") {
        where = `step ${i}, ${x.key} a container dies`;
        x.up.delete(pick([...x.up.keys(), ""]));
      } else if (action === "spec") {
        where = `step ${i}, ${x.key} spec ${id(caller.attempt, caller.run)}`;
        const k = id(caller.attempt, caller.run);
        yield* fork(
          Effect.flatMap(it, (o) =>
            Effect.tap(o.spec(caller), (a) =>
              Effect.sync(() => {
                if (a._tag === "Spec") x.served.set(k, (x.served.get(k) ?? 0) + 1);
              }),
            ),
          ),
        );
      } else if (action === "upload") {
        where = `step ${i}, ${x.key} upload`;
        yield* fork(
          Effect.flatMap(it, (o) => o.upload(caller, "result.json", 2, { cancel: Effect.void })),
        );
      } else if (action === "done") {
        where = `step ${i}, ${x.key} done`;
        yield* fork(Effect.flatMap(it, (o) => Effect.tap(o.done(caller), told(x, caller))));
      } else if (action === "publisherFetched") {
        where = `step ${i}, ${x.key} the Publisher fetched`;
        yield* fork(Effect.flatMap(it, (o) => o.publisherFetched(caller.attempt, caller.run)));
      } else if (action === "prepared") {
        where = `step ${i}, ${x.key} prepared`;
        const report: R.PrepareReport =
          rand() < (profile === "stopping" ? 0.2 : 0.6)
            ? { _tag: "Clean", created: "new1" }
            : { _tag: "Conflict" };
        yield* fork(Effect.flatMap(it, (o) => o.prepared(caller.attempt, caller.run, report)));
      } else if (action === "published") {
        where = `step ${i}, ${x.key} published`;
        const report: R.PublishReport =
          rand() < 0.85 ? { _tag: "Created", created: "new1" } : { _tag: "Rejected", reason: "no" };
        yield* fork(Effect.flatMap(it, (o) => o.published(caller.attempt, caller.run, report)));
      } else if (action === "round") {
        where = `step ${i}, a slots round`;
        yield* fork(Effect.flatMap(slotsNow, (s) => skewed(s.reconcile)));
      } else if (action === "acquireAgain") {
        // A copy of an acquire sent before, delivered again late, as a retried request is.
        where = `step ${i}, ${x.key} an acquire lands again`;
        // Most often the latest of an attempt just released: the copy that lands looking fresh.
        const after = x.acquires.filter((q) => x.released.has(q.attempt));
        const a =
          after.length > 0 && rand() < 0.7
            ? after.at(-1)
            : x.acquires.length === 0
              ? undefined
              : pick(x.acquires);
        if (a !== undefined)
          yield* fork(
            skewed(
              Effect.flatMap(slotsNow, (sl) => sl.acquire({ key: x.key, installationId: 7, ...a })),
            ),
          );
        reached.add("an acquire delivered again");
      } else if (action === "evict") {
        where = `step ${i}, ${x.key} evicted`;
        reached.add("evicted between steps");
        x.gen++;
      } else {
        where = `step ${i}, the slots evicted`;
        sgen++;
      }
      yield* settleDown;
      for (const c of copies.splice(0)) {
        reached.add("an acquire delivered again after its release");
        yield* fork(
          skewed(
            Effect.flatMap(slotsNow, (sl) =>
              sl.acquire({
                key: c.key,
                installationId: 7,
                attempt: c.attempt,
                acceptedAt: c.acceptedAt,
              }),
            ),
          ),
        );
        yield* settleDown;
      }
      yield* looked;
      for (const y of runners) {
        y.evictIn = 0;
        y.failIn = 0;
      }
      sEvictIn = 0;
      check();
    }

    // ---- The end: every call answers but what is broken for good; nothing is evicted. ----
    good = true;
    for (const x of runners) {
      x.evictIn = 0;
      x.failIn = 0;
      x.unreachable = false;
    }
    sEvictIn = 0;
    for (let i = 0; i < 3_000 && bad.length === 0; i++) {
      where = `end ${i}`;
      if (pending.length > 0) {
        while (pending.length > 0) yield* settleOne("answer");
        yield* settleDown;
        yield* looked;
        check();
        continue;
      }
      // The next time anything but what is broken for good is due: a record's tick, a command's
      // retry, the slots' rows; the wakeups for what is broken in between are let go, as a slow
      // runtime lets them go.
      const next = Math.min(
        ...runners.map((x) =>
          Math.min(
            x.s.job?.tickAt ?? Infinity,
            ...x.s.owed.filter((o) => o.command._tag !== broken).map((o) => o.at),
            x.s.owed.length > 0 && x.s.alarm !== null && x.s.alarm <= clockNow
              ? clockNow
              : Infinity,
          ),
        ),
        ss.alarm === null ? Infinity : ss.alarm - skew,
      );
      if (next === Infinity) break;
      if (next > clockNow) yield* advance(next - clockNow);
      // Its alarm is due by then, or is the drain's floor past it: a slow runtime fires it there.
      for (const x of runners)
        if (x.s.alarm !== null && x.s.alarm > clockNow && x.s.alarm <= clockNow + R.STOP_TICK_MS)
          yield* advance(x.s.alarm - clockNow);
      for (const x of runners) yield* fireRunner(x);
      yield* fireSlots;
      yield* settleDown;
      yield* looked;
      check();
    }
    // A start in flight lands at any time: last of all, once everything else is over. One the
    // machine believed destroyed, though it never was, comes up with no job and no lease.
    for (const x of runners)
      for (const f of [...x.flying.splice(0), ...x.slow.splice(0)])
        comesUp(x, f.attempt, f.run, f.container);
    if (bad.length === 0)
      for (const x of runners) {
        const left = x.s.owed.filter((o) => o.command._tag !== broken);
        if (left.length > 0)
          flag(
            "2",
            `${x.key} still owes ${left.map((o) => o.command._tag).join(",")} behind ${broken}`,
          );
        if (x.s.job !== undefined) flag("2", `${x.key} never ended: ${R.stateOf(x.s.job)}`);
        if (x.up.size > 0) flag("6", `${x.key} left ${[...x.up.keys()].join(",")} up`);
        if (broken !== "ReleaseLease" && ss.leases.has(x.key)) flag("6", `${x.key} left its lease`);
      }
    // Nothing is left waiting on a call: the fibers end.
    while (pending.length > 0) yield* settleOne("answer");
    yield* settleDown;
    return bad;
  });

/** The states and happenings the properties are about: every seed together must reach each. */
export const REACH = [
  "Accepting",
  "Leased",
  "Preparing:booting",
  "Preparing:working",
  "Preparing:ending",
  "Preparing:conflict",
  "Running:booting",
  "Running:working",
  "Running:ending",
  "Publishing:booting",
  "Publishing:working",
  "Publishing:ending",
  "Moving:updating",
  "Moving:waiting",
  "Moving:reading",
  "Moving:confirming",
  "Stopping",
  "Notifying",
  "Delivered",
  "Undeliverable",
  "a later attempt",
  "a start in flight",
  "a command tried again",
  '"stopped" said',
  "slots answered AtCapacity",
  "the slots' clock apart",
  "an alarm fired with a command in flight",
  "evicted at a storage operation",
  "evicted between steps",
  "the slots evicted at a storage operation",
  "a storage operation failed, the object alive",
  "Revoke broken for good",
  "Deliver broken for good",
  "ReleaseLease broken for good",
  "done told Done",
  "done told past its time",
  "a start of another request refused",
  "a seed leaning to stopping",
  "a seed leaning to leases",
  "a seed leaning to moving",
  "a seed leaning to spec",
  "an acquire delivered again",
];
