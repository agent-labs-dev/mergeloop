// The review worker's take of a review up to its run (`Worker.ts`), over a real `ReviewStore` on
// SQLite, as the Rust's `crates/mergepatrol/src/review.rs` takes one: the claim and its fence, the
// PR read again, what goes stale, what is tried again and what ends failed, and the PR's own
// refusals, which its conclusion ends.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  ATTEMPTS,
  LEASE_MS,
  NO_KEY,
  NOT_STARTED,
  type PullNow,
  RETRY_AFTER_MS,
  retries,
  worker,
} from "../src/Worker.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const PR = 7 as PrNumber;
const HEAD = "h".repeat(40);
const T0 = 1_000_000;

/** GitHub and the repo as the worker reads them, each read failing while `fails` names it. */
const world = (o: { pull?: Partial<PullNow>; requested?: boolean; files?: number } = {}) => {
  const fails = new Set<string>();
  const recorded: Array<string> = [];
  const reads: Array<string> = [];
  const read = <A>(name: string, a: A) =>
    Effect.suspend(() => {
      reads.push(name);
      return fails.has(name) ? Effect.fail(new Error(`${name} failed`)) : Effect.succeed(a);
    });
  const deps = (store: Store.ReviewStore["Service"]) =>
    worker({
      store,
      pull: () => read("pull", { head: HEAD, fork: false, changedFiles: 12, ...o.pull }),
      told: () =>
        read("told", {
          requested: o.requested ?? true,
          settings: "settings" as never,
          bars: "bars" as never,
        }),
      filesChanged: (base, head) => read(`files ${base}..${head}`, o.files ?? 3),
      record: (pr, kind, message) =>
        Effect.sync(() => void recorded.push(`${pr} ${kind} ${message}`)),
    });
  return { fails, recorded, reads, deps };
};

const started = (since: Option.Option<string> = Option.none()) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    return { store, r: yield* store.startReview(PR, HEAD, Option.none(), since, T0) };
  });

describe("the worker's take of a review", () => {
  it.effect("claims nothing where nothing is due", () =>
    Effect.gen(function* () {
      const w = world();
      const store = yield* Store.ReviewStore;
      expect(yield* w.deps(store).take(T0)).toEqual({ kind: "none" });
      expect(w.reads).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is ready to run on its own head, told to merge, with what it reads", () =>
    Effect.gen(function* () {
      const w = world();
      const { store } = yield* started();
      const t = yield* w.deps(store).take(T0);
      expect(t).toMatchObject({ kind: "ready", files: 12, told: { requested: true } });
      expect(w.reads).toEqual(["pull", "told"]);
      const r = Option.getOrThrow(yield* store.latestReview(PR));
      expect([r.status, r.claim, r.attempts]).toEqual(["running", 1, 0]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("goes stale on a head pushed to, or a PR no longer told to merge; not a fork's", () =>
    Effect.gen(function* () {
      for (const [o, kind] of [
        [{ pull: { head: "x".repeat(40) } }, "stale"],
        [{ requested: false }, "stale"],
        // A fork's head is its pull ref's, which lags: it is not checked.
        [{ pull: { head: "x".repeat(40), fork: true } }, "unreviewed"],
      ] as const) {
        const w = world(o);
        const { store, r } = yield* started();
        expect((yield* w.deps(store).take(T0)).kind, JSON.stringify(o)).toBe(kind);
        const now = Option.getOrThrow(yield* store.review(r.id));
        expect(now.status === "stale", JSON.stringify(o)).toBe(kind === "stale");
        // Each run of the loop here starts the next PR's, the store being one.
        yield* store.staleReview(r.id, now.claim, T0);
      }
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "refuses a fork's PR, and one of more files than the agent reviews, never retried",
    () =>
      Effect.gen(function* () {
        const fork = world({ pull: { fork: true } });
        const { store, r } = yield* started();
        expect(yield* fork.deps(store).take(T0)).toMatchObject({
          kind: "unreviewed",
          unreviewed: { why: "The agent does not review PRs from forks.", refused: true },
        });
        yield* store.staleReview(r.id, 1, T0);
        const big = world({ pull: { changedFiles: 151 } });
        yield* store.startReview(8 as PrNumber, HEAD, Option.none(), Option.none(), T0);
        expect(yield* big.deps(store).take(T0)).toMatchObject({
          kind: "unreviewed",
          unreviewed: { refused: true, why: expect.stringContaining("changes 151 files") },
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("reads only the files since an approved head, when it has one", () =>
    Effect.gen(function* () {
      const w = world({ files: 151 });
      const { store } = yield* started(Option.some("a".repeat(40)));
      expect(yield* w.deps(store).take(T0)).toMatchObject({
        kind: "unreviewed",
        unreviewed: { refused: true },
      });
      expect(w.reads).toContain(`files ${"a".repeat(40)}..${HEAD}`);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("tries a read that failed again later, then ends failed and says so once", () =>
    Effect.gen(function* () {
      const w = world();
      w.fails.add("pull");
      const { store, r } = yield* started();
      let now = T0;
      for (let i = 1; i < ATTEMPTS; i++) {
        expect((yield* w.deps(store).take(now)).kind).toBe("retried");
        const back = Option.getOrThrow(yield* store.review(r.id));
        expect([back.status, back.attempts]).toEqual(["pending", i]);
        // Not before its wait is over.
        expect((yield* w.deps(store).take(now + RETRY_AFTER_MS - 1)).kind).toBe("none");
        now += RETRY_AFTER_MS;
      }
      expect((yield* w.deps(store).take(now)).kind).toBe("failed");
      const done = Option.getOrThrow(yield* store.review(r.id));
      expect([done.status, done.error, done.summary]).toEqual([
        "failed",
        Option.some("pull failed"),
        NOT_STARTED,
      ]);
      expect(w.recorded).toEqual([`${PR} review-failed pull failed`]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("tries the settings and its count of files again as it tries the PR's read", () =>
    Effect.gen(function* () {
      const told = world();
      told.fails.add("told");
      const { store } = yield* started();
      expect((yield* told.deps(store).take(T0)).kind).toBe("retried");
      const files = world();
      files.fails.add(`files ${"a".repeat(40)}..${HEAD}`);
      yield* store.startReview(8 as PrNumber, HEAD, Option.none(), Option.some("a".repeat(40)), T0);
      expect((yield* files.deps(store).take(T0)).kind).toBe("retried");
    }).pipe(Effect.provide(stores)),
  );

  it.effect("hands a count of files that keeps failing to its conclusion, unrefused", () =>
    Effect.gen(function* () {
      const w = world();
      const since = "a".repeat(40);
      w.fails.add(`files ${since}..${HEAD}`);
      yield* started(Option.some(since));
      const store = yield* Store.ReviewStore;
      let now = T0;
      for (let i = 1; i < ATTEMPTS; i++) {
        expect((yield* w.deps(store).take(now)).kind).toBe("retried");
        now += RETRY_AFTER_MS;
      }
      expect(yield* w.deps(store).take(now)).toMatchObject({
        kind: "unreviewed",
        unreviewed: { refused: false, why: `files ${since}..${HEAD} failed` },
      });
      expect(w.recorded).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("cut after its claim: taken again once its lease is out, an attempt counted", () =>
    Effect.gen(function* () {
      const w = world();
      const { store, r } = yield* started();
      expect((yield* w.deps(store).take(T0)).kind).toBe("ready");
      // The worker went before it ran: none may take it while its lease holds.
      expect((yield* w.deps(store).take(T0 + LEASE_MS - 1)).kind).toBe("none");
      expect((yield* w.deps(store).take(T0 + LEASE_MS)).kind).toBe("ready");
      const again = Option.getOrThrow(yield* store.review(r.id));
      expect([again.claim, again.attempts]).toEqual([2, 1]);
      // What the first taking writes now writes nothing: its claim is over.
      yield* store.staleReview(r.id, 1, T0 + LEASE_MS);
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("running");
    }).pipe(Effect.provide(stores)),
  );

  it.effect("says a failed end only once the store took it", () =>
    Effect.gen(function* () {
      const w = world();
      w.fails.add("pull");
      const { store, r } = yield* started();
      // Its claim already over: the store ends nothing, and nothing is said.
      const fenced = { ...store, finishReview: () => Effect.succeed(false) };
      yield* Effect.forEach([1, 2], (i) => w.deps(store).take(T0 + (i - 1) * RETRY_AFTER_MS));
      expect((yield* w.deps(fenced).take(T0 + 2 * RETRY_AFTER_MS)).kind).toBe("failed");
      expect(w.recorded).toEqual([]);
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("running");
    }).pipe(Effect.provide(stores)),
  );
});

describe("whether a review that failed outside the PR is tried again", () => {
  it("is, while attempts are left, and never without a key for its model", () => {
    expect([0, 1, 2].map((a) => retries(a, "502"))).toEqual([true, true, false]);
    expect(retries(0, `${NO_KEY} in the workspace's settings`)).toBe(false);
  });
});
