// An invocation's HTTP ceiling is not a refused write and must not spend its retries.
import { describe, expect, it } from "@effect/vitest";
import { RequestCount } from "@mergeloop/github";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { repo, serve } from "../../github/test/support/fake.ts";
import { Stores } from "../../store/test/support.ts";
import { deliver } from "../src/Outbox.ts";
import { Billing } from "../src/Seams.ts";

describe("outbox HTTP budget", () => {
  for (const attempts of [0, 4]) {
    it.effect(`aSpentHttpBudgetLeavesWritesUntouchedAfter${attempts}Failures`, () => {
      const fake = serve([]);
      return Effect.gen(function* () {
        const q = yield* QueueStore;
        const store = yield* RepoStore;
        const now = yield* Clock.currentTimeMillis;
        for (const pr of [7, 8]) {
          yield* q.enqueue({ pr, op: { op: "comment", pr, body: "Merged" } }, now);
        }
        const initial = yield* q.outbox(10);
        for (const entry of initial) {
          for (let n = 0; n < attempts; n++) yield* q.retry(entry.seq, now);
        }
        const before = yield* q.outbox(10);
        // Reads in the alarm have already used its HTTP allowance. Neither write is sent.
        yield* Effect.result(
          deliver(repo(), { left: 50 }).pipe(
            Effect.provide(Billing.off),
            Effect.provideService(RequestCount, { count: 800, limit: 800 }),
          ),
        );
        expect(fake.calls).toHaveLength(0);
        expect(yield* q.outbox(10)).toEqual(before);
        expect(yield* store.events(Option.none(), 10)).toEqual([]);
      }).pipe(Effect.provide(fake.layer), Effect.provide(Stores));
    });
  }
});
