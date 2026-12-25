// The scheduled runs: each on a schedule of its own, within a limit under its interval and its
// lease, and one run each time, logged however it ends.

import * as Cloudflare from "@alchemy.run/cloudflare";
import { HOLD_MS, RELEASE_MS } from "@mergeloop/discovery";
import { SYNC_HOLD_MS, SYNC_MS } from "@mergeloop/handlers";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { describe, expect, it } from "vitest";
import {
  AFTER_DELIVERY,
  CRONS,
  DRAIN,
  HOLD_AFTER_DELIVERY_MS,
  once,
  PRUNE,
  registerCrons,
  SCAN,
  SEATS,
  START,
  SWEEP,
  SWEEP_HOLD_MS,
} from "../src/Runs.ts";

/** Runs `effect`, and what it logged, as `[level, message]`. */
const logsOf = async (effect: Effect.Effect<unknown>) => {
  const logs: Array<[string, string]> = [];
  const capture = Logger.make((o) => {
    logs.push([o.logLevel, Array.isArray(o.message) ? o.message.join(" ") : String(o.message)]);
  });
  await Effect.runPromise(effect.pipe(Effect.provide(Logger.layer([capture]))));
  return logs;
};

const MINUTE = 60_000;

describe("the crons", () => {
  it("are each on a schedule of their own: the cron source tells them apart by it", () => {
    const crons = [DRAIN.cron, SCAN.cron, SWEEP.cron, SEATS.cron, PRUNE.cron, START.cron];
    expect(new Set(crons).size).toBe(6);
    expect(crons).toEqual([
      "*/2 * * * *",
      "17 * * * *",
      "*/5 * * * *",
      "* * * * *",
      "41 * * * *",
      "3-59/10 * * * *",
    ]);
  });

  it("each stops before its next start, and a drain or scan before its lease ends", () => {
    expect(Duration.toMillis(SWEEP.limit)).toBeLessThan(5 * MINUTE);
    expect(Duration.toMillis(START.limit)).toBeLessThan(10 * MINUTE);
    expect(Duration.toMillis(DRAIN.limit)).toBeLessThan(HOLD_MS);
    expect(Duration.toMillis(SCAN.limit)).toBeLessThan(HOLD_MS);
    expect(Duration.toMillis(SCAN.limit)).toBeLessThan(60 * MINUTE);
    // The seat sync: its Stripe budget within its limit, its hold past the limit, under a minute.
    expect(SYNC_MS).toBeLessThan(Duration.toMillis(SEATS.limit));
    expect(Duration.toMillis(SEATS.limit)).toBeLessThan(SYNC_HOLD_MS);
    expect(SYNC_HOLD_MS).toBeLessThan(MINUTE);
    // The prune: hourly, done well within the hour; a second run would find less to delete.
    expect(Duration.toMillis(PRUNE.limit)).toBeLessThan(60 * MINUTE);
  });

  it("the drain after a delivery's limit and release's bound end within its hold", () => {
    expect(Duration.toMillis(AFTER_DELIVERY) + RELEASE_MS).toBeLessThan(HOLD_AFTER_DELIVERY_MS);
    expect(Duration.toMillis(SWEEP.limit) + RELEASE_MS).toBeLessThan(SWEEP_HOLD_MS);
  });

  it("the drain after a delivery stops within the 30 seconds workerd gives `waitUntil`", () => {
    expect(Duration.toMillis(AFTER_DELIVERY)).toBeLessThan(30_000);
    expect(Duration.toMillis(AFTER_DELIVERY)).toBeGreaterThan(5_000);
  });
});

describe("once", () => {
  it("logs a run done, with its result", async () => {
    expect(await logsOf(once("a run", Effect.succeed(3), Duration.seconds(1)))).toEqual([
      ["Info", "a run: done"],
    ]);
  });

  it("logs a run that fails, or dies, and fails no further", async () => {
    expect(await logsOf(once("a run", Effect.fail("no"), Duration.seconds(1)))).toEqual([
      ["Error", "a run: failed"],
    ]);
    expect(await logsOf(once("a run", Effect.die("boom"), Duration.seconds(1)))).toEqual([
      ["Error", "a run: failed"],
    ]);
  });

  it("stops a run at its limit, runs its finalizers, and says so", async () => {
    let released = false;
    const held = Effect.never.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          released = true;
        }),
      ),
    );
    expect(await logsOf(once("a run", held, Duration.millis(20)))).toEqual([
      ["Warn", "a run: stopped at its time limit"],
    ]);
    expect(released).toBe(true);
  });
});

describe("the crons' registration", () => {
  it("registers each run on its own cron, and each cron fires its own run once", async () => {
    const registered: Array<[string, (c: unknown) => Effect.Effect<void, unknown, unknown>]> = [];
    const source = Layer.succeed(Cloudflare.Workers.CronEventSource, ((
      expression: string,
      process: (c: unknown) => Effect.Effect<void, unknown, unknown>,
    ) =>
      Effect.sync(() => {
        registered.push([expression, process]);
      })) as never);
    const ran: Array<string> = [];
    const runs = CRONS.map((c) => ({
      ...c,
      run: Effect.sync(() => {
        ran.push(c.name);
      }),
    }));
    await Effect.runPromise(
      registerCrons(runs, Context.empty()).pipe(Effect.provide(source)) as Effect.Effect<void>,
    );
    expect(registered.map(([cron]) => cron)).toEqual([
      "*/2 * * * *",
      "17 * * * *",
      "*/5 * * * *",
      "* * * * *",
      "41 * * * *",
      "3-59/10 * * * *",
    ]);
    for (const [cron, process] of registered) {
      ran.length = 0;
      await Effect.runPromise(process({ cron }) as Effect.Effect<void>);
      expect([cron, ran]).toEqual([
        cron,
        [
          {
            "*/2 * * * *": "drain",
            "17 * * * *": "scan",
            "*/5 * * * *": "sweep",
            "* * * * *": "seats",
            "41 * * * *": "prune",
            "3-59/10 * * * *": "start",
          }[cron],
        ],
      ]);
    }
  });

  it("wraps each cron's run in its time limit", async () => {
    const registered: Array<(c: unknown) => Effect.Effect<void, unknown, unknown>> = [];
    const source = Layer.succeed(Cloudflare.Workers.CronEventSource, ((
      _: string,
      process: (c: unknown) => Effect.Effect<void, unknown, unknown>,
    ) =>
      Effect.sync(() => {
        registered.push(process);
      })) as never);
    const runs = [
      { name: "a run", cron: "* * * * *", limit: Duration.millis(20), run: Effect.never },
    ];
    await Effect.runPromise(
      registerCrons(runs, Context.empty()).pipe(Effect.provide(source)) as Effect.Effect<void>,
    );
    const process = registered[0];
    if (process === undefined) throw new Error("not registered");
    const logs = await logsOf(process({ cron: "* * * * *" }) as Effect.Effect<void>);
    expect(logs).toEqual([["Warn", "a run: stopped at its time limit"]]);
  });

  it("each cron is its own run", () => {
    expect(CRONS.map((c) => [c.name, c.run])).toEqual([
      ["drain", DRAIN.run],
      ["scan", SCAN.run],
      ["sweep", SWEEP.run],
      ["seats", SEATS.run],
      ["prune", PRUNE.run],
      ["start", START.run],
    ]);
    expect(new Set(CRONS.map((c) => c.run)).size).toBe(6);
  });

  it("the sweep holds its run past its limit, and lets it go before its next start", () => {
    expect(SWEEP_HOLD_MS).toBeGreaterThan(Duration.toMillis(SWEEP.limit) + 5_000);
    // Real margin before the next start, five minutes after it.
    expect(SWEEP_HOLD_MS).toBeLessThanOrEqual(5 * MINUTE - 20_000);
  });
});

describe("work after the response", () => {
  it("runs on the request's clock, not the context it was built in", async () => {
    const { Background } = await import("../src/Webhooks.ts");
    const { fixedAt } = await import("@mergeloop/handlers");
    const Clock = await import("effect/Clock");
    const seen: Array<number> = [];
    const held: Array<Promise<unknown>> = [];
    const layer = Background.make(Effect.succeed((p: Promise<unknown>) => void held.push(p)));
    await Effect.runPromise(
      Effect.gen(function* () {
        const background = yield* Background;
        const real = yield* Clock.clockWith(Effect.succeed);
        yield* background
          .run(
            "a run",
            Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => seen.push(now))),
          )
          .pipe(Effect.provideService(Clock.Clock, fixedAt(1_234, real)));
      }).pipe(Effect.provide(layer)),
    );
    await Promise.all(held);
    expect(seen).toEqual([1_234]);
  });
});
