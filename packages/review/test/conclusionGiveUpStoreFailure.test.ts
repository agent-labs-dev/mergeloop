import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GitHubRateLimited } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { conclusion, END_DUE_MS, pass } from "../src/Conclusion.ts";
import { keptOf } from "../src/Deliveries.ts";
import type { worker } from "../src/Worker.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const T0 = 1_000_000;
const HEAD = "h".repeat(40);

it.effect("a failed give-up write still stops the pass at the GitHub limit it met", () =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    for (const pr of [7, 8]) {
      yield* store.startReview(pr as PrNumber, HEAD, Option.none(), Option.none(), T0);
      const r = Option.getOrThrow(yield* store.claimReview(600_000, T0));
      const at = { review: r.id, kind: "review", attempt: r.claim } as const;
      yield* store.attemptAwaited(at, T0);
      yield* store.attemptDelivered(
        at,
        HEAD,
        keptOf({ kind: "reviewed", output: { summary: "fine", findings: [] } }, "main", null, []),
        { kind: "conclude" },
        T0 + 1,
      );
    }
    const now = T0 + 1 + END_DUE_MS;
    const until = now + 60_000;
    const reads: Array<string> = [];
    const c = conclusion({
      store,
      pull: (pr) =>
        Effect.sync(() => reads.push(`pull ${pr}`)).pipe(
          Effect.andThen(Effect.fail(new GitHubRateLimited({ until: DateTime.makeUnsafe(until) }))),
        ),
      told: () => Effect.die("no more reads on a limit"),
      asked: () => Effect.die("no more reads on a limit"),
      concluded: () =>
        Effect.fail(new Store.StoreError({ message: "store temporarily unavailable" })),
    });
    const w = {
      take: () => Effect.sync(() => reads.push("take")).pipe(Effect.as({ kind: "none" } as const)),
      prepare: () => Effect.die("nothing taken"),
      start: () => Effect.die("nothing taken"),
    } as ReturnType<typeof worker>;
    const out = yield* pass(w, c, () => Effect.sync(() => reads.push("posts")).pipe(Effect.as([])))(
      now,
    );
    expect(reads).toEqual(["pull 7"]);
    expect(out.limited).toEqual(Option.some(until));
    expect((yield* store.endsDue(now)).length).toBe(2);
  }).pipe(Effect.provide(stores)),
);
