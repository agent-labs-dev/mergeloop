// The slots under any clock difference with a runner, generated: the runner's clock is `skew`
// ahead of the slots' (behind, if negative), from an hour behind to an hour ahead, through just
// below, at and just above every time the package counts by (`./times.ts`). The runner accepts
// attempt 1 and sends its acquire, which arrives in copies, each after a delay of its own, in any
// order; it releases the attempt, with its stamp, in copies too; then it accepts attempt 2,
// acquires for it and releases it, the same way. Reconcile rounds run between them, past every
// time a release is remembered. After every message:
// - no lease is held for an attempt whose release the slots have taken;
// - an honest acquire is granted: one the runner still wants (attempt 1's before its release was
//   sent, attempt 2's always), arriving within `ACQUIRE_WITHIN_MS` of its stamp on the slots'
//   clock, with a slot free.
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as JobSlots from "../../src/JobSlots.ts";
import * as Slots from "../../src/slots.ts";
import { CROSSINGS } from "./times.ts";

const HOUR = 60 * 60_000;

/** Every skew: none, an hour either way, and each crossing within it, either way. */
export const SKEWS: ReadonlyArray<number> = [
  ...new Set([0, -HOUR, HOUR, ...CROSSINGS.filter((ms) => ms <= HOUR).flatMap((ms) => [ms, -ms])]),
].sort((a, b) => a - b);

/** Every delay a message may take: none, a moment, and each crossing within an hour. */
export const DELAYS: ReadonlyArray<number> = [
  ...new Set([0, 1, ...CROSSINGS.filter((ms) => ms <= HOUR)]),
];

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

type Kind = "acquire" | "release" | "reconcile";

type Message =
  | { readonly at: number; readonly what: "acquire" | "release"; readonly attempt: number }
  | { readonly at: number; readonly what: "reconcile" };

/** Every order messages that arrive at one instant may be taken in, by kind. */
export const ORDERS: ReadonlyArray<ReadonlyArray<Kind>> = [
  ["acquire", "release", "reconcile"],
  ["acquire", "reconcile", "release"],
  ["release", "acquire", "reconcile"],
  ["release", "reconcile", "acquire"],
  ["reconcile", "acquire", "release"],
  ["reconcile", "release", "acquire"],
];

/** Every slots time here is past this, so the earliest is still after zero. */
const BASE = 2 * HOUR;

/**
 * One case: `skew`, the seed that draws its delays and rounds, and the order in which messages
 * arriving at one instant are taken. Besides those drawn, each attempt's acquire and a round
 * arrive at the last instant the acquire is acceptable and the first it is not, and a round at the
 * first instant each release may be forgotten: so every boundary is met at its instant, by every
 * kind, in every order. What it breaks, as text.
 */
export const run = (
  skew: number,
  seed: number,
  order: ReadonlyArray<Kind> = ORDERS[0] as Array<Kind>,
) =>
  Effect.gen(function* () {
    const rand = prng(seed);
    const pick = <A>(xs: ReadonlyArray<A>): A => xs[Math.floor(rand() * xs.length)] as A;
    const rows = JobSlots.memoryStorage();
    const slots = yield* JobSlots.make(rows, {
      confirm: () => Effect.succeed("stopped"),
      reconcile: () => Effect.succeed("stopped"),
      destroy: () => Effect.void,
    });
    const key = "job";
    // Slots time BASE: the runner accepts attempt 1, on its own clock; it releases it at
    // `ends[1]`, accepts attempt 2 a moment after, and releases that at `ends[2]`.
    const ends = new Map<number, number>();
    ends.set(1, BASE + pick([0, 1, Slots.ACQUIRE_WITHIN_MS, 5 * 60_000]));
    ends.set(2, (ends.get(1) as number) + 2 + pick([0, 1, Slots.ACQUIRE_WITHIN_MS, 5 * 60_000]));
    const stamps = new Map([
      [1, BASE + skew],
      [2, skew + (ends.get(1) as number) + 1],
    ]);
    const messages: Array<Message> = [];
    for (const attempt of [1, 2]) {
      const sent = stamps.get(attempt) as number;
      const end = ends.get(attempt) as number;
      for (let i = Math.floor(rand() * 3); i >= 0; i--)
        messages.push({ at: sent - skew + pick(DELAYS), what: "acquire", attempt });
      for (let i = Math.floor(rand() * 2); i >= 0; i--) {
        const at = end + pick(DELAYS);
        messages.push({ at, what: "release", attempt });
        messages.push({ at: at + Slots.SEEN_FOR_MS, what: "reconcile" });
      }
      // The acquire's last acceptable instant and the first after, met by an acquire and a round.
      for (const at of [Slots.closesAt(sent) - 1, Slots.closesAt(sent)])
        messages.push({ at, what: "acquire", attempt }, { at, what: "reconcile" });
    }
    for (let i = 0; i < 6; i++)
      messages.push({ at: BASE + pick(DELAYS) + pick(DELAYS) + pick(DELAYS), what: "reconcile" });
    // A message sent later may arrive first; those at one instant, in `order`.
    messages.sort((a, b) => a.at - b.at || order.indexOf(a.what) - order.indexOf(b.what));
    const wrong: Array<string> = [];
    const label = `skew ${skew}, seed ${seed}, order ${order.join("/")}`;
    const released = new Set<number>();
    for (const m of messages) {
      yield* TestClock.setTime(m.at);
      if (m.what === "release") {
        yield* slots.release(key, m.attempt, stamps.get(m.attempt));
        released.add(m.attempt);
      } else if (m.what === "reconcile") yield* slots.reconcile;
      else {
        const stamp = stamps.get(m.attempt) as number;
        const got = yield* slots.acquire({
          key,
          installationId: 7,
          attempt: m.attempt,
          acceptedAt: stamp,
        });
        // Honest: the runner still wants it, its release not yet sent.
        const honest =
          Math.abs(m.at - stamp) <= Slots.ACQUIRE_WITHIN_MS &&
          m.at < (ends.get(m.attempt) as number);
        if (honest && got._tag !== "Acquired" && got._tag !== "Held")
          wrong.push(`${label}: attempt ${m.attempt}'s honest acquire at ${m.at} was ${got._tag}`);
      }
      const held = rows.snapshot().get(key);
      if (held !== undefined && released.has(held.attempt))
        wrong.push(`${label}: attempt ${held.attempt} holds a lease at ${m.at}, after its release`);
    }
    return wrong;
  });
