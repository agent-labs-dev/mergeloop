// A start the platform refuses only later, through its monitor, is issued again paced as a start
// left unanswered is retried: never at once, its sends counted with the run in the object's
// storage, so an eviction between a refusal and the paced start changes nothing; and a refusal
// that finds the run's start already owed owes no second one. Shown through the platform's own
// client, the handles, the container port and the runner, on a clock the test moves.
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

/** A turn of the platform's own timers: a monitor's refusal is heard, and the runner told. */
const turn = Effect.promise(() => new Promise((r) => setTimeout(r, 2)));

/**
 * The platform's container binding, every start of which comes up and is then refused through
 * its monitor; each start's time, by the clock the test moves.
 */
const refusingLate = () => {
  const s = { running: false, info: null as unknown, at: [] as Array<number>, now: 0 };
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
    async setInactivityTimeout() {},
    async interceptOutboundHttp() {},
    async interceptOutboundHttps() {},
    monitor() {
      return new Promise<void>((_resolve, reject) =>
        setTimeout(() => {
          s.running = false;
          s.info = null;
          reject(new Error(NO_INSTANCE));
        }, 1),
      );
    },
  };
  return { s, binding };
};

describe("a start the platform refuses only later", () => {
  it.effect(
    "is issued again paced as an unanswered start is retried, never at once, until its boot deadline",
    () =>
      Effect.gen(function* () {
        const p = refusingLate();
        const h = harness();
        let row: CP.Row = {};
        let runner: Effect.Success<ReturnType<typeof JR.make>> | undefined;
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
        /**
         * Until the start just sent is refused and its refusal heard: a start owed again later, or
         * the run no longer booting. The platform's monitor answers on its own timers.
         */
        const heard = Effect.gen(function* () {
          for (let i = 0; i < 2_000; i++) {
            yield* turn;
            yield* runner?.settled ?? Effect.void;
            const now = yield* Clock.currentTimeMillis;
            const owedLater = h.s.owed.some(
              (o) => o.command._tag === "StartContainer" && o.at > now,
            );
            if (owedLater || h.s.job?.phase._tag !== "Running") return;
          }
          throw new Error("the refusal was never heard");
        });
        yield* runner.start(requestOf("review"));
        yield* heard;
        // The alarm, each time it is due, until the boot deadline is well past.
        for (let i = 0; i < 200; i++) {
          const now = yield* Clock.currentTimeMillis;
          const at = h.s.alarm;
          if (at === null || at > R.BOOT_MS + 60_000) break;
          if (at > now) yield* TestClock.adjust(at - now);
          p.s.now = yield* Clock.currentTimeMillis;
          const before = p.s.at.length;
          yield* runner.alarm;
          yield* runner.settled;
          if (p.s.at.length > before) yield* heard;
        }
        // An unanswered start's retries: at once, then after 5, 10, 20, 40 and 80 seconds.
        const paced = [0];
        for (let k = 0; ; k++) {
          const next = (paced.at(-1) ?? 0) + retryAfter(k);
          if (next >= R.BOOT_MS) break;
          paced.push(next);
        }
        expect(p.s.at).toEqual(paced);
        expect((yield* runner.status)?.state).not.toBe("Running:booting");
      }),
  );

  it.effect("finding the run's start already owed, owes no second one", () =>
    Effect.gen(function* () {
      const h = harness();
      const runner = yield* JR.make(h.storage, h.alarm, {
        ...h.ports,
        // The first start is not answered: it stays owed, to be tried again at its retry.
        containers: { ...h.ports.containers, start: () => Effect.succeed(JR.Unknown) },
      });
      yield* runner.start(requestOf("review"));
      yield* runner.settled;
      const starts = () => h.s.owed.filter((o) => o.command._tag === "StartContainer");
      expect(starts()).toHaveLength(1);
      // A second later, that start's late refusal: the start owed is the run's start.
      yield* TestClock.adjust(1_000);
      yield* runner.startRefused(1, 1);
      yield* runner.settled;
      expect(starts()).toHaveLength(1);
      expect(starts()[0]?.at).toBe(retryAfter(0));
    }),
  );

  it.effect("evicted between a refusal and its paced start: started once, at its time", () =>
    Effect.gen(function* () {
      const h = harness();
      let starts = 0;
      const ports = {
        ...h.ports,
        containers: {
          ...h.ports.containers,
          start: () =>
            Effect.sync(() => {
              starts += 1;
              return JR.Did();
            }),
        },
      };
      const first = yield* JR.make(h.storage, h.alarm, ports);
      yield* first.start(requestOf("review"));
      yield* first.settled;
      expect(starts).toBe(1);
      yield* first.startRefused(1, 1);
      yield* first.settled;
      expect(starts).toBe(1);
      // Evicted: the object made again over the same storage, nothing of the first kept.
      const again = yield* JR.make(h.storage, h.alarm, ports);
      yield* again.settled;
      expect(starts).toBe(1);
      yield* TestClock.adjust(retryAfter(0) - 1);
      yield* again.alarm;
      yield* again.settled;
      expect(starts).toBe(1);
      yield* TestClock.adjust(1);
      yield* again.alarm;
      yield* again.settled;
      expect(starts).toBe(2);
      yield* again.alarm;
      yield* again.settled;
      expect(starts).toBe(2);
    }),
  );
});
