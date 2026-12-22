import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GitHubRateLimited } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import { conclusion, END_DUE_MS, pass } from "../src/Conclusion.ts";
import { keptOf } from "../src/Deliveries.ts";
import { nextPass } from "../src/Wake.ts";
import type { worker } from "../src/Worker.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const T0 = 1_000_000;
const HEAD = "h".repeat(40);

it.effect("a failed give-up write still stops the pass at the GitHub limit it met", () =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    for (const pr of [7, 8]) {
      yield* store.startReview(pr as PrNumber, HEAD, "main", Option.none(), Option.none(), T0);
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

it.effect(
  "the worker's own end on a limit, the store failing to keep its wait: the limit still told, the wake at its time",
  () =>
    Effect.gen(function* () {
      const real = yield* Store.ReviewStore;
      yield* real.startReview(7 as PrNumber, HEAD, "main", Option.none(), Option.none(), T0);
      const r = Option.getOrThrow(yield* real.claimReview(600_000, T0));
      const now = T0 + 1;
      const until = now + 60_000;
      const store = {
        ...real,
        waitReview: () => Effect.fail(new Store.StoreError({ message: "the store is busy" })),
      };
      const c = conclusion({
        store,
        pull: () => Effect.fail(new GitHubRateLimited({ until: DateTime.makeUnsafe(until) })),
        told: () => Effect.die("no more reads on a limit"),
        asked: () => Effect.die("no more reads on a limit"),
        concluded: () => Effect.die("nothing concluded on a limit"),
      });
      const w = {
        take: () =>
          Effect.succeed({
            kind: "unreviewed",
            review: r,
            unreviewed: { why: "the run never started", refused: false },
          } as const),
        prepare: () => Effect.die("nothing ready"),
        start: () => Effect.die("nothing ready"),
      } as unknown as ReturnType<typeof worker>;
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const out = yield* pass(w, c, () => Effect.succeed([]))(now).pipe(Effect.provide(logged));
      expect(out.own).toEqual({ kind: "limited", review: r.id, until: Option.some(until) });
      expect(out.limited).toEqual(Option.some(until));
      expect(nextPass(out, Option.none(), now)).toEqual({ kind: "at", at: until });
      const back = Option.getOrThrow(yield* real.review(r.id));
      expect([back.status, back.claim]).toEqual([r.status, r.claim]);
      expect(logs.filter((l) => l.includes("wait on a limit could not be kept"))).toHaveLength(1);
    }).pipe(Effect.provide(stores)),
);
