// One alarm's pass over the stack runs that owe something (`StackSweep.ts`): bounded in runs, in
// GitHub requests and in time, its next time the soonest of its runs', and never failing.
import { describe, expect, it } from "@effect/vitest";
import { RequestCount } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ALARM_FLOOR_MS, RETRY_FIRST_MS } from "../src/Hosted.ts";
import { runStackSweep, SWEEP_GITHUB_REQUESTS, SWEEP_RUNS } from "../src/StackSweep.ts";

const NOW = 1_000;
const ids = (n: number) => Array.from({ length: n }, (_, i) => `R/main/${i + 1}/1/0`);

describe("an alarm's sweep of the stack runs owing", () => {
  it.effect("sweeps at most its runs an alarm: the rest are due a minute on", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const next = yield* runStackSweep(ids(SWEEP_RUNS + 5), NOW, (id) =>
        Effect.sync(() => {
          asked.push(id);
          return { next: NOW + 10 * RETRY_FIRST_MS, ran: true };
        }),
      );
      expect([asked, next]).toEqual([ids(SWEEP_RUNS), Option.some(NOW + RETRY_FIRST_MS)]);
    }),
  );

  it.effect("counts a run not due against no bound, and answers the soonest due", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const next = yield* runStackSweep(ids(SWEEP_RUNS + 5), NOW, (id) =>
        Effect.sync(() => {
          asked.push(id);
          return { next: NOW + 5_000 + asked.length, ran: false };
        }),
      );
      expect([asked.length, next]).toEqual([SWEEP_RUNS + 5, Option.some(NOW + 5_001)]);
    }),
  );

  it.effect("answers none where every run settled, and floors one due at once", () =>
    Effect.gen(function* () {
      const settled = yield* runStackSweep(ids(3), NOW, () =>
        Effect.succeed({ next: undefined, ran: true }),
      );
      const atOnce = yield* runStackSweep(ids(1), NOW, () =>
        Effect.succeed({ next: NOW, ran: true }),
      );
      expect([settled, atOnce]).toEqual([Option.none(), Option.some(NOW + ALARM_FLOOR_MS)]);
    }),
  );

  it.effect("sends its GitHub requests on a counter of its own, bounded", () =>
    Effect.gen(function* () {
      const seen: Array<number | undefined> = [];
      yield* runStackSweep(ids(1), NOW, () =>
        RequestCount.use((c) =>
          Effect.sync(() => {
            seen.push(c.limit);
            return { next: undefined, ran: true };
          }),
        ),
      ).pipe(Effect.provideService(RequestCount, { count: 0 }));
      expect(seen).toEqual([SWEEP_GITHUB_REQUESTS]);
    }),
  );
});
