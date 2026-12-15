// Every path that frees a lease, generated: no container runs without its attempt's lease. The
// slots free one only on evidence its attempt has nothing up: the runner's own release, once its
// machine confirmed it stopped; its word "stopped"; or a destroy known done. Here the runner's
// answers are true, or "running" when it cannot tell, or fail, or never come; a destroy is done,
// fails having done nothing or having done it, or never answers; containers die at any time. An
// answer or a destroy may come late, and time passes, by the seed's next crossing of a time the
// package counts by (`test/support/times.ts`): the seeds between them take every one.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as JobSlots from "../src/JobSlots.ts";
import * as Slots from "../src/slots.ts";
import { CROSSINGS, crossing } from "./support/times.ts";

const SEEDS = 300;
const STEPS = 60;
const KEY = "k";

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

type Says = "true" | "late" | "running" | "fails" | "hangs";
type Destroys = "done" | "late" | "fails" | "fails, done" | "hangs";

/** Every delay and gap a seed took. */
const taken = new Set<number>();

const run = (seed: number) =>
  Effect.gen(function* () {
    const rand = prng(seed);
    const pick = <A>(xs: ReadonlyArray<A>): A => xs[Math.floor(rand() * xs.length)] as A;
    const bad: Array<string> = [];
    /** The attempts with a container up. */
    const up = new Set<number>();
    let says: Says = "true";
    let destroys: Destroys = "done";
    const reached = new Set<string>();
    let crossed = 0;
    /** The seed's next crossing. */
    const next = () => {
      const ms = crossing(seed * 5 + crossed++);
      taken.add(ms);
      return ms;
    };

    const word = (attempt: number) =>
      Effect.suspend((): Effect.Effect<"stopped" | "running", string> => {
        reached.add(`says ${says}`);
        if (says === "fails") return Effect.fail("the runner failed");
        if (says === "hangs") return Effect.never;
        if (says === "running") return Effect.succeed("running");
        const now = Effect.sync(() => (up.has(attempt) ? "running" : "stopped"));
        return says === "late" ? Effect.andThen(Effect.sleep(next()), now) : now;
      });
    const runner: JobSlots.Runner = {
      confirm: (lease) => word(lease.attempt),
      reconcile: (lease) => word(lease.attempt),
      destroy: (lease) =>
        Effect.suspend((): Effect.Effect<void, string> => {
          reached.add(`destroys ${destroys}`);
          if (destroys === "hangs") return Effect.never;
          if (destroys === "fails") return Effect.fail("destroy failed");
          if (destroys === "late")
            return Effect.andThen(
              Effect.sleep(next()),
              Effect.sync(() => {
                up.delete(lease.attempt);
              }),
            );
          up.delete(lease.attempt);
          return destroys === "done" ? Effect.void : Effect.fail("destroyed, then failed");
        }),
    };
    const storage = JobSlots.memoryStorage();
    const slots = yield* JobSlots.make(storage, runner);
    let attempt = 1;

    /** Runs `effect`, letting time pass for an answer that never comes. */
    const settle = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.exit(effect));
        for (let i = 0; i < 4; i++) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust(JobSlots.ANSWER_WITHIN_MS);
        }
        return yield* Fiber.join(fiber);
      });

    const check = (step: string) => {
      for (const a of up) {
        const held = storage.snapshot().get(KEY);
        if (held?.attempt !== a)
          bad.push(`seed ${seed}, ${step}: attempt ${a} up without its lease`);
      }
    };

    for (let i = 0; i < STEPS && bad.length === 0; i++) {
      says = pick(["true", "true", "late", "running", "fails", "hangs"] as const);
      destroys = pick(["done", "done", "late", "fails", "fails, done", "hangs"] as const);
      const r = rand();
      let step = "";
      if (r < 0.2) {
        step = `acquire ${attempt}`;
        const now = yield* Clock.currentTimeMillis;
        const got = yield* settle(
          slots.acquire({ key: KEY, installationId: 7, attempt, acceptedAt: now }),
        );
        // A lease taken, its runner starts its container.
        if (
          got._tag === "Success" &&
          (got.value._tag === "Acquired" || got.value._tag === "Held")
        ) {
          reached.add(`acquired ${attempt > 1 ? "a later attempt" : "a first"}`);
          up.add(attempt);
        }
      } else if (r < 0.3) {
        step = "a later attempt";
        attempt++;
      } else if (r < 0.45) {
        // The runner's own release: only once its machine confirmed nothing of it is up.
        const held = storage.snapshot().get(KEY);
        if (held !== undefined && !up.has(held.attempt)) {
          step = `release ${held.attempt}`;
          yield* slots.release(KEY, held.attempt);
        }
      } else if (r < 0.7) {
        step = "round";
        yield* TestClock.adjust(
          pick([
            JobSlots.RETRY_MS,
            Slots.JOB_CEILING_MS + Slots.GRACE_MS,
            Slots.SEEN_FOR_MS,
            60_000,
          ]),
        );
        const report = yield* settle(slots.reconcile);
        if (report._tag === "Success") {
          if (report.value.released.length > 0) reached.add("released by a round");
          for (const a of report.value.abandoned)
            reached.add(a.destroyed ? "abandoned, destroyed" : "abandon tried, not destroyed");
        }
      } else if (r < 0.85) {
        step = "a container dies";
        const a = pick([...up, 0]);
        up.delete(a);
      } else {
        step = "time";
        yield* TestClock.adjust(rand() < 0.5 ? pick([1_000, 60_000, JobSlots.RETRY_MS]) : next());
      }
      check(step);
    }
    return { bad, reached };
  });

describe("a lease, freed", () => {
  it.effect(
    `only once nothing of its attempt runs, on every path, for ${SEEDS} seeds of ${STEPS} steps`,
    () =>
      Effect.gen(function* () {
        const failures: Array<string> = [];
        const reached = new Set<string>();
        for (let seed = 1; seed <= SEEDS && failures.length < 3; seed++) {
          const r = yield* run(seed);
          failures.push(...r.bad.slice(0, 1));
          for (const x of r.reached) reached.add(x);
        }
        expect(failures).toEqual([]);
        for (const want of [
          "acquired a first",
          "acquired a later attempt",
          "released by a round",
          "abandoned, destroyed",
          "abandon tried, not destroyed",
          "says fails",
          "says hangs",
          "destroys fails",
          "destroys fails, done",
          "destroys hangs",
          "says late",
          "destroys late",
        ])
          expect([...reached], want).toContain(want);
        expect(CROSSINGS.filter((ms) => !taken.has(ms))).toEqual([]);
      }),
    300_000,
  );
});
