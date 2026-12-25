// The review worker's take of a review up to its run (`Worker.ts`), over a real `ReviewStore` on
// SQLite, as the Rust's `crates/mergepatrol/src/review.rs` takes one: the claim and its fence, the
// PR read again, what goes stale, what is tried again and what ends failed, and the PR's own
// refusals, which its conclusion ends.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoConfig, Review, ReviewSettings } from "@mergeloop/core";
import {
  GitHubBudgetExceeded,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  RequestCount,
} from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { type conclusion, pass } from "../src/Conclusion.ts";
import { budgetOf } from "../src/Decide.ts";
import { endKey } from "../src/Keys.ts";
import { nextPass } from "../src/Wake.ts";
import {
  ATTEMPTS,
  earlierOf,
  HELD,
  HELD_BY_BUDGET,
  HELD_FOR_MS,
  LEASE_MS,
  LIMIT_UNTOLD_MS,
  NO_KEY,
  NOT_STARTED,
  NOT_TOLD,
  NOT_YET_FOR_MS,
  type PullNow,
  RETRY_AFTER_MS,
  retries,
  SAID_MAX,
  SAID_NOTHING,
  type StartAnswer,
  said,
  sentBackOf,
  type ThreadRead,
  worker,
} from "../src/Worker.ts";

/** A statement run on the store's SQLite as it is, for a state no door writes. */
const exec = (statement: string, ...params: ReadonlyArray<string | number>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement, params));

const stores = Store.layer.pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  // The wake's request counter, fresh for each test.
  Layer.merge(Layer.sync(RequestCount, () => ({ count: 0 }))),
);

const PR = 7 as PrNumber;
const HEAD = "h".repeat(40);
const T0 = 1_000_000;
const SETTINGS = defaultSettings();
const BARS = ReviewSettings.DEFAULT_SETTINGS;
const PLACE = { installationId: 7, repoId: 42, publicUrl: "https://mergeloop.example.com" };
const ONTO = "o".repeat(40);

/** One request sent, as GitHub's client counts it on the wake's counter. */
const counted = RequestCount.use((c) =>
  Effect.sync(() => {
    c.count++;
  }),
);

/** GitHub and the repo as the worker reads them, each read failing while `fails` names it. */
const world = (
  o: {
    pull?: Partial<PullNow>;
    requested?: boolean;
    files?: number;
    /** The activity's write fails. */
    recordFails?: boolean;
    credential?: Option.Option<{ onPlan: boolean }>;
    threads?: ReadonlyArray<ThreadRead>;
    bars?: ReviewSettings.ReviewSettings;
    /** What the run's start answers. */
    started?: StartAnswer;
  } = {},
) => {
  const fails = new Set<string>();
  /** What a failing read fails with, by its name; a plain error by default. */
  const failing = new Map<string, unknown>();
  /** What runs as a read begins, by its name: another's write while it is in flight. */
  const before = new Map<string, Effect.Effect<unknown, unknown>>();
  const reads: Array<string> = [];
  /** Each run's start, by its review and attempt, and whether it was told the repo is private. */
  const starts: Array<string> = [];
  const read = <A>(name: string, a: A) =>
    Effect.andThen(
      Effect.suspend(() => before.get(name) ?? Effect.void),
      Effect.suspend(() => {
        reads.push(name);
        return fails.has(name)
          ? Effect.fail(failing.get(name) ?? new Error(`${name} failed`))
          : Effect.as(counted, a);
      }),
    );
  /** The worker over the review's store, its failed end said through the repo's in one commit. */
  const deps = (store: Store.ReviewStore["Service"]) =>
    Effect.map(Store.RepoStore, (repo) => {
      const end = Store.finishReviewSaying(
        store,
        o.recordFails === true
          ? { ...repo, record: () => Effect.fail(new Store.StoreError({ message: "full" })) }
          : repo,
      );
      return worker({
        place: PLACE,
        repo: "o/r",
        store: {
          ...store,
          reviewsOf: (pr, limit) =>
            Effect.andThen(
              Effect.sync(() => void reads.push("earlier")),
              store.reviewsOf(pr, limit),
            ),
        },
        pull: () =>
          read("pull", {
            head: HEAD,
            fork: false,
            changedFiles: 12,
            base: "main",
            trunk: "main",
            private: false,
            ...o.pull,
          }),
        told: () =>
          o.requested === false
            ? read("told", { requested: false } as const)
            : read("told", { requested: true, settings: SETTINGS, bars: o.bars ?? BARS } as const),
        threads: () => read("threads", o.threads ?? []),
        headOf: (branch) => read(`head of ${branch}`, ONTO),
        credential: () => read("credential", o.credential ?? Option.some({ onPlan: false })),
        start: (ask, isPrivate) =>
          Effect.andThen(
            Effect.sync(
              () => void starts.push(`${ask.review}/${ask.attempt} private=${isPrivate}`),
            ),
            read("start", o.started ?? ({ kind: "started" } as StartAnswer)),
          ),
        filesChanged: (base, head) => read(`files ${base}..${head}`, o.files ?? 3),
        failed: (r, done, said, now) => end(r.id, r.claim, done, now, said),
      });
    });
  return { fails, failing, before, reads, starts, deps };
};

/** What the PR's activity says, oldest first. */
const saidOn = Effect.map(
  Effect.flatMap(Store.RepoStore, (repo) => repo.events(Option.some(PR), 10)),
  (events) => events.map((e) => `${e.pr} ${e.kind} ${e.message}`).reverse(),
);

const started = (since: Option.Option<string> = Option.none()) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    return { store, r: yield* store.startReview(PR, HEAD, "main", Option.none(), since, T0) };
  });

describe("the worker's take of a review", () => {
  it.effect("claims nothing where nothing is due", () =>
    Effect.gen(function* () {
      const w = world();
      const store = yield* Store.ReviewStore;
      expect(yield* (yield* w.deps(store)).take(T0)).toEqual({ kind: "none" });
      expect(w.reads).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is ready to run on its own head, told to merge, with what it reads", () =>
    Effect.gen(function* () {
      const w = world();
      const { store } = yield* started();
      const t = yield* (yield* w.deps(store)).take(T0);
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
        expect((yield* (yield* w.deps(store)).take(T0)).kind, JSON.stringify(o)).toBe(kind);
        const now = Option.getOrThrow(yield* store.review(r.id));
        expect(now.status === "stale", JSON.stringify(o)).toBe(kind === "stale");
        // Each run of the loop here starts the next PR's, the store being one.
        yield* store.staleReview(r.id, now.claim, T0);
      }
    }).pipe(Effect.provide(stores)),
  );

  // A review is of the PR on the branch it merges into: retargeted before the claim, it is not
  // run, and the gate starts it again for the new one. One from before the branch was kept runs.
  it.effect("goes stale on a PR merging into another branch than it was made for", () =>
    Effect.gen(function* () {
      for (const [fork, before, kind] of [
        [false, false, "stale"],
        [true, false, "stale"],
        [false, true, "ready"],
      ] as const) {
        const w = world({ pull: { base: "release", trunk: "release", fork } });
        const { store, r } = yield* started();
        if (before)
          yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
            sql.unsafe("UPDATE reviews SET trunk = NULL WHERE id = ?", [r.id]),
          );
        const label = JSON.stringify({ fork, before });
        expect((yield* (yield* w.deps(store)).take(T0)).kind, label).toBe(kind);
        expect(w.starts, label).toEqual([]);
        const now = Option.getOrThrow(yield* store.review(r.id));
        expect(now.status, label).toBe(kind === "stale" ? "stale" : "running");
        yield* store.staleReview(r.id, now.claim, T0);
      }
    }).pipe(Effect.provide(stores)),
  );

  it.effect("drops nothing where its claim ended or its end was handed on: said as lost", () =>
    Effect.gen(function* () {
      const w = world({ pull: { head: "x".repeat(40) } });
      const { store, r } = yield* started();
      // The store took no stale: a delivery handed the review's end to the conclusion meanwhile.
      const fenced = { ...store, staleReview: () => Effect.succeed(false) };
      expect(yield* (yield* w.deps(fenced)).take(T0)).toMatchObject({
        kind: "lost",
        review: { id: r.id },
      });
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("running");
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "refuses a fork's PR, and one of more files than the agent reviews, never retried",
    () =>
      Effect.gen(function* () {
        const fork = world({ pull: { fork: true } });
        const { store, r } = yield* started();
        expect(yield* (yield* fork.deps(store)).take(T0)).toMatchObject({
          kind: "unreviewed",
          unreviewed: { why: "The agent does not review PRs from forks.", refused: true },
        });
        yield* store.staleReview(r.id, 1, T0);
        const big = world({ pull: { changedFiles: 151 } });
        yield* store.startReview(8 as PrNumber, HEAD, "main", Option.none(), Option.none(), T0);
        expect(yield* (yield* big.deps(store)).take(T0)).toMatchObject({
          kind: "unreviewed",
          unreviewed: { refused: true, why: expect.stringContaining("changes 151 files") },
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("reads only the files since an approved head, when it has one", () =>
    Effect.gen(function* () {
      const w = world({ files: 151 });
      const { store } = yield* started(Option.some("a".repeat(40)));
      expect(yield* (yield* w.deps(store)).take(T0)).toMatchObject({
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
        expect((yield* (yield* w.deps(store)).take(now)).kind).toBe("retried");
        const back = Option.getOrThrow(yield* store.review(r.id));
        expect([back.status, back.attempts]).toEqual(["pending", i]);
        // Not before its wait is over.
        expect((yield* (yield* w.deps(store)).take(now + RETRY_AFTER_MS - 1)).kind).toBe("none");
        now += RETRY_AFTER_MS;
      }
      expect((yield* (yield* w.deps(store)).take(now)).kind).toBe("failed");
      const done = Option.getOrThrow(yield* store.review(r.id));
      expect([done.status, done.error, done.summary]).toEqual([
        "failed",
        Option.some("pull failed"),
        NOT_STARTED,
      ]);
      expect(yield* saidOn).toEqual([`${PR} review-failed pull failed`]);
      // Said under its own end's key, which a post owed for it reads its time from.
      expect(yield* exec("SELECT effect_key FROM events")).toEqual([
        { effect_key: endKey(r.id, 1) },
      ]);
      expect(done.ends).toBe(1);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("tries the settings and its count of files again as it tries the PR's read", () =>
    Effect.gen(function* () {
      const told = world();
      told.fails.add("told");
      const { store } = yield* started();
      expect((yield* (yield* told.deps(store)).take(T0)).kind).toBe("retried");
      const files = world();
      files.fails.add(`files ${"a".repeat(40)}..${HEAD}`);
      yield* store.startReview(
        8 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.some("a".repeat(40)),
        T0,
      );
      expect((yield* (yield* files.deps(store)).take(T0)).kind).toBe("retried");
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
        expect((yield* (yield* w.deps(store)).take(now)).kind).toBe("retried");
        now += RETRY_AFTER_MS;
      }
      expect(yield* (yield* w.deps(store)).take(now)).toMatchObject({
        kind: "unreviewed",
        unreviewed: { refused: false, why: `files ${since}..${HEAD} failed` },
      });
      expect(yield* saidOn).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("cut after its claim: taken again once its lease is out, an attempt counted", () =>
    Effect.gen(function* () {
      const w = world();
      const { store, r } = yield* started();
      expect((yield* (yield* w.deps(store)).take(T0)).kind).toBe("ready");
      // The worker went before it ran: none may take it while its lease holds.
      expect((yield* (yield* w.deps(store)).take(T0 + LEASE_MS - 1)).kind).toBe("none");
      expect((yield* (yield* w.deps(store)).take(T0 + LEASE_MS)).kind).toBe("ready");
      const again = Option.getOrThrow(yield* store.review(r.id));
      expect([again.claim, again.attempts]).toEqual([2, 1]);
      // What the first taking writes now writes nothing: its claim is over.
      yield* store.staleReview(r.id, 1, T0 + LEASE_MS);
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("running");
    }).pipe(Effect.provide(stores)),
  );

  it.effect("ends failed and says so in one commit: neither without the other", () =>
    Effect.gen(function* () {
      for (const how of ["its claim over", "the activity's write failing"] as const) {
        const w = world({ recordFails: how === "the activity's write failing" });
        w.fails.add("pull");
        const store = yield* Store.ReviewStore;
        const r = yield* store.startReview(
          (how === "its claim over" ? 30 : 31) as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const fenced =
          how === "its claim over"
            ? { ...store, finishReview: () => Effect.succeed(false) }
            : store;
        for (let i = 1; i < ATTEMPTS; i++)
          yield* (yield* w.deps(store)).take(T0 + (i - 1) * RETRY_AFTER_MS);
        yield* Effect.exit((yield* w.deps(fenced)).take(T0 + (ATTEMPTS - 1) * RETRY_AFTER_MS));
        // Not ended, and nothing said: the review still runs, under its claim, for its lease.
        expect(Option.getOrThrow(yield* store.review(r.id)).status, how).toBe("running");
        const events = yield* Effect.flatMap(Store.RepoStore, (repo) =>
          repo.events(Option.some(r.number), 10),
        );
        expect(events, how).toEqual([]);
      }
    }).pipe(Effect.provide(stores)),
  );
});

describe("whether a review that failed outside the PR is tried again", () => {
  it("is, while attempts are left, and never without a key for its model", () => {
    expect([0, 1, 2].map((a) => retries(a, "502"))).toEqual([true, true, false]);
    expect(retries(0, `${NO_KEY} in the workspace's settings`)).toBe(false);
  });
});

describe("how a review keeps a failure", () => {
  it("says a call of GitHub's by its tag, any other by its message or as it reads, cut to its bound", () => {
    expect(said(new GitHubFailed({ reason: "502 Bad Gateway" }))).toBe("502 Bad Gateway");
    expect(said(new GitHubNotFound({ what: "pull 7" }))).toBe("not found: pull 7");
    expect(said(new GitHubRateLimited({ until: DateTime.makeUnsafe(0) }))).toBe(
      "GitHub's API rate limit is used up",
    );
    expect(said(new Error("lost"))).toBe("lost");
    expect(said(new Error(""))).toBe("Error");
    expect(said("plain")).toBe("plain");
    const long = said(new GitHubFailed({ reason: "x".repeat(SAID_MAX * 3) }));
    expect(long).toBe(`${"x".repeat(SAID_MAX)}…`);
  });

  it("keeps a failure of exactly its bound whole, and cuts one past it", () => {
    expect(said(new Error("x".repeat(SAID_MAX)))).toBe("x".repeat(SAID_MAX));
    expect(said(new Error("x".repeat(SAID_MAX + 1)))).toBe(`${"x".repeat(SAID_MAX)}…`);
  });

  it("cuts on a whole code point, never half of a pair", () => {
    // The emoji's pair straddles the bound: the cut steps back before it.
    const cut = said(new Error(`${"a".repeat(SAID_MAX - 1)}😀tail`));
    expect(cut).toBe(`${"a".repeat(SAID_MAX - 1)}…`);
    expect(cut.isWellFormed()).toBe(true);
    // A pair that ends at the bound is kept whole.
    expect(said(new Error(`${"a".repeat(SAID_MAX - 2)}😀tail`))).toBe(
      `${"a".repeat(SAID_MAX - 2)}😀…`,
    );
  });

  it("makes a failure well formed: a lone surrogate at the cut, before it, or a run of them", () => {
    // A lone high surrogate where the cut falls: replaced, then cut at the bound.
    const atCut = said(new Error(`${"a".repeat(SAID_MAX - 1)}\uD800tail`));
    expect(atCut).toBe(`${"a".repeat(SAID_MAX - 1)}\uFFFD…`);
    expect(atCut.isWellFormed()).toBe(true);
    // Lone ones before any cut, a low one first, and a run: each replaced, a whole pair kept.
    expect(said(new Error("\uDC00x"))).toBe("\uFFFDx");
    expect(said(new Error("\uD800\uD800\uDC00\uDBFF"))).toBe("\uFFFD\uD800\uDC00\uFFFD");
    // A pair straddling the bound, at either end of the high range: dropped whole.
    for (const high of ["\uD800", "\uDBFF"]) {
      const cut = said(new Error(`${"a".repeat(SAID_MAX - 1)}${high}\uDC00tail`));
      expect(cut, high).toBe(`${"a".repeat(SAID_MAX - 1)}…`);
      expect(cut.isWellFormed(), high).toBe(true);
    }
  });

  it("reads a failure of only whitespace as nothing said", () => {
    expect(said(new Error(" \n\t"))).toBe(SAID_NOTHING);
    expect(said(new GitHubFailed({ reason: "  " }))).toBe(SAID_NOTHING);
    expect(said(" ")).toBe(SAID_NOTHING);
  });

  it("still says something of a failure that says nothing of itself", () => {
    expect(said(new GitHubFailed({ reason: "" }))).toBe(SAID_NOTHING);
    expect(said("")).toBe(SAID_NOTHING);
  });

  it.effect("ends a review whose reads of GitHub kept failing with GitHub's own reason", () =>
    Effect.gen(function* () {
      for (const [pr, e, why] of [
        [40, new GitHubFailed({ reason: "502 Bad Gateway" }), "502 Bad Gateway"],
        [41, new GitHubNotFound({ what: "pull 41" }), "not found: pull 41"],
      ] as const) {
        const w = world();
        w.fails.add("pull");
        w.failing.set("pull", e);
        const store = yield* Store.ReviewStore;
        const r = yield* store.startReview(
          pr as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        let now = T0;
        for (let i = 1; i < ATTEMPTS; i++) {
          yield* (yield* w.deps(store)).take(now);
          // Its error kept on each retry.
          expect(Option.getOrThrow(yield* store.review(r.id)).error).toEqual(Option.some(why));
          now += RETRY_AFTER_MS;
        }
        expect((yield* (yield* w.deps(store)).take(now)).kind).toBe("failed");
        const done = Option.getOrThrow(yield* store.review(r.id));
        expect([done.error, done.refused]).toEqual([Option.some(why), false]);
      }
    }).pipe(Effect.provide(stores)),
  );
});

describe("the worker's bounds, as the Rust's", () => {
  it("holds a claim 45 minutes, and waits a minute before a retry", () => {
    expect([LEASE_MS, RETRY_AFTER_MS]).toEqual([45 * 60_000, 60_000]);
  });

  it("stops retrying only for a reason that begins with the missing key", () => {
    expect(retries(0, `the provider said: ${NO_KEY}`)).toBe(true);
  });

  it.effect("reviews 150 files, and refuses 151", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      for (const [pr, files, kind] of [
        [50, 150, "ready"],
        [51, 151, "unreviewed"],
      ] as const) {
        const w = world({ pull: { changedFiles: files } });
        yield* store.startReview(pr as PrNumber, HEAD, "main", Option.none(), Option.none(), T0);
        expect((yield* (yield* w.deps(store)).take(T0)).kind, `${files}`).toBe(kind);
      }
    }).pipe(Effect.provide(stores)),
  );

  it.effect("tries again a fork's review whose files since an approved head cannot be read", () =>
    Effect.gen(function* () {
      const since = "a".repeat(40);
      const w = world({ pull: { fork: true } });
      w.fails.add(`files ${since}..${HEAD}`);
      const { store } = yield* started(Option.some(since));
      // Its count unread, nothing says it is refused yet: as the Rust's, it is tried again.
      expect((yield* (yield* w.deps(store)).take(T0)).kind).toBe("retried");
    }).pipe(Effect.provide(stores)),
  );
});

/** The budget a review of `files` runs on, with the default settings and bars. */
const budget = (files: number) => {
  const [provider, model] = RepoConfig.agentModel(SETTINGS.agent, "review");
  return budgetOf({ provider, model, effort: SETTINGS.agent.effort, depth: BARS.depth }, files);
};

/** A finished review of an earlier head, as it ended. */
const finished = (
  head: string,
  done: Partial<Store.ReviewDone>,
  answers?: Store.ReviewAnswers,
  pr: PrNumber = PR,
) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    yield* store.startReview(pr, head, "main", Option.none(), Option.none(), T0 - 10);
    const r = Option.getOrThrow(yield* store.claimReview(LEASE_MS, T0 - 10));
    yield* store.finishReview(
      r.id,
      r.claim,
      {
        status: "failed",
        error: Option.some("it failed"),
        refused: false,
        ranOut: Option.none(),
        summary: "",
        findings: [],
        asked: [],
        ...done,
      },
      T0 - 10,
    );
    if (answers !== undefined) yield* store.answerReview(r.id, answers, T0 - 10);
  });

/** Takes the next review, and prepares its run where it is ready. */
const prepared = (
  w: ReturnType<typeof world>,
  store: Store.ReviewStore["Service"],
  now = T0,
  from = 0,
) =>
  Effect.gen(function* () {
    const deps = yield* w.deps(store);
    const t = yield* deps.take(now, from);
    return t.kind === "ready" ? yield* deps.prepare(t, now, from) : t;
  });

/** Takes the next review, prepares its run, and starts it, as far as each gets. */
const begun = (
  w: ReturnType<typeof world>,
  store: Store.ReviewStore["Service"],
  now: number,
  from: number,
) =>
  Effect.gen(function* () {
    const p = yield* prepared(w, store, now, from);
    return p.kind === "asking" ? yield* (yield* w.deps(store)).start(p, now, from) : p;
  });

describe("what a ready review's run is asked from", () => {
  it.effect("is asked from the PR as read, the base's head, and its own claim as its attempt", () =>
    Effect.gen(function* () {
      const w = world({ credential: Option.some({ onPlan: true }) });
      const { store, r } = yield* started(Option.some("s".repeat(40)));
      const p = yield* prepared(w, store);
      expect(p).toMatchObject({
        kind: "asking",
        ask: {
          place: PLACE,
          repo: "o/r",
          pr: PR,
          review: r.id,
          attempt: 1,
          head: HEAD,
          trunk: "main",
          onto: ONTO,
          below: null,
          fork: false,
          onPlan: true,
          depth: BARS.depth,
          since: "s".repeat(40),
          reviewed: null,
          answered: [],
          sentBack: [],
          files: 3,
        },
      });
      expect(w.reads).toEqual([
        "pull",
        "told",
        `files ${"s".repeat(40)}..${HEAD}`,
        "earlier",
        "threads",
        "head of main",
        "credential",
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is asked at the repo's depth, off a plan, under the claim it was taken again on", () =>
    Effect.gen(function* () {
      const w = world({ bars: { ...BARS, depth: "deep" } });
      const { store, r } = yield* started();
      expect(yield* prepared(w, store)).toMatchObject({ ask: { attempt: 1 } });
      // Its lease out with no run begun: taken again, its second claim its attempt.
      const again = yield* prepared(w, store, T0 + LEASE_MS + 1);
      expect(again).toMatchObject({
        kind: "asking",
        ask: { review: r.id, attempt: 2, onPlan: false, depth: "deep" },
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("of a stack's layer, reads the branch below it as its base", () =>
    Effect.gen(function* () {
      const w = world({ pull: { base: "below" } });
      const { store } = yield* started();
      expect(yield* prepared(w, store)).toMatchObject({
        kind: "asking",
        ask: { trunk: "main", below: "below", onto: ONTO },
      });
      expect(w.reads).toContain("head of below");
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is none without a key for its model: not run, nothing counted, never retried", () =>
    Effect.gen(function* () {
      const w = world({ credential: Option.none() });
      const { store, r } = yield* started();
      expect(yield* prepared(w, store)).toMatchObject({
        kind: "unreviewed",
        unreviewed: {
          refused: false,
          why: expect.stringMatching(
            new RegExp(
              `^${NO_KEY} in the workspace's settings for .*: the agent cannot review\\.$`,
            ),
          ),
        },
      });
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("running");
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "aReviewThatReachesALimitFailsOnceAndALaterHeadOnTheSameBudgetFailsWithoutRunning",
    () =>
      Effect.gen(function* () {
        // The earlier head's run went over its turns on the very budget this head runs on.
        const ranOut: Review.RanOut = { limit: "turns", budget: budget(12) };
        yield* finished("e".repeat(40), { ranOut: Option.some(ranOut) });
        const w = world();
        const store = yield* Store.ReviewStore;
        yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
        expect(yield* prepared(w, store)).toMatchObject({
          kind: "unreviewed",
          unreviewed: { refused: false, ranOut, why: expect.stringContaining("on eeeeeeeeeeee;") },
        });
        // On the same PR, against the same earlier head: one file more is another budget, and
        // runs; a later head of the same size does not.
        const thirteen = "d".repeat(40);
        yield* store.startReview(PR, thirteen, "main", Option.none(), Option.none(), T0);
        const more = world({ pull: { head: thirteen, changedFiles: 13 } });
        expect((yield* prepared(more, store)).kind).toBe("asking");
        const twelve = "c".repeat(40);
        yield* store.startReview(PR, twelve, "main", Option.none(), Option.none(), T0);
        const same = world({ pull: { head: twelve, changedFiles: 12 } });
        expect((yield* prepared(same, store)).kind).toBe("unreviewed");
      }).pipe(Effect.provide(stores)),
  );

  it.effect("carries a limit reached only within its own PR, whichever PR that is", () =>
    Effect.gen(function* () {
      const ranOut: Review.RanOut = { limit: "turns", budget: budget(12) };
      const other = 8 as PrNumber;
      // PR 7's earlier head ran out on this budget: PR 8, of the same size, still runs.
      yield* finished("e".repeat(40), { ranOut: Option.some(ranOut) });
      const store = yield* Store.ReviewStore;
      yield* store.startReview(other, HEAD, "main", Option.none(), Option.none(), T0);
      expect((yield* prepared(world(), store)).kind).toBe("asking");
      // PR 8's own earlier head ran out on it: its next head fails without running.
      yield* finished("f".repeat(40), { ranOut: Option.some(ranOut) }, undefined, other);
      const later = "b".repeat(40);
      yield* store.startReview(other, later, "main", Option.none(), Option.none(), T0 + 1);
      expect(yield* prepared(world({ pull: { head: later } }), store, T0 + 1)).toMatchObject({
        kind: "unreviewed",
        review: { number: other },
        unreviewed: { ranOut },
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("tries its reads again as the take's, and hands one that keeps failing on", () =>
    Effect.gen(function* () {
      for (const failing of ["head of main", "credential"]) {
        const w = world();
        w.fails.add(failing);
        const store = yield* Store.ReviewStore;
        const r = yield* store.startReview(
          (failing === "credential" ? 20 : 21) as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        let now = T0;
        for (let i = 1; i < ATTEMPTS; i++) {
          expect((yield* prepared(w, store, now)).kind, failing).toBe("retried");
          now += RETRY_AFTER_MS;
        }
        expect(yield* prepared(w, store, now), failing).toMatchObject({
          kind: "unreviewed",
          review: { id: r.id },
          unreviewed: { refused: false, why: `${failing} failed` },
        });
      }
    }).pipe(Effect.provide(stores)),
  );

  it.effect("goes on without the threads where GitHub cannot read them, and says so once", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      for (const [pr, e, why] of [
        [60, new Error("lost"), "lost"],
        [61, new GitHubNotFound({ what: "pull 61" }), "not found: pull 61"],
        [62, new GitHubFailed({ reason: "502 Bad Gateway" }), "502 Bad Gateway"],
      ] as const) {
        const w = world();
        w.fails.add("threads");
        w.failing.set("threads", e);
        const r = yield* store.startReview(
          pr as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const logs: Array<string> = [];
        const p = yield* prepared(w, store).pipe(
          Effect.provide(
            Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
          ),
        );
        expect(p.kind).toBe("asking");
        const warned = logs.filter((l) => l.includes("level=WARN"));
        expect(warned).toHaveLength(1);
        expect(warned[0]).toContain(`review=${r.id}`);
        // Quoted where it has a space, as logfmt writes it.
        expect(warned[0]).toContain(why.includes(" ") ? `why="${why}"` : `why=${why}`);
      }
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "differs from the Rust on purpose: a limit on a read pauses the review until it lifts, no attempt spent",
    () =>
      Effect.gen(function* () {
        const LIFTS = 5 * 60_000;
        for (const [pr, read, e] of [
          [62, "threads", new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + LIFTS) })],
          [63, "threads", new GitHubBudgetExceeded(100)],
          [64, "pull", new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + LIFTS) })],
        ] as const)
          yield* Effect.gen(function* () {
            const store = yield* Store.ReviewStore;
            const w = world();
            w.fails.add(read);
            w.failing.set(read, e);
            const r = yield* store.startReview(
              pr as PrNumber,
              HEAD,
              "main",
              Option.none(),
              Option.none(),
              T0,
            );
            let now = T0;
            // However often it meets the limit, it waits it out: never retried, never ended.
            for (let i = 1; i <= ATTEMPTS + 1; i++) {
              const out = yield* prepared(w, store, now);
              expect(out.kind, `${pr} ${i}`).toBe("limited");
              if (out.kind === "limited")
                expect(out.until).toEqual(
                  e instanceof GitHubRateLimited ? Option.some(T0 + LIFTS) : Option.none(),
                );
              const back = Option.getOrThrow(yield* store.review(r.id));
              expect([back.status, back.attempts, back.error], `${pr} ${i}`).toEqual([
                "pending",
                0,
                Option.none(),
              ]);
              // Given back until it lifts: GitHub's time, else its fallback; not taken before it.
              const [row] = (yield* exec(
                "SELECT retry_at FROM reviews WHERE id = ?",
                r.id,
              )) as ReadonlyArray<{
                retry_at: number;
              }>;
              const at = row?.retry_at ?? 0;
              // A rate limit: when GitHub says it lifts, or now once that is past. A spent budget:
              // GitHub's fallback on.
              expect(at, `${pr} ${i}`).toBe(
                e instanceof GitHubRateLimited ? Math.max(now, T0 + LIFTS) : now + LIMIT_UNTOLD_MS,
              );
              if (at > now) expect((yield* (yield* w.deps(store)).take(at - 1)).kind).toBe("none");
              now = Math.max(at, now + 1);
            }
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "a limit met, then the store failing to keep its pause: the limit still told, the pass stopped, the wake at its time",
    () =>
      Effect.gen(function* () {
        const LIFTS = T0 + HELD_FOR_MS + 5 * 60_000;
        const busy = () => Effect.fail(new Store.StoreError({ message: "the store is busy" }));
        for (const [name, now, over, recordFails] of [
          ["its wait's start read", T0, { waitingSince: busy }, false],
          ["its wait kept", T0, { waitReview: busy }, false],
          ["its end at the held bound", T0 + HELD_FOR_MS, {}, true],
        ] as const)
          yield* Effect.gen(function* () {
            const real = yield* Store.ReviewStore;
            const store = { ...real, ...over } as Store.ReviewStore["Service"];
            const w = world({ recordFails });
            w.fails.add("pull");
            w.failing.set("pull", new GitHubRateLimited({ until: DateTime.makeUnsafe(LIFTS) }));
            const r = yield* real.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
            const logs: Array<string> = [];
            const logged = Logger.layer([
              Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
            ]);
            const out = yield* pass(
              yield* w.deps(store),
              {
                concludeDue: () => Effect.succeed([]),
                concludeOwn: () => Effect.die("no end of its own on a limit"),
              } as unknown as ReturnType<typeof conclusion>,
              () => Effect.succeed([]),
            )(now).pipe(Effect.provide(logged));
            expect(out.ran, name).toEqual({
              kind: "limited",
              review: expect.objectContaining({ id: r.id }),
              until: Option.some(LIFTS),
            });
            expect(out.limited, name).toEqual(Option.some(LIFTS));
            expect(nextPass(out, Option.none(), now), name).toEqual({ kind: "at", at: LIFTS });
            expect(w.reads, name).toEqual(["pull"]);
            expect(w.starts, name).toEqual([]);
            const back = Option.getOrThrow(yield* real.review(r.id));
            expect([back.status, back.attempts], name).toEqual(["running", 0]);
            expect(
              logs.filter((l) => l.includes("pause on a limit could not be kept")),
              name,
            ).toHaveLength(1);
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "a limit on the files changed since an earlier head, or on the run's start, pauses too",
    () =>
      Effect.gen(function* () {
        const SINCE = "e".repeat(40);
        for (const [read, e] of [
          [
            `files ${SINCE}..${HEAD}`,
            new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + 9) }),
          ],
          [`files ${SINCE}..${HEAD}`, new GitHubBudgetExceeded(100)],
          ["start", new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + 9) })],
          ["start", new GitHubBudgetExceeded(100)],
        ] as const)
          yield* Effect.gen(function* () {
            const w = world();
            w.fails.add(read);
            w.failing.set(read, e);
            const { store, r } = yield* started(Option.some(SINCE));
            const out = yield* startedRun(w, store);
            expect(out.kind, read).toBe("limited");
            expect(w.reads, read).toContain(read);
            const back = Option.getOrThrow(yield* store.review(r.id));
            expect([back.status, back.attempts], read).toEqual(["pending", 0]);
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "a review waiting to start, its read stopped by the request budget: paused till the next wake; at a day, ended failed saying MergeLoop's own budget held it",
    () =>
      Effect.gen(function* () {
        const w = world();
        // Met after the PR is read: a request of its own sent in the wake.
        w.fails.add("told");
        w.failing.set("told", new GitHubBudgetExceeded(400));
        const { store, r } = yield* started();
        const now = T0 + HELD_FOR_MS - LIMIT_UNTOLD_MS;
        expect(yield* prepared(w, store, now)).toMatchObject({
          kind: "limited",
          review: { id: r.id },
          until: Option.none(),
        });
        // Not taken again before the next wake's.
        expect(yield* store.claimReview(LEASE_MS, now + LIMIT_UNTOLD_MS - 1)).toEqual(
          Option.none(),
        );
        expect(yield* prepared(w, store, T0 + HELD_FOR_MS)).toMatchObject({
          kind: "failed",
          review: { id: r.id },
          limited: Option.none(),
        });
        const back = Option.getOrThrow(yield* store.review(r.id));
        expect([back.status, back.attempts, back.error]).toEqual([
          "failed",
          0,
          Option.some(HELD_BY_BUDGET),
        ]);
        expect(HELD_BY_BUDGET).toBe(
          "The automatic review could not start: MergeLoop's own request budget for one wake held it for 24 hours.",
        );
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a review waiting to start a day, its take begun after the wake's earlier work, the budget met: paused until twice the day",
    () =>
      Effect.gen(function* () {
        const since = "e".repeat(40);
        // Its first read already past the budget, or one of its own sent first: in its take, its
        // prep or its start.
        for (const fails of ["pull", "told", `files ${since}..${HEAD}`, "head of main", "start"])
          yield* Effect.gen(function* () {
            const w = world();
            w.fails.add(fails);
            w.failing.set(fails, new GitHubBudgetExceeded(400));
            const { store, r } = yield* started(Option.some(since));
            expect(yield* begun(w, store, T0 + HELD_FOR_MS, 399), fails).toMatchObject({
              kind: "limited",
              review: { id: r.id },
              until: Option.none(),
            });
            const back = Option.getOrThrow(yield* store.review(r.id));
            expect([back.status, back.attempts, back.error], fails).toEqual([
              "pending",
              0,
              Option.none(),
            ]);
            // Twice the day: ended, the budget's line, whatever was spent before it.
            expect(
              (yield* begun(w, store, T0 + 2 * HELD_FOR_MS + LIMIT_UNTOLD_MS, 399)).kind,
              fails,
            ).toBe("failed");
            expect(Option.getOrThrow(yield* store.review(r.id)).error, fails).toEqual(
              Option.some(HELD_BY_BUDGET),
            );
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "one request before it is enough to spare a take; a take given no mark begins on a fresh budget",
    () =>
      Effect.gen(function* () {
        for (const [from, kind] of [
          [1, "limited"],
          [undefined, "failed"],
        ] as const)
          yield* Effect.gen(function* () {
            const w = world();
            w.fails.add("told");
            w.failing.set("told", new GitHubBudgetExceeded(400));
            const { store } = yield* started();
            const deps = yield* w.deps(store);
            const now = T0 + HELD_FOR_MS;
            const t = from === undefined ? yield* deps.take(now) : yield* deps.take(now, from);
            expect(t.kind, `${from}`).toBe(kind);
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "a review begun after the wake's earlier work, the budget met: paused just before twice the day, ended at it",
    () =>
      Effect.gen(function* () {
        for (const [now, kind] of [
          [T0 + 2 * HELD_FOR_MS - 1, "limited"],
          [T0 + 2 * HELD_FOR_MS, "failed"],
        ] as const)
          yield* Effect.gen(function* () {
            const w = world();
            w.fails.add("told");
            w.failing.set("told", new GitHubBudgetExceeded(400));
            const { store } = yield* started();
            expect((yield* begun(w, store, now, 399)).kind, `${now}`).toBe(kind);
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "GitHub's limit a day after the review began waiting, begun after the wake's earlier work: ended as ever",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.fails.add("told");
        w.failing.set(
          "told",
          new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + HELD_FOR_MS + 1) }),
        );
        const { store, r } = yield* started();
        expect((yield* begun(w, store, T0 + HELD_FOR_MS, 399)).kind).toBe("failed");
        expect(Option.getOrThrow(yield* store.review(r.id)).error).toEqual(Option.some(HELD));
      }).pipe(Effect.provide(stores)),
  );

  it.effect("a review waiting to start a day, paused by a limit again, ends failed saying so", () =>
    Effect.gen(function* () {
      const w = world();
      w.fails.add("pull");
      const { store, r } = yield* started();
      // Each pause until the limit lifts at once: taken again at the next pass.
      const pause = (now: number) => {
        w.failing.set("pull", new GitHubRateLimited({ until: DateTime.makeUnsafe(now) }));
        return prepared(w, store, now);
      };
      expect((yield* pause(T0 + HELD_FOR_MS - 1)).kind).toBe("limited");
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("pending");
      // Ended, the limit it met still told.
      expect(yield* pause(T0 + HELD_FOR_MS)).toMatchObject({
        kind: "failed",
        review: { id: r.id },
        limited: Option.some(T0 + HELD_FOR_MS),
      });
      const back = Option.getOrThrow(yield* store.review(r.id));
      expect([back.status, back.attempts, back.error, back.summary]).toEqual([
        "failed",
        0,
        Option.some(HELD),
        HELD,
      ]);
      // Said on the PR's activity, as the worker's other ends before a run are: no post owed.
      const [row] = yield* exec("SELECT post_due FROM reviews WHERE id = ?", r.id);
      expect(row).toEqual({ post_due: 0 });
      expect(yield* saidOn).toEqual([`${PR} review-failed ${HELD}`]);
      expect(HELD).toBe(
        "The automatic review could not start: GitHub's rate limits held it for 24 hours.",
      );
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a day on, but a run of it may be in flight: paused, and its delivery taken", () =>
    Effect.gen(function* () {
      const w = world();
      const { store, r } = yield* started();
      // A run asked for half an hour before the day; its lease runs out after the day.
      const asked = T0 + HELD_FOR_MS - 30 * 60_000;
      const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, asked));
      const attempt = { review: r.id, kind: "review", attempt: c.claim } as const;
      yield* store.attemptAwaited(attempt, asked);
      const now = asked + LEASE_MS;
      w.fails.add("pull");
      w.failing.set("pull", new GitHubRateLimited({ until: DateTime.makeUnsafe(now + 60_000) }));
      expect(yield* prepared(w, store, now)).toMatchObject({
        kind: "limited",
        until: Option.some(now + 60_000),
      });
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("pending");
      // The run ends: its delivery is the review's end.
      expect(
        yield* store.attemptDelivered(attempt, HEAD, "{}", { kind: "conclude" }, now + 1),
      ).toBe("due");
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a day on, a run of it may be in flight, the budget met: paused till the next wake, not taken again before",
    () =>
      Effect.gen(function* () {
        const w = world();
        const { store, r } = yield* started();
        const asked = T0 + HELD_FOR_MS - 30 * 60_000;
        const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, asked));
        yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: c.claim }, asked);
        const now = asked + LEASE_MS;
        w.fails.add("told");
        w.failing.set("told", new GitHubBudgetExceeded(400));
        expect(yield* prepared(w, store, now)).toMatchObject({
          kind: "limited",
          until: Option.none(),
        });
        expect(yield* store.claimReview(LEASE_MS, now + LIMIT_UNTOLD_MS - 1)).toEqual(
          Option.none(),
        );
      }).pipe(Effect.provide(stores)),
  );

  it.effect("a day on, its claim lost while the PR was read: lost, the limit still told", () =>
    Effect.gen(function* () {
      const w = world();
      const { store, r } = yield* started();
      const now = T0 + HELD_FOR_MS;
      w.fails.add("pull");
      w.failing.set("pull", new GitHubRateLimited({ until: DateTime.makeUnsafe(now + 60_000) }));
      const sql = yield* SqlClient.SqlClient;
      w.before.set(
        "pull",
        Effect.provideService(
          exec("UPDATE reviews SET claim = claim + 1 WHERE id = ?", r.id),
          SqlClient.SqlClient,
          sql,
        ),
      );
      expect(yield* prepared(w, store, now)).toMatchObject({
        kind: "lost",
        limited: Option.some(now + 60_000),
      });
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("running");
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "the day counts from when it last began waiting: an author's retry starts it again",
    () =>
      Effect.gen(function* () {
        const w = world();
        const { store, r } = yield* started();
        // Ended failed, then retried by its author a day and more after it was asked for.
        const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, T0));
        yield* exec(
          "UPDATE reviews SET status = 'failed', claimed_at = NULL, error = 'x' WHERE id = ?",
          c.id,
        );
        expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 5, T0 + HELD_FOR_MS)).toBe(true);
        w.fails.add("pull");
        w.failing.set(
          "pull",
          new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + HELD_FOR_MS + 1) }),
        );
        expect((yield* prepared(w, store, T0 + HELD_FOR_MS + 1)).kind).toBe("limited");
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a limit met while another ended the claim: still limited, the other's write left",
    () =>
      Effect.gen(function* () {
        const w = world();
        const limit = new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + 300_000) });
        w.fails.add("pull");
        w.failing.set("pull", limit);
        const { store, r } = yield* started();
        // While the PR is read, another takes the review over.
        const sql = yield* SqlClient.SqlClient;
        w.before.set(
          "pull",
          Effect.provideService(
            exec("UPDATE reviews SET claim = claim + 1 WHERE id = ?", r.id),
            SqlClient.SqlClient,
            sql,
          ),
        );
        const out = yield* prepared(w, store);
        expect(out).toMatchObject({ kind: "limited", until: Option.some(T0 + 300_000) });
        const [row] = (yield* exec(
          "SELECT status, claim, retry_at FROM reviews WHERE id = ?",
          r.id,
        )) as ReadonlyArray<{ status: string; claim: number; retry_at: number | null }>;
        expect(row).toEqual({ status: "running", claim: 2, retry_at: null });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("hands on the base's head that keeps failing with GitHub's own reason", () =>
    Effect.gen(function* () {
      const w = world();
      w.fails.add("head of main");
      w.failing.set("head of main", new GitHubFailed({ reason: "502 Bad Gateway" }));
      const store = yield* Store.ReviewStore;
      yield* store.startReview(64 as PrNumber, HEAD, "main", Option.none(), Option.none(), T0);
      let now = T0;
      for (let i = 1; i < ATTEMPTS; i++) {
        yield* prepared(w, store, now);
        now += RETRY_AFTER_MS;
      }
      expect(yield* prepared(w, store, now)).toMatchObject({
        kind: "unreviewed",
        unreviewed: { why: "502 Bad Gateway" },
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "tells the run what humans answered before and what was sent back, with every earlier review read",
    () =>
      Effect.gen(function* () {
        const judgedOf = Schema.decodeUnknownSync(Review.Judged);
        const f = (id: string, title: string, o: { asked?: boolean; sent_back?: boolean }) =>
          judgedOf({
            id,
            title,
            file: "a.ts",
            line: 3,
            confidence: 90,
            lean: "change",
            finding: "f",
            asked: o.asked ?? false,
            sent_back: o.sent_back ?? false,
            bar: 90,
          });
        const asked = f("fa", "Answered one", { asked: true });
        const sent = f("fd", "Sent back one", { sent_back: true });
        // The oldest answered, two failed after it, the newest sent back.
        yield* finished(
          "a".repeat(40),
          { status: "asks", error: Option.none(), findings: [asked] },
          {
            status: "approved",
            answers: new Map([["fa", { call: "fine" } as const]]),
            by: "mona",
            note: "",
          },
        );
        yield* finished("b".repeat(40), {});
        yield* finished("c".repeat(40), {});
        yield* finished("e".repeat(40), {
          status: "changes",
          error: Option.none(),
          findings: [sent],
        });
        const w = world({
          threads: [
            {
              resolved: true,
              body: `${Review.FINDING_MARKS[0]}${Review.threadTitle("Sent back one")} -->`,
              reply: Option.some({ body: "fixed it" }),
            },
          ],
        });
        const { store } = yield* started();
        expect(yield* prepared(w, store)).toMatchObject({
          kind: "asking",
          ask: {
            answered: [{ finding: asked.finding, answer: { call: "fine" }, by: "mona" }],
            sentBack: [{ finding: sent.finding, reply: "fixed it", resolved: true }],
            reviewed: "e".repeat(40),
            settings: Schema.encodeSync(RepoConfig.RepoSettings)(SETTINGS),
          },
        });
      }).pipe(Effect.provide(stores)),
  );
});

describe("the earlier reviews a run goes on from", () => {
  it("are the PR's finished reviews of other heads, newest first, as the Rust's", () => {
    const rec = (id: number, headSha: string, status: string) =>
      ({ id, headSha, status, trunk: Option.none() }) as unknown as Store.ReviewRecord;
    const self = rec(9, HEAD, "running");
    const all = [
      self,
      rec(8, HEAD, "failed"),
      rec(7, "a", "pending"),
      rec(6, "b", "running"),
      rec(5, "c", "stale"),
      rec(4, "d", "changes"),
      rec(3, "e", "failed"),
      rec(2, "f", "approved"),
    ];
    expect(earlierOf(self, all).map((e) => e.id)).toEqual([4, 3, 2]);
  });

  it("are of the same branch, or either from before the branch was kept", () => {
    const rec = (id: number, trunk: string | undefined) =>
      ({
        id,
        headSha: `h${id}`,
        status: "changes",
        trunk: Option.fromNullishOr(trunk),
      }) as unknown as Store.ReviewRecord;
    const all = [rec(4, "release"), rec(3, "main"), rec(2, undefined), rec(1, "release")];
    expect(earlierOf(rec(9, "release"), all).map((e) => e.id)).toEqual([4, 2, 1]);
    expect(earlierOf(rec(9, "main"), all).map((e) => e.id)).toEqual([3, 2]);
    expect(earlierOf(rec(9, undefined), all).map((e) => e.id)).toEqual([4, 3, 2, 1]);
  });
});

describe("what the last review sent back, as the run is told it", () => {
  const finding = (title: string): Review.Finding =>
    ({ id: title, title }) as unknown as Review.Finding;
  const thread = (title: string, reply: string | undefined, resolved: boolean): ThreadRead => ({
    resolved,
    body: `${Review.FINDING_MARKS[0]}${Review.threadTitle(title)} -->`,
    reply: Option.fromNullishOr(reply === undefined ? undefined : { body: reply }),
  });
  const earlier = [
    {
      headSha: "e".repeat(40),
      ranOut: Option.none(),
      answeredBy: Option.none(),
      answers: new Map(),
      findings: ["Retry Loop", "Leak", "Quiet"].map((t) => ({
        finding: finding(t),
        sent_back: true,
        asked: false,
      })),
    },
  ] as never;

  it("pairs each with its thread by title: the author's last reply, never MergeLoop's own", () => {
    const told = sentBackOf(earlier, [
      thread("Retry Loop", "fixed it", true),
      thread("Leak", `${Review.REPLY_MARKS[0]} still holds`, false),
      thread("Quiet", `${Review.REPLY_MARKS[1]} still holds, said as before`, false),
    ]);
    expect(told.reviewed).toBe("e".repeat(40));
    expect(told.sentBack.map((b) => [b.finding.title, b.reply, b.resolved])).toEqual([
      ["Retry Loop", "fixed it", true],
      ["Leak", "", false],
      ["Quiet", "", false],
    ]);
    expect(sentBackOf([], [])).toEqual({ reviewed: null, sentBack: [] });
  });
});

/** Takes the next review, prepares its run, and starts it where it is asked for. */
const startedRun = (w: ReturnType<typeof world>, store: Store.ReviewStore["Service"], now = T0) =>
  Effect.gen(function* () {
    const deps = yield* w.deps(store);
    const t = yield* deps.take(now);
    if (t.kind !== "ready") return t;
    const p = yield* deps.prepare(t, now);
    return p.kind === "asking" ? yield* deps.start(p, now) : p;
  });

describe("a review's run, started", () => {
  it.effect("started or attached: the review stays claimed for its run's delivery", () =>
    Effect.gen(function* () {
      const w = world({ pull: { private: true } });
      const { store, r } = yield* started();
      expect(yield* startedRun(w, store)).toMatchObject({ kind: "started", review: { id: r.id } });
      expect(w.starts).toEqual([`${r.id}/1 private=true`]);
      const now = Option.getOrThrow(yield* store.review(r.id));
      expect([now.status, now.claim, now.attempts]).toEqual(["running", 1, 0]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("refused for good: handed to its conclusion, never tried again", () =>
    Effect.gen(function* () {
      const w = world({
        started: { kind: "refused", why: "the review is more than the job runner takes" },
      });
      const { store, r } = yield* started();
      expect(yield* startedRun(w, store)).toMatchObject({
        kind: "unreviewed",
        unreviewed: { why: "the review is more than the job runner takes", refused: false },
      });
      expect(Option.getOrThrow(yield* store.review(r.id)).attempts).toBe(0);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "keeps a start's reason as a failure is kept: none, or too long, never as it came",
    () =>
      Effect.gen(function* () {
        // Refused for good with no reason: handed on saying nothing said.
        const none = world({ started: { kind: "refused", why: "" } });
        const { store } = yield* started();
        expect(yield* startedRun(none, store)).toMatchObject({
          kind: "unreviewed",
          unreviewed: { why: SAID_NOTHING, refused: false },
        });
        // Failed for now with a reason past the bound: retried, its reason kept cut.
        const long = world({ started: { kind: "for now", why: "x".repeat(SAID_MAX + 9) } });
        const r = yield* store.startReview(
          91 as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        expect((yield* startedRun(long, store)).kind).toBe("retried");
        expect(Option.getOrThrow(yield* store.review(r.id)).error).toEqual(
          Option.some(`${"x".repeat(SAID_MAX)}…`),
        );
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "failed for now before the runner was reached, or failing: tried again a minute on, then handed on",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        for (const [pr, how] of [
          [71, { kind: "for now", why: "the sandbox could not read the PR from GitHub" }],
          [72, "fails"],
        ] as const) {
          const w = world(how === "fails" ? {} : { started: how });
          if (how === "fails") {
            w.fails.add("start");
            w.failing.set("start", new GitHubFailed({ reason: "502 Bad Gateway" }));
          }
          const why = how === "fails" ? "502 Bad Gateway" : how.why;
          const r = yield* store.startReview(
            pr as PrNumber,
            HEAD,
            "main",
            Option.none(),
            Option.none(),
            T0,
          );
          let now = T0;
          for (let i = 1; i < ATTEMPTS; i++) {
            expect((yield* startedRun(w, store, now)).kind, why).toBe("retried");
            const back = Option.getOrThrow(yield* store.review(r.id));
            expect([back.status, back.attempts, back.error], why).toEqual([
              "pending",
              i,
              Option.some(why),
            ]);
            now += RETRY_AFTER_MS;
          }
          expect(yield* startedRun(w, store, now), why).toMatchObject({
            kind: "unreviewed",
            unreviewed: { why, refused: false },
          });
        }
      }).pipe(Effect.provide(stores)),
  );

  it.effect("at capacity: waits for the sandbox, no attempt spent, however long", () =>
    Effect.gen(function* () {
      const w = world({ started: { kind: "at capacity", why: "the sandbox is at capacity" } });
      const { store, r } = yield* started();
      let now = T0;
      for (let i = 0; i < ATTEMPTS + 2; i++) {
        expect((yield* startedRun(w, store, now)).kind).toBe("waiting");
        const back = Option.getOrThrow(yield* store.review(r.id));
        expect([back.status, back.attempts, back.error]).toEqual(["pending", 0, Option.none()]);
        // Not taken again before its minute is over.
        expect((yield* startedRun(w, store, now + RETRY_AFTER_MS - 1)).kind).toBe("none");
        now += RETRY_AFTER_MS;
      }
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "not yet: waits, no attempt spent, while its run could be in flight; past that, ends failed, told once",
    () =>
      Effect.gen(function* () {
        const why = "the sandbox's answer to the start was lost";
        const w = world({ started: { kind: "not yet", why } });
        const { store, r } = yield* started();
        // The first claim's attempt recorded as sent, at T0.
        const deps = yield* w.deps(store);
        const t = yield* deps.take(T0);
        if (t.kind !== "ready") throw new Error(t.kind);
        yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: t.review.claim }, T0);
        const p = yield* deps.prepare(t, T0);
        if (p.kind !== "asking") throw new Error(p.kind);
        expect((yield* deps.start(p, T0)).kind).toBe("waiting");
        // Up to its run's time and the runner's stale window past the record: still waiting.
        let now = T0 + RETRY_AFTER_MS;
        for (; now < T0 + NOT_YET_FOR_MS; now += 5 * RETRY_AFTER_MS)
          expect((yield* startedRun(w, store, now)).kind).toBe("waiting");
        expect(Option.getOrThrow(yield* store.review(r.id)).attempts).toBe(0);
        const logs: Array<string> = [];
        const ended = yield* startedRun(w, store, T0 + NOT_YET_FOR_MS).pipe(
          Effect.provide(
            Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
          ),
        );
        expect(ended.kind).toBe("failed");
        const done = Option.getOrThrow(yield* store.review(r.id));
        expect([done.status, done.error, done.summary]).toEqual([
          "failed",
          Option.some(why),
          NOT_TOLD,
        ]);
        const warned = logs.filter((l) => l.includes("level=WARN"));
        expect(warned).toHaveLength(1);
        expect(warned[0]).toContain(`review=${r.id}`);
        expect(warned[0]).toContain(`attempt=${t.review.claim}`);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("its claim lost before it could retry or wait: says so, nothing written", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      for (const [pr, answer] of [
        [80, { kind: "for now", why: "the sandbox could not read the PR from GitHub" }],
        [81, { kind: "at capacity", why: "the sandbox is at capacity" }],
        [82, { kind: "lost", why: "the claim is over" }],
      ] as const) {
        const w = world({ started: answer });
        const r = yield* store.startReview(
          pr as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const deps = yield* w.deps(store);
        const t = yield* deps.take(T0);
        if (t.kind !== "ready") throw new Error(t.kind);
        const p = yield* deps.prepare(t, T0);
        if (p.kind !== "asking") throw new Error(p.kind);
        // Another took it meanwhile: this worker's claim is over.
        yield* store.staleReview(r.id, t.review.claim, T0);
        expect((yield* deps.start(p, T0)).kind, answer.kind).toBe("lost");
        const now = Option.getOrThrow(yield* store.review(r.id));
        expect([now.status, now.attempts], answer.kind).toEqual(["stale", 0]);
      }
    }).pipe(Effect.provide(stores)),
  );

  /** A review whose first claim's attempt was recorded at T0, and the start that answers not yet. */
  const notYetPast = (w: ReturnType<typeof world>, pr: number) =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const r = yield* store.startReview(
        pr as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const deps = yield* w.deps(store);
      const t = yield* deps.take(T0);
      if (t.kind !== "ready") throw new Error(t.kind);
      yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: t.review.claim }, T0);
      const p = yield* deps.prepare(t, T0);
      if (p.kind !== "asking") throw new Error(p.kind);
      expect((yield* deps.start(p, T0)).kind).toBe("waiting");
      return { store, r, deps };
    });

  it.effect("not yet: its window runs from the review's own attempts, never an answer's", () =>
    Effect.gen(function* () {
      const why = "the sandbox's answer to the start was lost";
      const w = world({ started: { kind: "not yet", why } });
      const { store, r } = yield* notYetPast(w, 90);
      // An answer's attempt recorded since: it does not extend the review's run's window.
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (?, 'answer', 'q1', 1, ?)",
        r.id,
        T0 + NOT_YET_FOR_MS - 1,
      );
      expect((yield* startedRun(w, store, T0 + NOT_YET_FOR_MS)).kind).toBe("failed");
    }).pipe(Effect.provide(stores)),
  );

  it.effect("not yet past its window, its claim lost: says so, told nothing, nothing ended", () =>
    Effect.gen(function* () {
      const why = "the sandbox's answer to the start was lost";
      const w = world({ started: { kind: "not yet", why } });
      const { store, r } = yield* notYetPast(w, 91);
      const deps = yield* w.deps(store);
      const t = yield* deps.take(T0 + NOT_YET_FOR_MS);
      if (t.kind !== "ready") throw new Error(t.kind);
      const p = yield* deps.prepare(t, T0 + NOT_YET_FOR_MS);
      if (p.kind !== "asking") throw new Error(p.kind);
      // Another took it meanwhile.
      yield* store.staleReview(r.id, t.review.claim, T0 + NOT_YET_FOR_MS);
      const logs: Array<string> = [];
      const ended = yield* deps
        .start(p, T0 + NOT_YET_FOR_MS)
        .pipe(
          Effect.provide(
            Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
          ),
        );
      expect(ended.kind).toBe("lost");
      expect(logs.filter((l) => l.includes("level=WARN"))).toEqual([]);
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("stale");
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a read that failed as its claim ended: says so, its retry or its end writing nothing",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const w = world();
        w.fails.add("pull");
        const r = yield* store.startReview(
          92 as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        // The claim ended while the read was in flight: the store's writes under it do nothing.
        const fenced = {
          ...store,
          retryReview: () => Effect.succeed(false),
          finishReview: () => Effect.succeed(false),
        };
        expect((yield* (yield* w.deps(fenced)).take(T0)).kind).toBe("lost");
        // Out of attempts: the failed end writes nothing either.
        yield* exec(
          "UPDATE reviews SET status = 'pending', attempts = ? WHERE id = ?",
          ATTEMPTS - 1,
          r.id,
        );
        expect((yield* (yield* w.deps(fenced)).take(T0 + 1)).kind).toBe("lost");
        expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("running");
      }).pipe(Effect.provide(stores)),
  );
});
