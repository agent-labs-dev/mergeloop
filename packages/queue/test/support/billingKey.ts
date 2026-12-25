// The cases of an enqueue's billing key. A PR, or a stack, held by its review so it stays queued,
// has its label taken off and put back, at one head or a new head each time; the clock stands
// still, moves on a millisecond a tick, or goes back a millisecond a tick (an eviction onto a host
// whose clock is behind). Each tick may be cut at a commit and replayed, or its count fail once and
// be tried again, the PR's head moving between the count and its retry (a push, or a listing that
// lagged behind one catching up). Every enqueue has a key of its own, and every telling of one
// enqueue has its key.
import { expect } from "@effect/vitest";
import { BillingUnavailable, type QueuedKey } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./FakeGitHub.ts";
import { Run } from "./Run.ts";

export type Shape = "alone" | "stack";
export type Heads = "one" | "each";
export type Clock = "still" | "forward" | "back";
/** What moves between a count that failed and its retry. */
export type Between = "nothing" | "push" | "laggingHead";
export type Fault =
  | { readonly kind: "none" }
  | { readonly kind: "commit"; readonly at: number }
  | {
      readonly kind: "count";
    };

const ROUNDS = 3;
const START = 1_000_000;

const keyOf = (k: QueuedKey) => JSON.stringify([k.repo, k.pr, k.enqueue]);

/** One case: the enqueues it makes, each told by one key no other enqueue has. */
export const keyCase = (
  shape: Shape,
  heads: Heads,
  clock: Clock,
  fault: Fault,
  between: Between = "nothing",
) => {
  const layers = shape === "alone" ? [1] : [1, 2];
  const run = Run.new(
    new Fake((s) => {
      if (shape === "alone") s.addPr(1);
      else s.addStack(10, [1, 2], [1, 2]);
    }),
  );
  // Held by its review, it stays queued until its label comes off.
  run.review = { hold: () => Effect.succeedSome({ kind: "reviewing" } as const) };
  if (fault.kind === "commit") run.commitFault = fault.at;
  const told: Array<string> = [];
  const failed = new Set<string>();
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: (_, __, key) =>
      Effect.suspend(() => {
        const k = keyOf(key);
        told.push(k);
        // A count fails the first time its key is told, and is told again with the step.
        if (fault.kind === "count" && !failed.has(k)) {
          failed.add(k);
          const s = run.gh.state;
          const at = layers.at(-1) ?? 1;
          if (between === "laggingHead") s.lagReads = 2;
          if (between !== "nothing") s.push(at as never, `pr-${at}-moved${failed.size}`);
          if (between === "laggingHead") s.lagReads = 0;
          return Effect.fail(new BillingUnavailable({ reason: "count is down" }));
        }
        return Effect.void;
      }),
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  let now = START;
  const step = Effect.gen(function* () {
    now += clock === "forward" ? 1 : clock === "back" ? -1 : 0;
    yield* TestClock.setTime(now);
  });
  const settle = Effect.gen(function* () {
    for (let i = 0; i < 6; i++) {
      yield* step;
      yield* run.tryTick();
    }
  });
  return Effect.provide(
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* run.webhook();
      yield* settle;
      for (let r = 1; r < ROUNDS; r++) {
        for (const n of layers) run.gh.state.pr(n).labels = [];
        yield* settle;
        if (heads === "each") for (const n of layers) run.gh.state.push(n, `pr-${n}-v${r}`);
        for (const n of layers) run.gh.state.pr(n).labels = [TRIGGER];
        yield* settle;
      }
      const enqueues = (yield* run.kinds(1)).filter((k) => k === "enqueued").length;
      expect(enqueues, "each round queued it").toBe(ROUNDS);
      // The first enqueue's key is the first reserved.
      expect(told[0], "the first key").toContain('"enqueue 1"');
      // One key per enqueue: told as often as its step was, never another enqueue's.
      expect(new Set(told).size, `the keys told: ${told.join(" ")}`).toBe(enqueues);
    }),
    run.layer,
  );
};

/** Every case, named. */
export const CASES: ReadonlyArray<readonly [string, () => ReturnType<typeof keyCase>]> = (
  ["alone", "stack"] as const
).flatMap((shape) =>
  (["one", "each"] as const).flatMap((heads) =>
    (["still", "forward", "back"] as const).flatMap((clock) =>
      [
        [{ kind: "none" } as Fault, "nothing"] as const,
        ...(["nothing", "push", "laggingHead"] as const).map(
          (between) => [{ kind: "count" } as Fault, between] as const,
        ),
        ...Array.from(
          { length: 12 },
          (_, i) => [{ kind: "commit", at: i + 1 } as Fault, "nothing"] as const,
        ),
      ].map(
        ([fault, between]) =>
          [
            `${shape}, ${heads === "one" ? "one head" : "a new head each time"}, the clock ${clock}, ${fault.kind === "commit" ? `cut at commit ${fault.at}` : fault.kind === "count" ? `its count failing once${between === "nothing" ? "" : between === "push" ? ", a push before its retry" : ", a lagging head catching up before its retry"}` : "nothing cut"}`,
            () => keyCase(shape, heads, clock, fault, between),
          ] as const,
      ),
    ),
  ),
);
