// A released attempt's acquire at its fence's boundary, generated. The runner, `skew` ahead of the
// slots (behind, if negative), accepts attempt 1 and releases it; its acquire arrives a moment
// before, at, or a moment after the last instant one so stamped is acceptable, once or twice at
// the same instant; the slots' round, which lifts fences, runs before it, at the same instant just
// before or just after it, or after it; and the key's seen row is still there, or already
// forgotten. No lease is ever held for the released attempt. With no release, the same acquire is
// granted exactly while it is acceptable, whatever the rounds around it.
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as JobSlots from "../../src/JobSlots.ts";
import * as Slots from "../../src/slots.ts";
import { SKEWS } from "./skew.ts";

export { SKEWS };
export const ARRIVALS = [-1, 0, 1] as const;
export const ROUNDS = ["before", "at, before", "at, after", "after"] as const;
export const SEEN = ["there", "forgotten"] as const;
export const COPIES = [1, 2] as const;

/** Every slots time here is past this, so the earliest is still well after zero. */
const BASE = 2 * 60 * 60_000;

export type Case = {
  readonly skew: number;
  readonly arrival: (typeof ARRIVALS)[number];
  readonly round: (typeof ROUNDS)[number];
  readonly seen: (typeof SEEN)[number];
  readonly copies: (typeof COPIES)[number];
  readonly released: boolean;
};

export const cases = (skews: ReadonlyArray<number>): Array<Case> =>
  skews.flatMap((skew) =>
    ARRIVALS.flatMap((arrival) =>
      ROUNDS.flatMap((round) =>
        SEEN.flatMap((seen) =>
          COPIES.flatMap((copies) =>
            [true, false].map((released) => ({ skew, arrival, round, seen, copies, released })),
          ),
        ),
      ),
    ),
  );

/** One case: what it breaks, as text. */
export const run = (c: Case) =>
  Effect.gen(function* () {
    const rows = JobSlots.memoryStorage();
    const slots = yield* JobSlots.make(rows, {
      confirm: () => Effect.succeed("stopped"),
      reconcile: () => Effect.succeed("stopped"),
      destroy: () => Effect.void,
    });
    const key = "job";
    const stamp = BASE + c.skew;
    // The acquire's arrival: the last instant it is acceptable, a moment either side.
    const at = Slots.closesAt(stamp) - 1 + c.arrival;
    const label = JSON.stringify(c);
    const wrong: Array<string> = [];
    const check = (when: string) => {
      if (c.released && rows.snapshot().get(key)?.attempt === 1)
        wrong.push(`${label}: the released attempt holds a lease, ${when}`);
    };
    // The release, then, if so, the round that forgets the key's seen row.
    const releasedAt = c.seen === "there" ? at - 2 : at - Slots.SEEN_FOR_MS - 2;
    yield* TestClock.setTime(releasedAt);
    if (c.released) yield* slots.release(key, 1, stamp);
    if (c.seen === "forgotten") {
      yield* TestClock.setTime(releasedAt + Slots.SEEN_FOR_MS);
      yield* slots.reconcile;
      if (rows.seenSnapshot().has(key)) wrong.push(`${label}: the seen row is still there`);
    }
    const round = Effect.andThen(
      slots.reconcile,
      Effect.sync(() => check("after a round")),
    );
    const acquire = Effect.gen(function* () {
      for (let i = 0; i < c.copies; i++) {
        const got = yield* slots.acquire({ key, installationId: 7, attempt: 1, acceptedAt: stamp });
        check("after an acquire");
        const ok = got._tag === "Acquired" || got._tag === "Held";
        // The window as the slots' rules state it, apart from their code: both ends included.
        const inWindow = Math.abs(at - stamp) <= Slots.ACQUIRE_WITHIN_MS;
        if (!c.released && ok !== inWindow)
          wrong.push(`${label}: an honest acquire at ${at - stamp} from its stamp was ${got._tag}`);
      }
    });
    if (c.round === "before") {
      yield* TestClock.setTime(at - 1);
      yield* round;
    }
    yield* TestClock.setTime(at);
    if (c.round === "at, before") yield* round;
    yield* acquire;
    if (c.round === "at, after") yield* round;
    if (c.round === "after") {
      yield* TestClock.setTime(at + 1);
      yield* round;
      // And a copy delivered after the round.
      yield* slots.acquire({ key, installationId: 7, attempt: 1, acceptedAt: stamp });
      check("after a later copy");
    }
    return wrong;
  });
