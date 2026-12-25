// A start the platform refuses only later, through its monitor, is issued again paced as a start
// left unanswered is retried: never at once, its sends counted with the run in the object's
// storage, so an eviction changes nothing. A refusal heard while a send of the run is in flight is
// that send's, kept with the run until the send answers: started, one paced start is owed;
// unknown, the retry it owes stands; not started, the run ends; and a refusal that finds the run's
// start still to be sent owes no second one. Shown through the platform's own client, the
// handles, the container port and the runner, and through the runner over a port the test answers
// for, on a clock the test moves; each refusal is reported when the test says.
import type { Fetcher } from "@alchemy.run/cloudflare";
import { fromContainer } from "@alchemy.run/cloudflare/Containers/ContainerClient";
import { describe, expect, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import * as CH from "../src/containerHandles.ts";
import * as CP from "../src/containerPorts.ts";
import * as JR from "../src/JobRunner.ts";
import { retryAfter } from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";
import { harness, requestOf } from "../src/testing.ts";

const NO_INSTANCE = "There is no container instance that can be provided to this Durable Object";

/** Lets work already queued on the platform's own turn run: nothing waits on time passing. */
const queued = Effect.promise(() => new Promise((r) => setTimeout(r, 0)));

type Runner = Effect.Success<ReturnType<typeof JR.make>>;

/** What a test does inside the platform's calls, each counted from 1. */
interface Hooks {
  readonly timer?: (call: number) => Promise<void>;
  readonly inspect?: (call: number, info: unknown) => Promise<unknown>;
}

/**
 * The platform's container binding, every start of which comes up; each start's time, by the clock
 * the test moves; each monitor's refusal reported when the test says (`refuse`), or, with
 * `inTimer`, as its start sets its timer; and the test's own `hooks` in its calls.
 */
const platform = (hooks: Hooks = {}) => {
  const s = {
    running: false,
    info: null as unknown,
    at: [] as Array<number>,
    now: 0,
    monitors: [] as Array<(e: unknown) => void>,
    inTimer: false,
    timers: 0,
    inspects: 0,
    /** The refusals the runner was told of. */
    heard: 0,
    /** Called once the runner was told of a refusal. */
    told: undefined as (() => void) | undefined,
  };
  /** Resolves once the runner was told of the next refusal. */
  const nextTold = () =>
    new Promise<void>((r) => {
      s.told = r;
    });
  /** Each monitor watching refuses: the container gone, the refusal reported. */
  const refuse = () => {
    s.running = false;
    s.info = null;
    for (const reject of s.monitors.splice(0)) reject(new Error(NO_INSTANCE));
  };
  const binding = {
    get running() {
      return s.running;
    },
    get images() {
      return { JobBox: "img-jobbox", Publisher: "img-publisher" };
    },
    start(options: { image?: string; labels?: Record<string, string> }) {
      s.at.push(s.now);
      s.running = true;
      s.info = { image: options.image ?? "img", labels: options.labels ?? {} };
    },
    async inspect() {
      s.inspects++;
      return hooks.inspect === undefined ? s.info : hooks.inspect(s.inspects, s.info);
    },
    async destroy() {
      s.running = false;
      s.info = null;
    },
    signal() {},
    async setInactivityTimeout() {
      s.timers++;
      // The refusal heard while the start that brought it up is still setting its timer: the
      // timer is set once the runner was told of it.
      if (s.inTimer) {
        const told = nextTold();
        refuse();
        await told;
      }
      await hooks.timer?.(s.timers);
    },
    async interceptOutboundHttp() {},
    async interceptOutboundHttps() {},
    monitor: () => new Promise<void>((_resolve, reject) => s.monitors.push(reject)),
  };
  /** The platform refuses what runs, and the runner is told of it. */
  const refuseHeard = () => {
    const told = nextTold();
    refuse();
    return told;
  };
  return { s, binding, refuse, refuseHeard };
};

/** The runner over the platform's own client, the handles and the container port. */
const wired = (
  p: ReturnType<typeof platform>,
  /** Called as the port reads its row, before it is read. */
  rowRead?: () => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const h = harness();
    let row: CP.Row = {};
    let runner: Runner | undefined;
    const handles = yield* Effect.provideService(
      CH.make({
        clients: {
          jobbox: fromContainer(() => p.binding as never, "JobBox"),
          publisher: fromContainer(() => p.binding as never, "Publisher"),
        },
        gate: () => Effect.succeed({} as Fetcher),
      }),
      RuntimeContext,
      {} as never,
    );
    const port = CP.make({
      handles,
      job: Effect.sync(() => h.s.job),
      row: {
        get: Effect.suspend(() => rowRead?.() ?? Effect.void).pipe(Effect.map(() => row)),
        update: (f) =>
          Effect.sync(() => {
            const [next, answer] = f(row);
            row = next;
            return answer;
          }),
      },
      refused: (run) =>
        Effect.suspend(() => runner?.startRefused(run.attempt, run.run) ?? Effect.void).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              p.s.heard++;
              p.s.told?.();
              p.s.told = undefined;
            }),
          ),
        ),
    });
    runner = yield* JR.make(h.storage, h.alarm, { ...h.ports, containers: port });
    return { h, runner };
  });

/** An unanswered start's retries inside the boot deadline: at once, then on `retryAfter`. */
const paced = () => {
  const at = [0];
  for (let k = 0; ; k++) {
    const next = (at.at(-1) ?? 0) + retryAfter(k);
    if (next >= R.BOOT_MS) return at;
    at.push(next);
  }
};

/** The alarm, each time it is due, until the boot deadline is well past; `each` after each. */
const alarms = (
  h: ReturnType<typeof harness>,
  runner: Runner,
  s: { now: number },
  each: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200; i++) {
      const now = yield* Clock.currentTimeMillis;
      const at = h.s.alarm;
      if (at === null || at > R.BOOT_MS + 60_000) return;
      if (at > now) yield* TestClock.adjust(at - now);
      s.now = yield* Clock.currentTimeMillis;
      yield* runner.alarm;
      yield* runner.settled;
      yield* each;
    }
  });

describe("a start the platform refuses only later", () => {
  it.effect(
    "is issued again paced as an unanswered start is retried, never at once, until its boot deadline",
    () =>
      Effect.gen(function* () {
        const p = platform();
        const { h, runner } = yield* wired(p);
        // Each start refused once it has answered, as the test says; then until it is heard: the
        // run's start owed again, or the run no longer booting. The clock does not move meanwhile.
        const refused = Effect.gen(function* () {
          p.refuse();
          for (let i = 0; i < 1_000; i++) {
            yield* queued;
            yield* runner.settled;
            const now = yield* Clock.currentTimeMillis;
            // Heard once its transaction is whole: the start owed again, and the alarm set for it.
            const owed = h.s.owed.find((o) => o.command._tag === "StartContainer" && o.at > now);
            const armed = owed !== undefined && h.s.alarm !== null && h.s.alarm <= owed.at;
            if (armed || h.s.job?.phase._tag !== "Running") return;
          }
          throw new Error("the refusal was never heard");
        });
        yield* runner.start(requestOf("review"));
        yield* runner.settled;
        yield* refused;
        yield* alarms(h, runner, p.s, refused);
        expect(p.s.at).toEqual(paced());
        expect((yield* runner.status)?.state).not.toBe("Running:booting");
      }),
  );

  it.effect(
    "refused while the start that brought it up still sets its timer: the next start comes at its paced time",
    () =>
      Effect.gen(function* () {
        const p = platform();
        p.s.inTimer = true;
        const { h, runner } = yield* wired(p);
        yield* runner.start(requestOf("review"));
        yield* runner.settled;
        // Only the first start's refusal: the run then has one start to come, at its paced time.
        p.s.inTimer = false;
        yield* alarms(h, runner, p.s, Effect.void);
        expect(p.s.at.slice(0, 2)).toEqual([0, retryAfter(0)]);
      }),
  );
});

/**
 * The runner over a port whose start answers each send as `answers` says, and, with `refuseIn`,
 * reports the platform's later refusal while that send is in flight.
 */
const scripted = (
  answers: ReadonlyArray<"started" | "unknown" | "not started">,
  refuseIn: ReadonlySet<number>,
) =>
  Effect.gen(function* () {
    const h = harness();
    const s = { sends: [] as Array<number>, now: 0 };
    let runner: Runner | undefined;
    const ports = {
      ...h.ports,
      containers: {
        ...h.ports.containers,
        start: () =>
          Effect.gen(function* () {
            const n = s.sends.length;
            s.sends.push(s.now);
            if (refuseIn.has(n)) yield* runner?.startRefused(1, 1) ?? Effect.void;
            const answer = answers[n] ?? "started";
            return answer === "started"
              ? JR.Did()
              : answer === "unknown"
                ? JR.Unknown
                : JR.DidNot();
          }),
      },
    };
    runner = yield* JR.make(h.storage, h.alarm, ports);
    const again = () => JR.make(h.storage, h.alarm, ports);
    return { h, s, runner, again };
  });

const startsOwed = (h: ReturnType<typeof harness>) =>
  h.s.owed.filter((o) => o.command._tag === "StartContainer");

describe("a refusal heard while a send of the run is in flight", () => {
  it.effect("is that send's: answered started, one start is owed, paced from the refusal", () =>
    Effect.gen(function* () {
      const w = yield* scripted(["started"], new Set([0]));
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      expect(startsOwed(w.h).map((o) => [o.at, o.tries])).toEqual([[retryAfter(0), 1]]);
      yield* alarms(w.h, w.runner, w.s, Effect.void);
      expect(w.s.sends.slice(0, 2)).toEqual([0, retryAfter(0)]);
    }),
  );

  it.effect("answered a while after the refusal: paced from the refusal, not the answer", () =>
    Effect.gen(function* () {
      const h = harness();
      let runner: Runner | undefined;
      runner = yield* JR.make(h.storage, h.alarm, {
        ...h.ports,
        containers: {
          ...h.ports.containers,
          start: () =>
            Effect.gen(function* () {
              yield* runner?.startRefused(1, 1) ?? Effect.void;
              // The send answers three seconds after its refusal was heard.
              yield* TestClock.adjust(3_000);
              return JR.Did();
            }),
        },
      });
      yield* runner.start(requestOf("review"));
      yield* runner.settled;
      expect(startsOwed(h).map((o) => o.at)).toEqual([retryAfter(0)]);
    }),
  );

  it.effect("answered unknown: the retry it owes stands, and no second start", () =>
    Effect.gen(function* () {
      const w = yield* scripted(["unknown", "started"], new Set([0]));
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      expect(startsOwed(w.h)).toHaveLength(1);
      yield* alarms(w.h, w.runner, w.s, Effect.void);
      // The retry, and then nothing more: the second send came up, and no refusal is left.
      expect(w.s.sends).toEqual([0, retryAfter(0)]);
    }),
  );

  it.effect("answered not started: the run ends, and nothing is owed", () =>
    Effect.gen(function* () {
      const w = yield* scripted(["not started"], new Set([0]));
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      expect(startsOwed(w.h)).toEqual([]);
      expect((yield* w.runner.status)?.state).not.toBe("Running:booting");
    }),
  );

  it.effect("its spec fetched before the send answers: nothing is owed", () =>
    Effect.gen(function* () {
      const h = harness();
      let runner: Runner | undefined;
      runner = yield* JR.make(h.storage, h.alarm, {
        ...h.ports,
        containers: {
          ...h.ports.containers,
          start: () =>
            Effect.gen(function* () {
              yield* runner?.startRefused(1, 1) ?? Effect.void;
              yield* runner?.spec({ attempt: 1, run: 1 }) ?? Effect.void;
              return JR.Did();
            }),
        },
      });
      yield* runner.start(requestOf("review"));
      yield* runner.settled;
      expect(startsOwed(h)).toEqual([]);
    }),
  );

  it.effect("evicted before the send answers: one start to come, at its paced time", () =>
    Effect.gen(function* () {
      // The send never answers (unknown), the refusal heard during it; then the object is evicted.
      const w = yield* scripted(["unknown", "started"], new Set([0]));
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      const again = yield* w.again();
      yield* again.settled;
      expect(w.s.sends).toEqual([0]);
      yield* alarms(w.h, again, w.s, Effect.void);
      expect(w.s.sends).toEqual([0, retryAfter(0)]);
    }),
  );
});

describe("pacing, whichever way each send fails", () => {
  it.effect(
    "refused late, unknown, refused late, unknown: each start on an unanswered start's retry times",
    () =>
      Effect.gen(function* () {
        const w = yield* scripted(["started", "unknown", "started", "unknown"], new Set());
        let n = 0;
        // After a send that started, the platform's later refusal.
        const refusedLate = Effect.gen(function* () {
          const sent = w.s.sends.length;
          if (sent > n) {
            n = sent;
            if ([1, 3].includes(sent)) {
              yield* w.runner.startRefused(1, 1);
              yield* w.runner.settled;
            }
          }
        });
        yield* w.runner.start(requestOf("review"));
        yield* w.runner.settled;
        yield* refusedLate;
        yield* alarms(w.h, w.runner, w.s, refusedLate);
        expect(w.s.sends.slice(0, 5)).toEqual(paced().slice(0, 5));
      }),
  );

  it.effect("for a record that counts no sends, still paced: never at once", () =>
    Effect.gen(function* () {
      const w = yield* scripted(["started"], new Set());
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      // A record written before its sends were counted.
      const job = w.h.s.job as R.Job;
      const { sent: _, ...phase } = job.phase as R.Job["phase"] & { sent?: number };
      w.h.s.job = { ...job, phase } as R.Job;
      yield* w.runner.startRefused(1, 1);
      yield* w.runner.settled;
      expect(startsOwed(w.h).map((o) => [o.at, o.tries])).toEqual([[retryAfter(0), 1]]);
    }),
  );

  it.effect("finding the run's start still to be sent, owes no second one", () =>
    Effect.gen(function* () {
      const w = yield* scripted(["unknown"], new Set());
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      expect(startsOwed(w.h)).toHaveLength(1);
      yield* TestClock.adjust(1_000);
      yield* w.runner.startRefused(1, 1);
      yield* w.runner.settled;
      expect(startsOwed(w.h)).toHaveLength(1);
      expect(startsOwed(w.h)[0]?.at).toBe(retryAfter(0));
    }),
  );

  it.effect("owes the run's start though another attempt's or another run's is owed", () =>
    Effect.gen(function* () {
      for (const other of [
        { attempt: 2, run: 1 },
        { attempt: 1, run: 2 },
      ]) {
        const w = yield* scripted(["started"], new Set());
        yield* w.runner.start(requestOf("review"));
        yield* w.runner.settled;
        const start = w.h.s.job?.phase;
        // Another's start, still to be sent.
        w.h.s.owed.push({
          id: 999,
          command: {
            _tag: "StartContainer",
            container: "jobbox",
            inactivityTimeoutMs: 1,
            sent: 1,
            ...other,
          },
          at: 1e12,
          tries: 1,
        });
        expect(start?._tag).toBe("Running");
        yield* w.runner.startRefused(1, 1);
        yield* w.runner.settled;
        expect(
          startsOwed(w.h).filter(
            (o) =>
              o.command._tag === "StartContainer" && o.command.attempt === 1 && o.command.run === 1,
          ),
          JSON.stringify(other),
        ).toHaveLength(1);
      }
    }),
  );

  it.effect("evicted between a refusal and its paced start: started once, at its time", () =>
    Effect.gen(function* () {
      const w = yield* scripted(["started", "started"], new Set());
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      yield* w.runner.startRefused(1, 1);
      yield* w.runner.settled;
      const again = yield* w.again();
      yield* again.settled;
      expect(w.s.sends).toHaveLength(1);
      yield* TestClock.adjust(retryAfter(0) - 1);
      yield* again.alarm;
      yield* again.settled;
      expect(w.s.sends).toHaveLength(1);
      yield* TestClock.adjust(1);
      yield* again.alarm;
      yield* again.settled;
      expect(w.s.sends).toHaveLength(2);
    }),
  );
});

/** The send the record counts as its latest. */
const sentOf = (h: ReturnType<typeof harness>) =>
  (h.s.job?.phase as { sent?: number } | undefined)?.sent;

/** The next alarm, run with the clock moved to it. */
const nextAlarm = (h: ReturnType<typeof harness>, runner: Runner, s: { now: number }) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const at = h.s.alarm;
    if (at !== null && at > now) yield* TestClock.adjust(at - now);
    s.now = yield* Clock.currentTimeMillis;
    yield* runner.alarm;
    yield* runner.settled;
  });

/** Send 1's timer is not set: it answers unknown with its container up. */
const timerFailsOnce = async (call: number) => {
  if (call === 1) throw new Error("the timer was not set");
};

/**
 * After the refusal heard at `refusedAt`: one start owed, paced from it as the record's second
 * send's retry, and the platform asked to start a container at that time.
 */
const pacedFrom = (
  w: { h: ReturnType<typeof harness>; runner: Runner },
  p: ReturnType<typeof platform>,
  refusedAt: number,
) =>
  Effect.gen(function* () {
    expect(p.s.heard).toBe(1);
    expect(startsOwed(w.h).map((o) => o.at)).toEqual([refusedAt + retryAfter(1)]);
    yield* alarms(w.h, w.runner, p.s, Effect.void);
    expect(p.s.at).toEqual([0, refusedAt + retryAfter(1)]);
  });

describe("a container started by a send that answered unknown, taken up by the next send's refresh, refused late", () => {
  it.effect("after that send returned: a paced start follows the refusal", () =>
    Effect.gen(function* () {
      const p = platform({ timer: timerFailsOnce });
      const w = yield* wired(p);
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      yield* nextAlarm(w.h, w.runner, p.s);
      // The second send found the container up: no start, its timer set again.
      expect([p.s.at, sentOf(w.h), p.s.timers]).toEqual([[0], 2, 2]);
      expect(startsOwed(w.h)).toEqual([]);
      yield* TestClock.adjust(1_000);
      const refusedAt = yield* Clock.currentTimeMillis;
      yield* Effect.promise(p.refuseHeard);
      yield* w.runner.settled;
      yield* pacedFrom(w, p, refusedAt);
    }),
  );

  it.effect("during its refresh: a paced start follows the refusal", () =>
    Effect.gen(function* () {
      let refused = false;
      const p = platform({
        timer: async (call) => {
          if (call === 1) throw new Error("the timer was not set");
          if (call === 2) {
            await p.refuseHeard();
            refused = true;
          }
        },
      });
      const w = yield* wired(p);
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      const sendAt = w.h.s.alarm as number;
      yield* nextAlarm(w.h, w.runner, p.s);
      expect([refused, p.s.at, sentOf(w.h)]).toEqual([true, [0], 2]);
      yield* pacedFrom(w, p, sendAt);
    }),
  );

  it.effect(
    "between the port's read of the container and its read of the row: a paced start follows",
    () =>
      Effect.gen(function* () {
        const p = platform({ timer: timerFailsOnce });
        let armed = true;
        let h: ReturnType<typeof harness> | undefined;
        const w = yield* wired(p, () =>
          armed && h !== undefined && sentOf(h) === 2 && p.s.inspects > 1
            ? Effect.promise(() => {
                armed = false;
                return p.refuseHeard();
              })
            : Effect.void,
        );
        h = w.h;
        yield* w.runner.start(requestOf("review"));
        yield* w.runner.settled;
        const sendAt = w.h.s.alarm as number;
        yield* nextAlarm(w.h, w.runner, p.s);
        expect([armed, p.s.at, sentOf(w.h)]).toEqual([false, [0], 2]);
        yield* pacedFrom(w, p, sendAt);
      }),
  );

  it.effect("after send 1's read-back failed: a paced start follows the refusal", () =>
    Effect.gen(function* () {
      let failed = false;
      const p = platform({
        inspect: async (_call, info) => {
          if (!failed && info !== null) {
            failed = true;
            throw new Error("the container could not be read");
          }
          return info;
        },
      });
      const w = yield* wired(p);
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      yield* nextAlarm(w.h, w.runner, p.s);
      expect([failed, p.s.at, sentOf(w.h)]).toEqual([true, [0], 2]);
      yield* TestClock.adjust(1_000);
      const refusedAt = yield* Clock.currentTimeMillis;
      yield* Effect.promise(p.refuseHeard);
      yield* w.runner.settled;
      yield* pacedFrom(w, p, refusedAt);
    }),
  );

  it.effect("after send 1 ran past the port's bound: a paced start follows the refusal", () =>
    Effect.gen(function* () {
      let release: () => void = () => {};
      const inTimer = Promise.withResolvers<void>();
      const p = platform({
        timer: (call) =>
          call === 1
            ? new Promise<void>((r) => {
                release = r;
                inTimer.resolve();
              })
            : Promise.resolve(),
      });
      const w = yield* wired(p);
      const started = yield* Effect.forkChild(w.runner.start(requestOf("review")));
      yield* Effect.promise(() => inTimer.promise);
      // Past the port's bound, send 1 answers unknown, its container up and its timer unset.
      yield* TestClock.adjust(JR.PORT_MS);
      yield* Fiber.join(started);
      yield* w.runner.settled;
      release();
      while (sentOf(w.h) !== 2) yield* nextAlarm(w.h, w.runner, p.s);
      expect(p.s.at).toEqual([0]);
      yield* TestClock.adjust(1_000);
      const refusedAt = yield* Clock.currentTimeMillis;
      yield* Effect.promise(p.refuseHeard);
      yield* w.runner.settled;
      yield* pacedFrom(w, p, refusedAt);
    }),
  );
});

describe("an earlier try's refusal heard during a later try's send", () => {
  // Accepted: it owes one extra paced start, which finds the later try's container up and starts
  // nothing. Telling refusals apart by their send lost the refusals of a container a later send's
  // refresh took up, which strands the run until its boot deadline.
  it.effect("owes one extra paced start, which finds the container up and starts nothing", () =>
    Effect.gen(function* () {
      let h: ReturnType<typeof harness> | undefined;
      let armed = true;
      const p = platform({
        timer: timerFailsOnce,
        // As send 2 reads the container, the platform refuses try 1's: send 2 starts try 2.
        inspect: async (_call, info) => {
          if (armed && info !== null && h !== undefined && sentOf(h) === 2) {
            armed = false;
            await p.refuseHeard();
            return null;
          }
          return info;
        },
      });
      const w = yield* wired(p);
      h = w.h;
      yield* w.runner.start(requestOf("review"));
      yield* w.runner.settled;
      const sendAt = w.h.s.alarm as number;
      yield* nextAlarm(w.h, w.runner, p.s);
      expect([armed, p.s.at]).toEqual([false, [0, sendAt]]);
      // The refusal heard during send 2 is taken for it: one start owed, paced from it.
      expect(startsOwed(w.h).map((o) => o.at)).toEqual([sendAt + retryAfter(1)]);
      yield* nextAlarm(w.h, w.runner, p.s);
      // That start was sent, and found try 2's container up: the platform started nothing more.
      expect([sentOf(w.h), p.s.now]).toEqual([3, sendAt + retryAfter(1)]);
      expect(startsOwed(w.h)).toEqual([]);
      yield* alarms(w.h, w.runner, p.s, Effect.void);
      expect(p.s.at).toEqual([0, sendAt]);
    }),
  );
});
