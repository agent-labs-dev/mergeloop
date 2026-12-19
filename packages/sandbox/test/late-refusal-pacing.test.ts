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

/**
 * The platform's container binding, every start of which comes up; each start's time, by the clock
 * the test moves; each monitor's refusal reported when the test says (`refuse`), or, with
 * `inTimer`, as its start sets its timer.
 */
const platform = () => {
  const s = {
    running: false,
    info: null as unknown,
    at: [] as Array<number>,
    now: 0,
    monitors: [] as Array<(e: unknown) => void>,
    inTimer: false,
  };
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
      return s.info;
    },
    async destroy() {
      s.running = false;
      s.info = null;
    },
    signal() {},
    async setInactivityTimeout() {
      // The refusal heard while the start that brought it up is still setting its timer.
      if (s.inTimer) {
        refuse();
        await new Promise((r) => setTimeout(r, 0));
      }
    },
    async interceptOutboundHttp() {},
    async interceptOutboundHttps() {},
    monitor: () => new Promise<void>((_resolve, reject) => s.monitors.push(reject)),
  };
  return { s, binding, refuse };
};

/** The runner over the platform's own client, the handles and the container port. */
const wired = (p: ReturnType<typeof platform>) =>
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
        get: Effect.sync(() => row),
        update: (f) =>
          Effect.sync(() => {
            const [next, answer] = f(row);
            row = next;
            return answer;
          }),
      },
      refused: (run) =>
        Effect.suspend(() => runner?.startRefused(run.attempt, run.run) ?? Effect.void),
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
