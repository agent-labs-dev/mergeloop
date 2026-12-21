// The review worker's conclusion (`Conclusion.ts`), over the real store: each end due, and the
// worker's own, concluded through `concludeSaying` after the PR is read again. Each test of a
// conclusion ends with what `seen` reads (the review's row, its end due, its post owed and the
// PR's activity) and the reads it made, in order; the one test of `outputOf` alone runs none.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review, ReviewSettings } from "@mergeloop/core";
import {
  GitHubBudgetExceeded,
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
import {
  conclusion,
  END_DUE_MS,
  END_RETRY_MS,
  limitHeld,
  outputOf,
  pass,
  UNREADABLE,
  unconcluded,
} from "../src/Conclusion.ts";
import { heldLine } from "../src/Decide.ts";
import { type DeliveredEnd, keptOf } from "../src/Deliveries.ts";
import type { ReplyOutcome } from "../src/Replies.ts";
import type { PostOutcome } from "../src/Sending.ts";
import { nextPass, type PassAnswer } from "../src/Wake.ts";
import {
  HELD,
  HELD_BY_BUDGET,
  HELD_FOR_MS,
  LIMIT_UNTOLD_MS,
  type StartAnswer,
  type Taken,
  type WorkerDeps,
  worker,
} from "../src/Worker.ts";

/** A pass that did nothing: what a later pass answers with nothing left to it. */
const idle = {
  due: [],
  posts: [],
  replies: [],
  limited: undefined,
  ran: { kind: "none" },
  own: undefined,
} as unknown as PassAnswer;

/** A pass's posts where none is owed. */
const NO_POSTS = () => Effect.succeed<ReadonlyArray<PostOutcome>>([]);

const stores = Store.layer.pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  // The wake's request counter, fresh for each test.
  Layer.merge(Layer.sync(RequestCount, () => ({ count: 0 }))),
);

/** The work before a unit in the wake: `n` requests already sent. */
const spentBy = (n: number) =>
  RequestCount.use((c) =>
    Effect.sync(() => {
      c.count = n;
    }),
  );
const T0 = 1_000_000;
const LEASE = 600_000;
const PR = 7 as PrNumber;
const HEAD = "h".repeat(40);
const BARS = ReviewSettings.DEFAULT_SETTINGS;
const RAN_OUT: Review.RanOut = {
  limit: "time",
  budget: {
    provider: "anthropic",
    model: "opus",
    effort: "high",
    depth: "standard",
    timeout_secs: 900,
    max_turns: 101,
  },
};

const finding = (id: string, lean: "fine" | "change", evidence = false) =>
  Schema.decodeUnknownSync(Review.Finding)({
    id,
    kind: "other",
    title: "The loop never ends",
    file: "a.rs",
    line: 3,
    confidence: 95,
    lean,
    finding: "f",
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "s",
    ...(evidence ? { evidence: { command: "cargo test", failed: true } } : {}),
  });

const exec = (q: string, ...p: ReadonlyArray<string | number>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Record<string, unknown>>(q, p));

/**
 * GitHub as the conclusion reads it, each read logged with what it was asked, failing with
 * `fails`'s error while it names it; the activity line keyed by the review and its claim.
 */
/** One request sent, as GitHub's client counts it on the wake's counter. */
const counted = RequestCount.use((c) =>
  Effect.sync(() => {
    c.count++;
  }),
);

const world = (o: { head?: string; fork?: boolean; requested?: boolean; trunk?: string } = {}) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const repo = yield* Store.RepoStore;
    const reads: Array<string> = [];
    const fails = new Map<string, unknown>();
    const read = <A>(name: string, a: A) =>
      Effect.suspend(() => {
        reads.push(name);
        return fails.has(name) ? Effect.fail(fails.get(name)) : Effect.as(counted, a);
      });
    const pull = (pr: PrNumber) =>
      read(`pull ${pr}`, {
        head: o.head ?? HEAD,
        fork: o.fork ?? false,
        base: "main",
        trunk: o.trunk ?? "main",
        private: false,
        changedFiles: 1,
      });
    const told = (pr: PrNumber) =>
      read(
        `told ${pr}`,
        o.requested === false
          ? ({ requested: false } as const)
          : ({ requested: true, settings: defaultSettings(), bars: BARS } as const),
      );
    const c = conclusion({
      store,
      pull: (pr) =>
        Effect.suspend(() => (fails.has("pull") ? read("pull", undefined as never) : pull(pr))),
      told: (pr) =>
        Effect.suspend(() => (fails.has("told") ? read("told", undefined as never) : told(pr))),
      asked: (pr, _now, findings) =>
        read(
          fails.has("asked")
            ? "asked"
            : `asked ${pr} ${findings.map((f) => f.finding.id).join(",")}`,
          ["mona"],
        ),
      concluded: (r, by, end, said, now) =>
        Store.concludeSaying(store, repo)(r.id, by, end, now, said),
    });
    return { store, c, reads, fails, pull, told };
  });

/** A review of `head` on `pr`, its run asked against `trunk`, delivered as `ended`, its end due. */
const due = (
  ended: DeliveredEnd | string,
  pr: PrNumber = PR,
  o: { head?: string; at?: number; trunk?: string } = {},
) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const head = o.head ?? HEAD;
    const r = yield* store.startReview(
      pr,
      head,
      o.trunk ?? "main",
      Option.none(),
      Option.none(),
      T0,
    );
    const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
    expect(c.id).toBe(r.id);
    const at = { review: r.id, kind: "review", attempt: c.claim } as const;
    yield* store.attemptAwaited(at, T0);
    const kept = typeof ended === "string" ? ended : keptOf(ended, o.trunk ?? "main", null, []);
    expect(
      yield* store.attemptDelivered(at, head, kept, { kind: "conclude" }, o.at ?? T0 + 1),
    ).toBe("due");
    return c;
  });

/** The review's row, its end due, its post owed, and its PR's activity. */
const seen = (id: number) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const repo = yield* Store.RepoStore;
    const r = Option.getOrThrow(yield* store.review(id));
    const [row] = yield* exec("SELECT post_due, updated_at FROM reviews WHERE id = ?", id);
    const events = yield* repo.events(Option.some(r.number), 10);
    return {
      status: r.status,
      error: Option.getOrNull(r.error),
      summary: r.summary,
      ranOut: Option.isSome(r.ranOut),
      refused: r.refused,
      asked: r.asked,
      attempts: r.attempts,
      at: row?.updated_at,
      due: Option.isSome(yield* store.deliveryDue(id)),
      post: row?.post_due,
      activity: events.map((e) => `${e.kind}: ${e.message}`).reverse(),
    };
  });

/** A review as it stands untouched: running, nothing ended, its end due. */
const untouched = (attempts = 0) => ({
  status: "running",
  error: null,
  summary: "",
  ranOut: false,
  refused: false,
  asked: [],
  attempts,
  at: T0,
  due: true,
  post: 0,
  activity: [],
});

const reviewed = (findings: ReadonlyArray<Review.Finding> = []): DeliveredEnd => ({
  kind: "reviewed",
  output: { summary: "it reads well", findings },
});

describe("an end due whose reads keep failing", () => {
  /** The end due's next time, as its row keeps it: none for at once. */
  const nextAt = Effect.map(
    exec("SELECT conclusion_next_at AS at FROM review_attempts WHERE conclusion_due = 1"),
    (rows) => Option.fromNullishOr((rows as ReadonlyArray<{ at: number | null }>)[0]?.at),
  );

  it.effect(
    "is tried again a minute on, each wait double the one before, however late the pass",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const w = yield* world();
        w.fails.set("pull", new Error("pull unavailable"));
        const r = yield* due(reviewed());
        // Never tried: due at once.
        expect(yield* nextAt).toEqual(Option.none());
        expect((yield* w.c.concludeDue(T0 + 2))[0]?.kind).toBe("left due");
        expect(yield* nextAt).toEqual(Option.some(T0 + 2 + END_RETRY_MS));
        // Not due before its time: no pass reads it.
        expect(yield* w.c.concludeDue(T0 + 1 + END_RETRY_MS)).toEqual([]);
        expect(yield* store.endsDue(T0 + 1 + END_RETRY_MS)).toEqual([]);
        // A pass five minutes late: the wait after it is two minutes from it, all the same.
        const late = T0 + 2 + END_RETRY_MS + 5 * END_RETRY_MS;
        expect((yield* w.c.concludeDue(late))[0]?.kind).toBe("left due");
        expect(yield* nextAt).toEqual(Option.some(late + 2 * END_RETRY_MS));
        expect((yield* w.c.concludeDue(late + 2 * END_RETRY_MS))[0]?.kind).toBe("left due");
        expect(yield* nextAt).toEqual(Option.some(late + 2 * END_RETRY_MS + 4 * END_RETRY_MS));
        expect(w.reads).toEqual(["pull", "pull", "pull"]);
        expect(yield* seen(r.id)).toEqual(untouched());
      }).pipe(Effect.provide(stores)),
  );

  it.effect("a limit is no failed try: it stops the pass, its schedule as it was", () =>
    Effect.gen(function* () {
      const w = yield* world();
      w.fails.set("pull", new Error("pull unavailable"));
      yield* due(reviewed());
      yield* w.c.concludeDue(T0 + 2);
      w.fails.set("pull", new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + 900_000) }));
      expect((yield* w.c.concludeDue(T0 + 2 + END_RETRY_MS))[0]?.kind).toBe("limited");
      // Due as it was: a minute after its failed try, the limit's pause the wake's own.
      expect(yield* nextAt).toEqual(Option.some(T0 + 2 + END_RETRY_MS));
      w.fails.set("pull", new Error("pull unavailable"));
      yield* w.c.concludeDue(T0 + 3 + END_RETRY_MS);
      // The next failed try waits two minutes: the limit counted for none.
      expect(yield* nextAt).toEqual(Option.some(T0 + 3 + 3 * END_RETRY_MS));
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is tried at its bound a last time, then ends failed saying what is known", () =>
    Effect.gen(function* () {
      const w = yield* world();
      w.fails.set("pull", new Error("pull unavailable"));
      // Due at T0 + 1: its bound a day on.
      const r = yield* due(reviewed());
      const bound = T0 + 1 + END_DUE_MS;
      // Its first try half a minute before the bound: its next is at the bound, not a minute on.
      expect((yield* w.c.concludeDue(bound - 30_000))[0]?.kind).toBe("left due");
      expect(yield* nextAt).toEqual(Option.some(bound));
      expect(yield* w.c.concludeDue(bound - 1)).toEqual([]);
      w.fails.set("pull", new Error("still unavailable"));
      expect(yield* w.c.concludeDue(bound)).toEqual([
        { kind: "concluded", review: r.id, status: "failed" },
      ]);
      const why = unconcluded("still unavailable");
      expect(yield* seen(r.id)).toMatchObject({
        status: "failed",
        error: why,
        asked: [],
        due: false,
        post: 1,
        activity: [`review-failed: ${why}`],
      });
      // The last try was a real one: the PR read, then nothing more.
      expect(w.reads).toEqual(["pull", "pull"]);
      expect(why).toBe(
        "The run finished, but its review could not be concluded: GitHub could not be read for 24 hours. The last failure: still unavailable",
      );
    }).pipe(Effect.provide(stores)),
  );

  it.effect("limited at every try: nothing kept before its bound, at it ended failed", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const w = yield* world();
      const r = yield* due(reviewed());
      const bound = T0 + 1 + END_DUE_MS;
      const limited = (now: number) => {
        w.fails.set("pull", new GitHubRateLimited({ until: DateTime.makeUnsafe(now + 1) }));
        return w.c.concludeDue(now);
      };
      for (const now of [T0 + 2, T0 + 3_600_000, bound - 1]) {
        expect((yield* limited(now))[0]?.kind, `${now}`).toBe("limited");
        // A limit is no failed try: nothing of the end's schedule is kept.
        const [row] = yield* exec(
          "SELECT conclusion_wait, conclusion_next_at FROM review_attempts WHERE review = ?",
          r.id,
        );
        expect(row, `${now}`).toEqual({ conclusion_wait: null, conclusion_next_at: null });
      }
      // The limit still told, for the pass to stop on.
      expect(yield* limited(bound)).toEqual([
        { kind: "concluded", review: r.id, status: "failed", limited: Option.some(bound + 1) },
      ]);
      const why = limitHeld(true);
      expect(why).toBe(
        "The run finished, but its review could not be concluded: GitHub's rate limits held it for 24 hours.",
      );
      // The conclusion's end, as `concludeReview` takes one: its post owed.
      expect(yield* seen(r.id)).toMatchObject({
        status: "failed",
        error: why,
        asked: [],
        due: false,
        post: 1,
        activity: [`review-failed: ${why}`],
      });
      // Each try read the PR, met the limit, and read nothing more.
      expect(w.reads).toEqual(["pull", "pull", "pull", "pull"]);
      // Nothing left for a later pass: no time, and none at once.
      const stored = yield* store.dueAt(LEASE);
      expect(stored).toEqual(Option.none());
      expect(yield* store.endsDue(bound + END_DUE_MS)).toEqual([]);
      expect(nextPass(idle, stored, bound)).toEqual({ kind: "none" });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "the request budget spent at every try for a day: kept before its bound, at it ended failed saying MergeLoop's own budget held it",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        const r = yield* due(reviewed());
        const bound = T0 + 1 + END_DUE_MS;
        // Met after the PR is read: a request of its own sent in the wake.
        w.fails.set("told", new GitHubBudgetExceeded(400));
        for (const now of [T0 + 2, bound - 1]) {
          expect(yield* w.c.concludeDue(now), `${now}`).toEqual([
            { kind: "limited", review: r.id, until: Option.none() },
          ]);
          expect(yield* seen(r.id), `${now}`).toMatchObject({ due: true, post: 0, activity: [] });
        }
        // A wake of its own: begun on a fresh budget.
        yield* spentBy(0);
        expect(yield* w.c.concludeDue(bound)).toEqual([
          { kind: "concluded", review: r.id, status: "failed", limited: Option.none() },
        ]);
        const why = limitHeld(true, "budget");
        expect(why).toBe(
          "The run finished, but its review could not be concluded: MergeLoop's own request budget for one wake held it for 24 hours.",
        );
        expect(yield* seen(r.id)).toMatchObject({
          status: "failed",
          error: why,
          post: 1,
          activity: [`review-failed: ${why}`],
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "begun after the wake's earlier work, its budget met past its day: not ended until twice its day",
    () =>
      Effect.gen(function* () {
        const bound = T0 + 1 + END_DUE_MS;
        // Its first request already past the budget (a token's mint took the last), or one of
        // its own sent first: begun at 399 either way.
        for (const fails of ["pull", "told"] as const)
          yield* Effect.gen(function* () {
            const w = yield* world();
            const r = yield* due(reviewed());
            w.fails.set(fails, new GitHubBudgetExceeded(400));
            for (const now of [bound, bound + END_DUE_MS - 1]) {
              yield* spentBy(399);
              expect(yield* w.c.concludeDue(now), `${fails} ${now}`).toEqual([
                { kind: "limited", review: r.id, until: Option.none() },
              ]);
            }
            expect(yield* seen(r.id), fails).toMatchObject({ due: true, post: 0, activity: [] });
            // Twice its day: ended, the budget's line, whatever was spent before it.
            yield* spentBy(399);
            expect(yield* w.c.concludeDue(bound + END_DUE_MS), fails).toEqual([
              { kind: "concluded", review: r.id, status: "failed", limited: Option.none() },
            ]);
            expect((yield* seen(r.id)).error, fails).toBe(limitHeld(true, "budget"));
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "two ends due in one wake, the first concluded, the second past its day meeting the budget: the second spared",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        const first = yield* due(reviewed());
        const second = yield* due(reviewed(), 8 as PrNumber);
        w.fails.set("pull 8", new GitHubBudgetExceeded(400));
        yield* spentBy(0);
        const out = yield* w.c.concludeDue(T0 + 1 + END_DUE_MS);
        expect(out.map((o) => [o.kind, o.review])).toEqual([
          ["concluded", first.id],
          ["limited", second.id],
        ]);
        expect(yield* seen(second.id)).toMatchObject({ due: true, post: 0, activity: [] });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("begun on a fresh budget, met past its day: ended, its wake its own", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* due(reviewed());
      w.fails.set("pull", new GitHubBudgetExceeded(400));
      expect(yield* w.c.concludeDue(T0 + 1 + END_DUE_MS)).toEqual([
        { kind: "concluded", review: r.id, status: "failed", limited: Option.none() },
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("GitHub's limit, then the budget at the bound: the line names the last try's", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* due(reviewed());
      const bound = T0 + 1 + END_DUE_MS;
      w.fails.set("pull", new GitHubRateLimited({ until: DateTime.makeUnsafe(bound) }));
      expect((yield* w.c.concludeDue(bound - 1))[0]?.kind).toBe("limited");
      w.fails.delete("pull");
      w.fails.set("told", new GitHubBudgetExceeded(400));
      yield* w.c.concludeDue(bound);
      expect((yield* seen(r.id)).error).toBe(limitHeld(true, "budget"));
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a try at its bound that reads concludes it as any other", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* due(reviewed());
      expect((yield* w.c.concludeDue(T0 + 1 + END_DUE_MS))[0]).toEqual({
        kind: "concluded",
        review: r.id,
        status: "approved",
      });
    }).pipe(Effect.provide(stores)),
  );
});

describe("an end due, concluded", () => {
  it.effect("is judged by the bars: approved, said, its post owed, at the conclusion's time", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* due(reviewed());
      expect(yield* w.c.concludeDue(T0 + 2)).toEqual([
        { kind: "concluded", review: r.id, status: "approved" },
      ]);
      expect(w.reads).toEqual(["pull 7", "told 7"]);
      expect(yield* seen(r.id)).toEqual({
        status: "approved",
        error: null,
        summary: "it reads well",
        ranOut: false,
        refused: false,
        asked: [],
        attempts: 0,
        at: T0 + 2,
        due: false,
        post: 1,
        activity: ["review-approved: cleared 0 things alone"],
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("ends failed with the limit it reached, asking a human about none", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* due({ kind: "ranOut", ranOut: RAN_OUT, why: "ran out of time" });
      expect(yield* w.c.concludeDue(T0 + 2)).toEqual([
        { kind: "concluded", review: r.id, status: "failed" },
      ]);
      expect(w.reads).toEqual(["pull 7", "told 7", "asked 7 "]);
      expect(yield* seen(r.id)).toEqual({
        status: "failed",
        error: "ran out of time",
        summary: "",
        ranOut: true,
        refused: false,
        asked: ["mona"],
        attempts: 0,
        at: T0 + 2,
        due: false,
        post: 1,
        activity: ["review-failed: ran out of time"],
      });
    }).pipe(Effect.provide(stores)),
  );

  for (const [kind, why] of [
    ["failed", "the job did not run: lost"],
    ["unavailable", "the provider would not run the agent"],
  ] as const)
    it.effect(`ends failed with a run's ${kind} end past its attempts, as it said`, () =>
      Effect.gen(function* () {
        const w = yield* world();
        const r = yield* due({ kind, why });
        expect((yield* w.c.concludeDue(T0 + 2))[0]).toEqual({
          kind: "concluded",
          review: r.id,
          status: "failed",
        });
        expect(w.reads).toEqual(["pull 7", "told 7", "asked 7 "]);
        expect(yield* seen(r.id)).toMatchObject({
          status: "failed",
          error: why,
          ranOut: false,
          due: false,
          post: 1,
          activity: [`review-failed: ${why}`],
        });
      }).pipe(Effect.provide(stores)),
    );

  it.effect(
    "settles what an earlier review held the PR for, and leaves one with nothing to settle",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        const store = yield* Store.ReviewStore;
        /** An earlier head's review, ended `changes` with `findings`, at `at`. */
        const earlier = (head: string, findings: ReadonlyArray<Review.Finding>, at: number) =>
          Effect.gen(function* () {
            const e = yield* store.startReview(PR, head, "main", Option.none(), Option.none(), at);
            const ec = Option.getOrThrow(yield* store.claimReview(LEASE, at));
            yield* store.finishReview(
              e.id,
              ec.claim,
              {
                status: "changes",
                error: Option.none(),
                refused: false,
                ranOut: Option.none(),
                summary: "",
                findings: Review.judge(BARS, findings).map((j) => ({
                  ...j,
                  sent_back: true,
                  asked: false,
                })),
                asked: [],
              },
              at,
            );
            return e;
          });
        const held = yield* earlier("e".repeat(40), [finding("e1", "change")], T0 - 9);
        const other = yield* earlier("o".repeat(40), [], T0 - 8);
        // This head raises e1 again as fine: fixed. The other earlier review has nothing to settle.
        const r = yield* due(reviewed([finding("n1", "fine")]));
        expect((yield* w.c.concludeDue(T0 + 2))[0]).toEqual({
          kind: "concluded",
          review: r.id,
          status: "approved",
        });
        expect(
          Option.getOrThrow(yield* store.review(held.id)).findings.map((f) => f.outcome),
        ).toEqual([Option.some("fixed")]);
        expect(w.reads).toEqual(["pull 7", "told 7"]);
        expect((yield* seen(held.id)).at).toBe(T0 + 2);
        expect((yield* seen(other.id)).at).toBe(T0 - 8);
        expect((yield* seen(r.id)).activity).toEqual(["review-approved: cleared 1 things alone"]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "sends a finding back, asking no one; once the author had their rounds, asks a human about it",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const w = yield* world();
        const failing = finding("n1", "change", true);
        const first = yield* due(reviewed([failing]), 41 as PrNumber);
        expect((yield* w.c.concludeDue(T0 + 2))[0]).toEqual({
          kind: "concluded",
          review: first.id,
          status: "changes",
        });
        expect(w.reads).toEqual(["pull 41", "told 41"]);
        expect(yield* seen(first.id)).toMatchObject({
          status: "changes",
          asked: [],
          post: 1,
          activity: ["review-sent-back: sent 1 of 1 things back to the author"],
        });
        // Three earlier rounds sent back, none answered: the same finding now asks a human.
        for (const [i, head] of ["1", "2", "3"].entries()) {
          const e = yield* store.startReview(
            42 as PrNumber,
            head.repeat(40),
            "main",
            Option.none(),
            Option.none(),
            T0 - 10 + i,
          );
          const ec = Option.getOrThrow(yield* store.claimReview(LEASE, T0 - 10 + i));
          yield* store.finishReview(
            e.id,
            ec.claim,
            {
              status: "changes",
              error: Option.none(),
              refused: false,
              ranOut: Option.none(),
              summary: "",
              findings: Review.judge(BARS, [failing]),
              asked: [],
            },
            T0 - 10 + i,
          );
        }
        w.reads.length = 0;
        const r = yield* due(reviewed([failing]), 42 as PrNumber);
        expect((yield* w.c.concludeDue(T0 + 3))[0]).toEqual({
          kind: "concluded",
          review: r.id,
          status: "asks",
        });
        expect(w.reads).toEqual(["pull 42", "told 42", "asked 42 n1"]);
        expect(yield* seen(r.id)).toMatchObject({
          status: "asks",
          asked: ["mona"],
          post: 1,
          activity: ["review-asks: asks a human about 1 of 1 things"],
        });
      }).pipe(Effect.provide(stores)),
  );

  for (const [label, o, reads] of [
    ["its PR was pushed to", { head: "x".repeat(40) }, ["pull 11"]],
    ["its PR is no longer told to merge", { requested: false }, ["pull 11", "told 11"]],
    ["its PR now merges into another trunk than its run read", { trunk: "release" }, ["pull 11"]],
  ] as const)
    it.effect(`drops the review as stale where ${label}: nothing said, no post owed`, () =>
      Effect.gen(function* () {
        const w = yield* world(o);
        const r = yield* due(reviewed(), 11 as PrNumber);
        expect(yield* w.c.concludeDue(T0 + 2)).toEqual([{ kind: "stale", review: r.id }]);
        expect(w.reads).toEqual(reads);
        expect(yield* seen(r.id)).toMatchObject({
          status: "stale",
          at: T0 + 2,
          due: false,
          post: 0,
          activity: [],
        });
      }).pipe(Effect.provide(stores)),
    );

  // A review is of the PR on the branch it merges into: one made for another than the PR merges
  // into now is dropped as stale, whatever its run read; one from before the branch was kept is not.
  it.effect(
    "drops the review as stale where its PR merges into another branch than it was made for",
    () =>
      Effect.gen(function* () {
        const w = yield* world({ trunk: "release" });
        // Its delivery unreadable: the branch it was made for alone says it moved.
        const r = yield* due('{"something":"else"}', 11 as PrNumber);
        expect(yield* w.c.concludeDue(T0 + 2)).toEqual([{ kind: "stale", review: r.id }]);
        expect(w.reads).toEqual(["pull 11"]);
        expect(yield* seen(r.id)).toMatchObject({ status: "stale", post: 0, activity: [] });
        const before = yield* world({ trunk: "release" });
        const old = yield* due('{"something":"else"}', 12 as PrNumber);
        yield* exec("UPDATE reviews SET trunk = NULL WHERE id = ?", old.id);
        expect((yield* before.c.concludeDue(T0 + 2))[0]).toMatchObject({ kind: "concluded" });
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "drops the review as stale where GitHub has no such PR; any other not-found is a failed read",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        const r = yield* due(reviewed());
        w.fails.set("pull", new GitHubNotFound({ what: "ref heads/main" }));
        expect(yield* w.c.concludeDue(T0 + 2)).toEqual([
          { kind: "left due", review: r.id, why: "not found: ref heads/main" },
        ]);
        expect(yield* seen(r.id)).toEqual(untouched());
        w.fails.set("pull", new GitHubNotFound({ what: "pull 8", pr: 8 }));
        // Each pass once its end's wait is over: a minute, then two.
        expect((yield* w.c.concludeDue(T0 + 2 + END_RETRY_MS))[0]?.kind).toBe("left due");
        w.fails.set("pull", new GitHubNotFound({ what: "pull 7", pr: 7 }));
        expect(yield* w.c.concludeDue(T0 + 2 + 3 * END_RETRY_MS)).toEqual([
          { kind: "stale", review: r.id },
        ]);
        // One read of the PR each pass, and none further.
        expect(w.reads).toEqual(["pull", "pull", "pull"]);
        expect(yield* seen(r.id)).toMatchObject({
          status: "stale",
          due: false,
          post: 0,
          activity: [],
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("does not take a fork's lagging head for a push", () =>
    Effect.gen(function* () {
      const w = yield* world({ head: "x".repeat(40), fork: true });
      const r = yield* due(reviewed());
      expect((yield* w.c.concludeDue(T0 + 2))[0]).toEqual({
        kind: "concluded",
        review: r.id,
        status: "approved",
      });
      expect(w.reads).toEqual(["pull 7", "told 7"]);
      expect(yield* seen(r.id)).toMatchObject({ status: "approved", due: false, post: 1 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "differs from the Rust on purpose: a read that fails leaves the end due, saying why, no attempt spent",
    () =>
      Effect.gen(function* () {
        // The Rust took a failed read in its conclusion as an error outside the PR: an attempt
        // spent, the run made again. Here the run's result is kept, and read again next pass.
        const r = yield* due({ kind: "ranOut", ranOut: RAN_OUT, why: "ran out of time" });
        // Each pass once its end's wait is over: a minute, then two, then four.
        let at = T0 + 2;
        let wait = END_RETRY_MS;
        for (const [failing, reads] of [
          ["pull", ["pull"]],
          ["told", ["pull 7", "told"]],
          ["asked", ["pull 7", "told 7", "asked"]],
        ] as const) {
          const w = yield* world();
          w.fails.set(failing, new Error(`${failing} unavailable`));
          const now = at;
          at += wait;
          wait *= 2;
          expect(yield* w.c.concludeDue(now), failing).toEqual([
            { kind: "left due", review: r.id, why: `${failing} unavailable` },
          ]);
          expect(w.reads, failing).toEqual(reads);
          expect(yield* seen(r.id), failing).toEqual(untouched());
        }
        const w = yield* world();
        expect((yield* w.c.concludeDue(at))[0]).toMatchObject({ kind: "concluded" });
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "ends one whose kept delivery it cannot read as failed, saying so, and warns once",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        const r = yield* due('{"something":"else"}');
        const logs: Array<string> = [];
        const out = yield* w.c
          .concludeDue(T0 + 2)
          .pipe(
            Effect.provide(
              Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
            ),
          );
        expect(out[0]).toEqual({ kind: "concluded", review: r.id, status: "failed" });
        expect(w.reads).toEqual(["pull 7", "told 7", "asked 7 "]);
        expect(yield* seen(r.id)).toMatchObject({
          status: "failed",
          error: UNREADABLE,
          asked: ["mona"],
          due: false,
          post: 1,
          activity: [`review-failed: ${UNREADABLE}`],
        });
        const warned = logs.filter((l) => l.includes("level=WARN"));
        expect(warned).toHaveLength(1);
        expect(warned[0]).toContain(`review=${r.id}`);
        expect(warned[0]).toContain("attempt=1");
      }).pipe(Effect.provide(stores)),
  );

  it.effect("warns of no unreadable delivery on a pass that loses it", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const w = yield* world();
      const r = yield* due('{"something":"else"}', 29 as PrNumber);
      // The store takes nothing: another pass concluded the end first.
      const losing = conclusion({
        store,
        pull: w.pull,
        told: w.told,
        asked: () => Effect.succeed(["mona"]),
        concluded: () => Effect.succeed(false),
      });
      expect(yield* losing.concludeDue(T0 + 2).pipe(Effect.provide(logged))).toEqual([
        { kind: "lost", review: r.id },
      ]);
      expect(w.reads).toEqual(["pull 29", "told 29"]);
      expect(yield* seen(r.id)).toEqual(untouched());
      expect(logs.filter((l) => l.includes("level=WARN"))).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("warns of an unreadable delivery only once its failed end is taken", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const warns = () => logs.filter((l) => l.includes("delivery kept could not be read")).length;
      // A failed read: left due, no warning.
      const failing = yield* world();
      failing.fails.set("pull", new Error("pull unavailable"));
      const r = yield* due('{"something":"else"}', 28 as PrNumber);
      expect((yield* failing.c.concludeDue(T0 + 2).pipe(Effect.provide(logged)))[0]?.kind).toBe(
        "left due",
      );
      expect(failing.reads).toEqual(["pull"]);
      // Its PR moved: stale, no warning.
      const moved = yield* world({ head: "x".repeat(40) });
      expect(
        yield* moved.c.concludeDue(T0 + 2 + END_RETRY_MS).pipe(Effect.provide(logged)),
      ).toEqual([{ kind: "stale", review: r.id }]);
      expect(moved.reads).toEqual(["pull 28"]);
      expect(yield* seen(r.id)).toMatchObject({
        status: "stale",
        due: false,
        post: 0,
        activity: [],
      });
      expect(warns()).toBe(0);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("concludes each end due, oldest first", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const a = yield* due(reviewed(), 21 as PrNumber, { at: T0 + 5 });
      const b = yield* due(reviewed(), 22 as PrNumber, { at: T0 + 3 });
      expect((yield* w.c.concludeDue(T0 + 6)).map((o) => o.review)).toEqual([b.id, a.id]);
      expect(w.reads).toEqual(["pull 22", "told 22", "pull 21", "told 21"]);
      for (const id of [a.id, b.id])
        expect(yield* seen(id)).toMatchObject({ status: "approved", due: false, post: 1 });
      expect(yield* w.c.concludeDue(T0 + 7)).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("goes on to the next end where one fails, by a read or by its write", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      const a = yield* due(reviewed(), 23 as PrNumber, { at: T0 + 1 });
      const b = yield* due(reviewed(), 24 as PrNumber, { at: T0 + 2 });
      // The first end's write fails; the second is concluded all the same.
      const w = yield* world();
      const c = conclusion({
        store,
        pull: w.pull,
        told: w.told,
        asked: () => Effect.succeed([]),
        concluded: (r, by, end, said, now) =>
          r.id === a.id
            ? Effect.fail(new Store.StoreError({ message: "the store is full" }))
            : Store.concludeSaying(store, repo)(r.id, by, end, now, said),
      });
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      expect(yield* c.concludeDue(T0 + 3).pipe(Effect.provide(logged))).toEqual([
        { kind: "left due", review: a.id, why: "the store is full" },
        { kind: "concluded", review: b.id, status: "approved" },
      ]);
      expect(w.reads).toEqual(["pull 23", "told 23", "pull 24", "told 24"]);
      expect(yield* seen(a.id)).toEqual(untouched());
      expect(yield* seen(b.id)).toMatchObject({ status: "approved", due: false, post: 1 });
      // The end left due by the store said once, naming its review.
      const warned = logs.filter((l) => l.includes("level=WARN"));
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain(`review=${a.id}`);
      expect(warned[0]).toContain("attempt=1");
      expect(warned[0]).toContain('why="the store is full"');
      // The first end's read fails; the second is concluded all the same.
      const r = yield* world();
      const x = yield* due(reviewed(), 25 as PrNumber, { at: T0 + 4 });
      const y = yield* due(reviewed(), 26 as PrNumber, { at: T0 + 5 });
      r.fails.set("pull 25", new Error("pull 25 unavailable"));
      // The end the store left due above is concluded on this pass, first, as the oldest.
      expect(yield* r.c.concludeDue(T0 + 6)).toEqual([
        { kind: "concluded", review: a.id, status: "approved" },
        { kind: "left due", review: x.id, why: "pull 25 unavailable" },
        { kind: "concluded", review: y.id, status: "approved" },
      ]);
      expect(r.reads).toEqual(["pull 23", "told 23", "pull 25", "pull 26", "told 26"]);
      expect(yield* seen(x.id)).toEqual(untouched());
      expect(yield* seen(y.id)).toMatchObject({ status: "approved", due: false, post: 1 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("reads the trunk its run was asked against as it was kept", () =>
    Effect.gen(function* () {
      // Asked against `release`, the PR still merging into it: concluded, not stale.
      const w = yield* world({ trunk: "release" });
      const r = yield* due(reviewed(), 27 as PrNumber, { trunk: "release" });
      expect(yield* w.c.concludeDue(T0 + 2)).toEqual([
        { kind: "concluded", review: r.id, status: "approved" },
      ]);
      expect(w.reads).toEqual(["pull 27", "told 27"]);
      expect(yield* seen(r.id)).toMatchObject({ status: "approved", due: false, post: 1 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "is lost where the end it read was concluded meanwhile and a newer attempt's is due",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const repo = yield* Store.RepoStore;
        // Attempts 1 and 2 sent; attempt 1 fails past its tries, its end due.
        const s0 = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
        Option.getOrThrow(yield* store.claimReview(LEASE, T0));
        const one = { review: s0.id, kind: "review", attempt: 1 } as const;
        yield* store.attemptAwaited(one, T0);
        Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
        const two = { ...one, attempt: 2 } as const;
        yield* store.attemptAwaited(two, T0 + LEASE);
        const kept = (d: DeliveredEnd) => keptOf(d, "main", null, []);
        yield* store.attemptDelivered(
          one,
          HEAD,
          kept({ kind: "failed", why: "attempt 1 lost" }),
          { kind: "conclude" },
          T0 + LEASE + 1,
        );
        // While a first pass reads the PR, another concludes attempt 1, the author retries, and
        // attempt 2 delivers its findings.
        const other = yield* world();
        const first = yield* world();
        let interleaved = false;
        const c = conclusion({
          store,
          pull: (pr) =>
            Effect.gen(function* () {
              if (!interleaved) {
                interleaved = true;
                expect((yield* other.c.concludeDue(T0 + LEASE + 2))[0]).toMatchObject({
                  kind: "concluded",
                });
                expect(yield* store.retryAuthorReview(s0.id, HEAD, "main", 5, T0 + LEASE + 3)).toBe(
                  true,
                );
                expect(
                  yield* store.attemptDelivered(
                    two,
                    HEAD,
                    kept(reviewed()),
                    { kind: "conclude" },
                    T0 + LEASE + 4,
                  ),
                ).toBe("due");
              }
              return yield* first.pull(pr);
            }),
          told: first.told,
          asked: () => Effect.succeed(["mona"]),
          concluded: (r, by, end, said, now) =>
            Store.concludeSaying(store, repo)(r.id, by, end, now, said),
        });
        // The first pass writes attempt 1's end: lost, nothing written or said.
        expect(yield* c.concludeDue(T0 + LEASE + 5)).toEqual([{ kind: "lost", review: s0.id }]);
        expect(first.reads).toEqual(["pull 7", "told 7"]);
        expect(yield* seen(s0.id)).toMatchObject({
          status: "pending",
          due: true,
          post: 0,
          activity: ["review-failed: attempt 1 lost"],
        });
        expect(Option.getOrThrow(yield* store.deliveryDue(s0.id)).attempt).toBe(2);
        // A later pass concludes attempt 2's end, for attempt 2.
        const later = yield* world();
        expect(yield* later.c.concludeDue(T0 + LEASE + 6)).toEqual([
          { kind: "concluded", review: s0.id, status: "approved" },
        ]);
        expect(later.reads).toEqual(["pull 7", "told 7"]);
        expect(yield* seen(s0.id)).toMatchObject({
          status: "approved",
          due: false,
          post: 1,
          activity: ["review-failed: attempt 1 lost", "review-approved: cleared 0 things alone"],
        });
      }).pipe(Effect.provide(stores)),
  );

  it("reads a moved head's end, never due, as unreadable", () => {
    expect(outputOf({ kind: "outdated" })).toEqual({
      kind: "unreviewed",
      why: UNREADABLE,
      ranOut: Option.none(),
    });
  });
});

describe("a rate limit, or the calls' budget spent", () => {
  for (const [label, error, until] of [
    [
      "GitHub's rate limit",
      new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + 60_000) }),
      Option.some(T0 + 60_000),
    ],
    ["the calls' budget spent", new GitHubBudgetExceeded(50), Option.none()],
  ] as const)
    it.effect(`stops the pass on ${label}: one read made, nothing taken, nothing spent`, () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const w = yield* world();
        const a = yield* due(reviewed(), 31 as PrNumber, { at: T0 + 1 });
        const b = yield* due(reviewed(), 32 as PrNumber, { at: T0 + 2 });
        // A review waiting to be taken.
        const waiting = yield* store.startReview(
          33 as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        w.fails.set("pull", error);
        const wk = worker({
          place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
          repo: "o/r",
          store,
          pull: () => Effect.die("no review is taken"),
          told: () => Effect.die("no review is taken"),
          filesChanged: () => Effect.die("no review is taken"),
          headOf: () => Effect.die("no review is taken"),
          threads: () => Effect.die("no review is taken"),
          credential: () => Effect.die("no review is taken"),
          start: () => Effect.die("no review is taken"),
          failed: () => Effect.die("no review is taken"),
        });
        const out = yield* pass(wk, w.c, NO_POSTS)(T0 + 3);
        expect(out).toEqual({
          due: [{ kind: "limited", review: a.id, until }],
          posts: [],
          replies: [],
          limited: until,
          ran: undefined,
          own: undefined,
        });
        expect(w.reads).toEqual(["pull"]);
        expect(yield* seen(a.id)).toEqual(untouched());
        expect(yield* seen(b.id)).toEqual(untouched());
        expect(Option.getOrThrow(yield* store.review(waiting.id))).toMatchObject({
          status: "pending",
          attempts: 0,
        });
      }).pipe(Effect.provide(stores)),
    );
});

describe("the worker's own end, concluded under its claim", () => {
  const refusedEnd = { why: "This PR is too large", refused: true } as const;
  /** A review claimed, no end due. */
  const claimed = (pr: PrNumber = PR) =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      yield* store.startReview(pr, HEAD, "main", Option.none(), Option.none(), T0);
      return Option.getOrThrow(yield* store.claimReview(LEASE, T0));
    });

  it.effect("ends failed, refused, a human asked, said, its post owed", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* claimed();
      expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + 1)).toEqual({
        kind: "concluded",
        review: r.id,
        status: "failed",
      });
      expect(w.reads).toEqual(["pull 7", "told 7", "asked 7 "]);
      expect(yield* seen(r.id)).toEqual({
        status: "failed",
        error: "This PR is too large",
        summary: "",
        ranOut: false,
        refused: true,
        asked: ["mona"],
        attempts: 0,
        at: T0 + 1,
        due: false,
        post: 1,
        activity: ["review-failed: This PR is too large"],
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("keeps a limit an earlier head reached, carried to this one", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* claimed();
      const carried = {
        why: "ran out of time, on an earlier head",
        refused: false,
        ranOut: RAN_OUT,
      };
      expect((yield* w.c.concludeOwn(r, carried, T0 + 1)).kind).toBe("concluded");
      expect(w.reads).toEqual(["pull 7", "told 7", "asked 7 "]);
      expect(yield* seen(r.id)).toMatchObject({
        status: "failed",
        ranOut: true,
        refused: false,
        post: 1,
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "yields to an end due, and drops nothing as stale where one is due: lost, nothing written",
    () =>
      Effect.gen(function* () {
        for (const o of [{}, { head: "x".repeat(40) }]) {
          const w = yield* world(o);
          const r = yield* due(reviewed(), (51 + ("head" in o ? 1 : 0)) as PrNumber);
          expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + 2)).toEqual({
            kind: "lost",
            review: r.id,
          });
          const pr = r.number;
          expect(w.reads).toEqual(
            "head" in o ? [`pull ${pr}`] : [`pull ${pr}`, `told ${pr}`, `asked ${pr} `],
          );
          expect(yield* seen(r.id)).toEqual(untouched());
        }
      }).pipe(Effect.provide(stores)),
  );

  it.effect("gives its claim back a minute on where a read fails, no attempt spent", () =>
    Effect.gen(function* () {
      const w = yield* world();
      w.fails.set("pull", new Error("pull unavailable"));
      const r = yield* claimed();
      expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + 1)).toEqual({
        kind: "waiting",
        review: r.id,
        why: "pull unavailable",
      });
      expect(w.reads).toEqual(["pull"]);
      expect(yield* seen(r.id)).toMatchObject({
        status: "pending",
        attempts: 0,
        post: 0,
        activity: [],
      });
      expect(yield* exec("SELECT retry_at FROM reviews WHERE id = ?", r.id)).toEqual([
        { retry_at: T0 + 1 + 60_000 },
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is lost where another worker took the review meanwhile, its claim newer", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const w = yield* world();
      w.fails.set("pull", new Error("pull unavailable"));
      const r = yield* claimed();
      // Its lease ran out: the review taken again, running under claim 2.
      const again = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
      expect([again.claim, again.status]).toEqual([2, "running"]);
      expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + LEASE + 1)).toEqual({
        kind: "lost",
        review: r.id,
      });
      expect(w.reads).toEqual(["pull"]);
      expect(yield* seen(r.id)).toMatchObject({ status: "running", post: 0, activity: [] });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "is lost where its claim is over though every read succeeds: the store takes nothing",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const w = yield* world();
        const r = yield* claimed();
        // Its lease ran out: the review taken again, running under claim 2, its reads all well.
        Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
        expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + LEASE + 1)).toEqual({
          kind: "lost",
          review: r.id,
        });
        expect(w.reads).toEqual(["pull 7", "told 7", "asked 7 "]);
        expect(yield* seen(r.id)).toMatchObject({
          status: "running",
          error: null,
          post: 0,
          activity: [],
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("drops it as stale where its PR merges into another branch than it was made for", () =>
    Effect.gen(function* () {
      const w = yield* world({ trunk: "release" });
      const r = yield* claimed(63 as PrNumber);
      expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + 1)).toEqual({
        kind: "stale",
        review: r.id,
      });
      expect(w.reads).toEqual(["pull 63"]);
      expect(yield* seen(r.id)).toMatchObject({ status: "stale", post: 0, activity: [] });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("drops it as stale where its PR moved, or is gone, nothing said", () =>
    Effect.gen(function* () {
      const moved = yield* world({ head: "x".repeat(40) });
      const a = yield* claimed(61 as PrNumber);
      expect(yield* moved.c.concludeOwn(a, refusedEnd, T0 + 1)).toEqual({
        kind: "stale",
        review: a.id,
      });
      expect(moved.reads).toEqual(["pull 61"]);
      expect(yield* seen(a.id)).toMatchObject({ status: "stale", post: 0, activity: [] });
      const gone = yield* world();
      gone.fails.set("pull", new GitHubNotFound({ what: "pull 62", pr: 62 }));
      const b = yield* claimed(62 as PrNumber);
      expect(yield* gone.c.concludeOwn(b, refusedEnd, T0 + 1)).toEqual({
        kind: "stale",
        review: b.id,
      });
      expect(gone.reads).toEqual(["pull"]);
      expect(yield* seen(b.id)).toMatchObject({ status: "stale", post: 0, activity: [] });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "its take begun after the wake's earlier work, the budget met a day after it began waiting: paused until twice the day",
    () =>
      Effect.gen(function* () {
        for (const fails of ["pull", "told"] as const)
          yield* Effect.gen(function* () {
            const store = yield* Store.ReviewStore;
            const w = yield* world();
            w.fails.set(fails, new GitHubBudgetExceeded(400));
            const a = yield* claimed();
            const b = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + HELD_FOR_MS));
            expect(b.id, fails).toBe(a.id);
            // The take began at 399, as the pass marked it.
            expect(yield* w.c.concludeOwn(b, refusedEnd, T0 + HELD_FOR_MS, 399), fails).toEqual({
              kind: "limited",
              review: a.id,
              until: Option.none(),
            });
            expect(yield* seen(a.id), fails).toMatchObject({ status: "pending", post: 0 });
            // Twice the day: ended, the budget's line.
            const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 2 * HELD_FOR_MS));
            expect(
              (yield* w.c.concludeOwn(c, refusedEnd, T0 + 2 * HELD_FOR_MS, 399)).kind,
              fails,
            ).toBe("concluded");
            expect((yield* seen(a.id)).error, fails).toBe(limitHeld(false, "budget"));
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "the request budget spent a day after its review began waiting to start: ended failed, saying MergeLoop's own budget held it",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const w = yield* world();
        w.fails.set("told", new GitHubBudgetExceeded(400));
        const a = yield* claimed();
        // Before the day: paused, its claim given back for the next wake's.
        expect(
          (yield* w.c.concludeOwn(a, refusedEnd, T0 + HELD_FOR_MS - LIMIT_UNTOLD_MS)).kind,
        ).toBe("limited");
        expect(yield* store.claimReview(LEASE, T0 + HELD_FOR_MS - 1)).toEqual(Option.none());
        const b = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + HELD_FOR_MS));
        expect(b.id).toBe(a.id);
        expect(yield* w.c.concludeOwn(b, refusedEnd, T0 + HELD_FOR_MS)).toEqual({
          kind: "concluded",
          review: a.id,
          status: "failed",
          limited: Option.none(),
        });
        const why = limitHeld(false, "budget");
        expect(why).toBe(
          "The automatic review could not start: MergeLoop's own request budget for one wake held it for 24 hours.",
        );
        expect(why).toBe(HELD_BY_BUDGET);
        expect(yield* seen(a.id)).toMatchObject({ status: "failed", error: why, post: 1 });
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "limited a day after its review began waiting to start: ended failed, before it paused",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const limit = (now: number) =>
          new GitHubRateLimited({ until: DateTime.makeUnsafe(now + 1) });
        // Before the day: paused, as any limited end.
        const before = yield* world();
        before.fails.set("pull", limit(T0 + HELD_FOR_MS - 1));
        const a = yield* claimed();
        expect((yield* before.c.concludeOwn(a, refusedEnd, T0 + HELD_FOR_MS - 1)).kind).toBe(
          "limited",
        );
        expect(yield* seen(a.id)).toMatchObject({ status: "pending", post: 0, activity: [] });
        // At the day: ended failed, nothing more read.
        const at = yield* world();
        at.fails.set("pull", limit(T0 + HELD_FOR_MS));
        const b = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + HELD_FOR_MS));
        expect(b.id).toBe(a.id);
        expect(yield* at.c.concludeOwn(b, refusedEnd, T0 + HELD_FOR_MS)).toEqual({
          kind: "concluded",
          review: a.id,
          status: "failed",
          limited: Option.some(T0 + HELD_FOR_MS + 1),
        });
        const why = limitHeld(false);
        expect(why).toBe(
          "The automatic review could not start: GitHub's rate limits held it for 24 hours.",
        );
        expect(why).toBe(HELD);
        expect(at.reads).toEqual(["pull"]);
        // Its PR refused for good: still so, so an author's retry stays refused as it was.
        expect(yield* seen(a.id)).toMatchObject({
          status: "failed",
          error: why,
          refused: true,
          asked: [],
          post: 1,
          activity: [`review-failed: ${why}`],
        });
        const stored = yield* store.dueAt(LEASE);
        expect(stored).toEqual(Option.none());
        expect(nextPass(idle, stored, T0 + HELD_FOR_MS)).toEqual({ kind: "none" });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("is limited by GitHub's rate limit: its claim given back, nothing spent", () =>
    Effect.gen(function* () {
      const w = yield* world();
      w.fails.set("pull", new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + 9) }));
      const r = yield* claimed();
      expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + 1)).toEqual({
        kind: "limited",
        review: r.id,
        until: Option.some(T0 + 9),
      });
      expect(w.reads).toEqual(["pull"]);
      expect(yield* seen(r.id)).toMatchObject({ status: "pending", attempts: 0, post: 0 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("gives its claim back until the limit lifts, as the worker's pause does", () =>
    Effect.gen(function* () {
      for (const [e, lifts] of [
        [new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + 300_000) }), T0 + 300_000],
        [new GitHubBudgetExceeded(100), T0 + 1 + LIMIT_UNTOLD_MS],
      ] as const)
        yield* Effect.gen(function* () {
          const store = yield* Store.ReviewStore;
          const w = yield* world();
          w.fails.set("pull", e);
          const r = yield* claimed();
          expect((yield* w.c.concludeOwn(r, refusedEnd, T0 + 1)).kind).toBe("limited");
          expect(yield* store.claimReview(LEASE, lifts - 1)).toEqual(Option.none());
          expect(Option.map(yield* store.claimReview(LEASE, lifts), (c) => c.id)).toEqual(
            Option.some(r.id),
          );
        }).pipe(Effect.provide(stores));
    }),
  );

  it.effect("leaves a line for each end of one review, its key moving on with its claim", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const w = yield* world();
      const r = yield* due({ kind: "failed", why: "the job did not run: lost" });
      yield* w.c.concludeDue(T0 + 2);
      // Its author retries it; the worker refuses it this time.
      expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 5, T0 + 3)).toBe(true);
      const again = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 3));
      expect((yield* w.c.concludeOwn(again, refusedEnd, T0 + 4)).kind).toBe("concluded");
      expect(w.reads).toEqual(["pull 7", "told 7", "asked 7 ", "pull 7", "told 7", "asked 7 "]);
      expect((yield* seen(r.id)).activity).toEqual([
        "review-failed: the job did not run: lost",
        "review-failed: This PR is too large",
      ]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a pass of the worker", () => {
  /** The worker over `w`'s reads; its start answering `answer`, each start logged. */
  const workerOf = (
    store: Store.ReviewStore["Service"],
    w: { readonly pull: WorkerDeps["pull"]; readonly told: WorkerDeps["told"] },
    answer: StartAnswer,
    started: Array<string>,
  ) =>
    worker({
      place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
      repo: "o/r",
      store,
      pull: w.pull,
      told: w.told,
      filesChanged: () => Effect.succeed(1),
      headOf: () => Effect.succeed("base"),
      threads: () => Effect.succeed([]),
      credential: () => Effect.succeed(Option.some({ onPlan: false })),
      start: (ask) =>
        Effect.sync(() => {
          started.push(`start ${ask.pr} ${ask.attempt}`);
          return answer;
        }),
      failed: () => Effect.die("no failed end here"),
    });

  /** The pass's posts answering `out`, the pass logged in `w`'s reads when they run. */
  const postsOf = (reads: Array<string>, out: ReadonlyArray<PostOutcome>) => (now: number) =>
    Effect.sync(() => {
      reads.push(`posts ${now}`);
      return out;
    });

  it.effect("sends the posts owed after the ends due and before the take, answering each", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const store = yield* Store.ReviewStore;
      const d = yield* due(reviewed(), 71 as PrNumber);
      const r = yield* store.startReview(
        72 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const sent: ReadonlyArray<PostOutcome> = [
        { kind: "posted", review: 90, skipped: [] },
        { kind: "superseded", review: 91 },
        { kind: "given up", review: 92, why: "the PR is gone" },
        { kind: "not owed", review: 93 },
        { kind: "left owed", review: 94, why: "502", onGitHub: false, next: T0 + 60_000 },
        { kind: "waiting", review: 95, until: T0 + 9 },
        { kind: "failed", review: 96, why: "the store is busy", next: T0 + 60_000 },
      ];
      const started: Array<string> = [];
      const out = yield* pass(
        workerOf(store, w, { kind: "started" }, started),
        w.c,
        postsOf(w.reads, sent),
      )(T0 + 2);
      expect(out).toEqual({
        due: [{ kind: "concluded", review: d.id, status: "approved" }],
        posts: sent,
        replies: [],
        limited: undefined,
        ran: expect.objectContaining({ kind: "started" }),
        own: undefined,
      });
      expect(w.reads).toEqual(["pull 71", "told 71", `posts ${T0 + 2}`, "pull 72", "told 72"]);
      expect(started).toEqual([`start 72 1`]);
      expect(r.id).toBeGreaterThan(d.id);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a limit from a post stops the pass before the take, saying when it lifts", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const store = yield* Store.ReviewStore;
      const r = yield* store.startReview(
        72 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const sent: ReadonlyArray<PostOutcome> = [
        { kind: "posted", review: 90, skipped: [] },
        { kind: "limited", review: 91, by: "github", until: Option.some(T0 + 60_000) },
      ];
      const started: Array<string> = [];
      const out = yield* pass(
        workerOf(store, w, { kind: "started" }, started),
        w.c,
        postsOf(w.reads, sent),
      )(T0 + 2);
      expect(out).toEqual({
        due: [],
        posts: sent,
        replies: [],
        limited: Option.some(T0 + 60_000),
        ran: undefined,
        own: undefined,
      });
      expect(w.reads).toEqual([`posts ${T0 + 2}`]);
      expect(started).toEqual([]);
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("pending");
      // A spent budget: limited, with no time.
      const spent = yield* pass(
        workerOf(store, w, { kind: "started" }, started),
        w.c,
        postsOf(w.reads, [{ kind: "limited", review: 91, by: "budget", until: Option.none() }]),
      )(T0 + 3);
      expect([spent.limited, spent.ran]).toEqual([Option.none(), undefined]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("replies taken after the posts and before the take; a limit there stops the take", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const store = yield* Store.ReviewStore;
      const r = yield* store.startReview(
        73 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const started: Array<string> = [];
      const heard = (out: ReadonlyArray<ReplyOutcome>) => (now: number) =>
        Effect.sync(() => {
          w.reads.push(`replies ${now}`);
          return out;
        });
      const limited: ReadonlyArray<ReplyOutcome> = [
        { kind: "answered", pr: 70 as PrNumber, status: "approved" },
        { kind: "limited", pr: 71 as PrNumber, until: Option.some(T0 + 60_000) },
      ];
      const out = yield* pass(
        workerOf(store, w, { kind: "started" }, started),
        w.c,
        postsOf(w.reads, []),
        heard(limited),
      )(T0 + 2);
      expect([out.replies, out.limited, out.ran]).toEqual([
        limited,
        Option.some(T0 + 60_000),
        undefined,
      ]);
      expect(w.reads).toEqual([`posts ${T0 + 2}`, `replies ${T0 + 2}`]);
      expect(started).toEqual([]);
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("pending");
      // Its share of the wake spent: no limit of the pass's, the take goes on.
      const spent: ReadonlyArray<ReplyOutcome> = [
        { kind: "spent", pr: 71 as PrNumber, until: T0 + 60_000 },
      ];
      const took = yield* pass(
        workerOf(store, w, { kind: "started" }, started),
        w.c,
        postsOf(w.reads, []),
        heard(spent),
      )(T0 + 3);
      expect([took.replies, took.limited, took.ran?.kind]).toEqual([spent, undefined, "started"]);
      // No limit: the take goes on, the replies answered.
      const taken: ReadonlyArray<ReplyOutcome> = [{ kind: "unanswered", pr: 70 as PrNumber }];
      const on = yield* pass(
        workerOf(store, w, { kind: "started" }, started),
        w.c,
        postsOf(w.reads, []),
        heard(taken),
      )(T0 + 4);
      expect([on.replies, on.limited, on.ran?.kind]).toEqual([taken, undefined, "none"]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a limit from an end due stops the pass before the posts", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* due(reviewed(), 71 as PrNumber);
      const until = DateTime.makeUnsafe(T0 + 9);
      w.fails.set("pull", new GitHubRateLimited({ until }));
      const store = yield* Store.ReviewStore;
      const out = yield* pass(
        workerOf(store, w, { kind: "started" }, []),
        w.c,
        postsOf(w.reads, []),
      )(T0 + 2);
      expect([out.posts, out.limited, out.ran]).toEqual([[], Option.some(T0 + 9), undefined]);
      expect(w.reads).toEqual(["pull"]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("concludes the ends due first, then takes a review and concludes its own end", () =>
    Effect.gen(function* () {
      const w = yield* world({ fork: true });
      const store = yield* Store.ReviewStore;
      const d = yield* due(reviewed(), 71 as PrNumber);
      // A fork's PR: the take refuses it, for the conclusion to end.
      const fork = yield* store.startReview(
        72 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const started: Array<string> = [];
      const out = yield* pass(
        workerOf(store, w, { kind: "started" }, started),
        w.c,
        NO_POSTS,
      )(T0 + 2);
      expect(out.due).toEqual([{ kind: "concluded", review: d.id, status: "approved" }]);
      expect(out.limited).toBeUndefined();
      expect(out.ran).toMatchObject({ kind: "unreviewed", review: { id: fork.id } });
      expect(out.own).toEqual({ kind: "concluded", review: fork.id, status: "failed" });
      expect(started).toEqual([]);
      expect(w.reads).toEqual([
        "pull 71",
        "told 71",
        "pull 72",
        "told 72",
        "pull 72",
        "told 72",
        "asked 72 ",
      ]);
      expect(yield* seen(d.id)).toMatchObject({
        activity: ["review-approved: cleared 0 things alone"],
      });
      expect(yield* seen(fork.id)).toMatchObject({ status: "failed", refused: true, post: 1 });
    }).pipe(Effect.provide(stores)),
  );

  for (const [label, error, until] of [
    [
      "GitHub's rate limit",
      new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + 60_000) }),
      Option.some(T0 + 60_000),
    ],
    ["the calls' budget spent", new GitHubBudgetExceeded(50), Option.none()],
  ] as const)
    it.effect(`says ${label} on the worker's own end, for the wake to wait it out`, () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        // The take reads the fork's PR; the conclusion's own read of it meets the limit.
        const take = yield* world({ fork: true });
        const w = yield* world();
        w.fails.set("pull", error);
        const r = yield* store.startReview(
          75 as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const started: Array<string> = [];
        const out = yield* pass(
          workerOf(store, take, { kind: "started" }, started),
          w.c,
          NO_POSTS,
        )(T0 + 2);
        expect(out).toMatchObject({
          due: [],
          limited: until,
          own: { kind: "limited", review: r.id, until },
        });
        expect([take.reads, w.reads, started]).toEqual([["pull 75", "told 75"], ["pull"], []]);
        expect(yield* seen(r.id)).toMatchObject({
          status: "pending",
          attempts: 0,
          post: 0,
          activity: [],
        });
      }).pipe(Effect.provide(stores)),
    );

  for (const [label, error, until] of [
    [
      "GitHub's rate limit",
      new GitHubRateLimited({ until: DateTime.makeUnsafe(T0 + 60_000) }),
      Option.some(T0 + 60_000),
    ],
    ["the calls' budget spent", new GitHubBudgetExceeded(50), Option.none()],
  ] as const)
    it.effect(`says ${label} on the take's own read, the review paused with no attempt spent`, () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const take = yield* world();
        take.fails.set("pull 77", error);
        const w = yield* world();
        const r = yield* store.startReview(
          77 as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const started: Array<string> = [];
        const out = yield* pass(
          workerOf(store, take, { kind: "started" }, started),
          w.c,
          NO_POSTS,
        )(T0 + 2);
        expect(out).toMatchObject({
          due: [],
          limited: until,
          ran: { kind: "limited", until },
          own: undefined,
        });
        expect([take.reads, w.reads, started]).toEqual([["pull 77"], [], []]);
        expect(yield* seen(r.id)).toMatchObject({
          status: "pending",
          attempts: 0,
          error: null,
          post: 0,
          activity: [],
        });
      }).pipe(Effect.provide(stores)),
    );

  it.effect(
    "a take, its prep, its start or its own end meeting the budget a day after its review began waiting: ended where it began the wake, paused where earlier work did",
    () =>
      Effect.gen(function* () {
        const budget = Effect.fail(new GitHubBudgetExceeded(400));
        // Each after the PR's reads, requests of its own.
        for (const site of ["take", "prep", "start", "own end"] as const)
          for (const [before, kind] of [
            [0, "ended"],
            [5, "limited"],
          ] as const)
            yield* Effect.gen(function* () {
              const at = `${site} ${before}`;
              const store = yield* Store.ReviewStore;
              const take = yield* world();
              if (site === "take") take.fails.set("told 77", new GitHubBudgetExceeded(400));
              const w = yield* world();
              // The own end reads the PR again: there, the budget.
              if (site === "own end") w.fails.set("pull", new GitHubBudgetExceeded(400));
              yield* store.startReview(
                77 as PrNumber,
                HEAD,
                "main",
                Option.none(),
                Option.none(),
                T0,
              );
              yield* spentBy(before);
              const end = Store.finishReviewSaying(store, yield* Store.RepoStore);
              const out = yield* pass(
                worker({
                  place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
                  repo: "o/r",
                  store,
                  pull: take.pull,
                  told: take.told,
                  filesChanged: () => Effect.succeed(1),
                  headOf: () => (site === "prep" ? budget : Effect.succeed("base")),
                  threads: () => Effect.succeed([]),
                  credential: () => Effect.succeed(Option.some({ onPlan: false })),
                  start: () =>
                    site === "start"
                      ? budget
                      : site === "own end"
                        ? Effect.succeed({ kind: "refused", why: "too large" } as const)
                        : Effect.succeed({ kind: "started" } as const),
                  failed: (r, done, said, now) => end(r.id, r.claim, done, now, said),
                }),
                w.c,
                NO_POSTS,
              )(T0 + HELD_FOR_MS);
              const got = site === "own end" ? out.own?.kind : out.ran?.kind;
              expect(got, at).toBe(
                kind === "limited" ? "limited" : site === "own end" ? "concluded" : "failed",
              );
            }).pipe(Effect.provide(stores));
      }),
  );

  it.effect("says no limit where the worker's own end only waits on a read that failed", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const take = yield* world({ fork: true });
      const w = yield* world();
      w.fails.set("pull", new Error("pull unavailable"));
      const r = yield* store.startReview(
        76 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const started: Array<string> = [];
      const out = yield* pass(
        workerOf(store, take, { kind: "started" }, started),
        w.c,
        NO_POSTS,
      )(T0 + 2);
      expect(out).toMatchObject({
        due: [],
        limited: undefined,
        own: { kind: "waiting", review: r.id, why: "pull unavailable" },
      });
      expect([take.reads, w.reads, started]).toEqual([["pull 76", "told 76"], ["pull"], []]);
      expect(yield* seen(r.id)).toMatchObject({
        status: "pending",
        attempts: 0,
        post: 0,
        activity: [],
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("prepares and starts the review it takes, and concludes a refusal for good", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const store = yield* Store.ReviewStore;
      const r = yield* store.startReview(
        73 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const started: Array<string> = [];
      const refusal: StartAnswer = {
        kind: "refused",
        why: "the request is too large for the runner",
      };
      const out = yield* pass(workerOf(store, w, refusal, started), w.c, NO_POSTS)(T0 + 2);
      expect(started).toEqual(["start 73 1"]);
      expect(w.reads).toEqual(["pull 73", "told 73", "pull 73", "told 73", "asked 73 "]);
      expect(out.ran).toMatchObject({ kind: "unreviewed", review: { id: r.id } });
      expect(out.own).toEqual({ kind: "concluded", review: r.id, status: "failed" });
      expect(yield* seen(r.id)).toMatchObject({
        status: "failed",
        error: "the request is too large for the runner",
        post: 1,
        activity: ["review-failed: the request is too large for the runner"],
      });
      // Started instead: nothing for the conclusion, the review running for its run.
      const s = yield* store.startReview(
        74 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const run = yield* pass(
        workerOf(store, w, { kind: "started" }, started),
        w.c,
        NO_POSTS,
      )(T0 + 3);
      expect(started).toEqual(["start 73 1", "start 74 1"]);
      expect([run.ran?.kind, run.own]).toEqual(["started", undefined]);
      expect(w.reads.slice(5)).toEqual(["pull 74", "told 74"]);
      expect(yield* seen(s.id)).toMatchObject({ status: "running", post: 0, activity: [] });
    }).pipe(Effect.provide(stores)),
  );
});

describe("a give-up after a day, and the limit it was given up on", () => {
  const refusedEnd = { why: "This PR is too large", refused: true } as const;
  const limit = (at: number) => new GitHubRateLimited({ until: DateTime.makeUnsafe(at) });
  /** A pass over fakes: the take answering `ran`, the worker's own end `own`, the posts logged. */
  const passOver = (due: ReadonlyArray<unknown>, ran: Taken, own: unknown, reads: Array<string>) =>
    pass(
      {
        take: () => Effect.succeed(ran),
        prepare: () => Effect.die("not prepared"),
        start: () => Effect.die("not started"),
      } as unknown as ReturnType<typeof worker>,
      {
        concludeDue: () => Effect.succeed(due),
        concludeOwn: () => Effect.succeed(own),
      } as unknown as ReturnType<typeof conclusion>,
      (now) =>
        Effect.sync(() => {
          reads.push(`posts ${now}`);
          return [];
        }),
    );

  it.effect("an end due given up on a limit stops the pass, and the wake waits it out", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const store = yield* Store.ReviewStore;
      const d = yield* due(reviewed(), 71 as PrNumber);
      // A later end due, not at its bound: never read once the first stopped the pass.
      yield* due(reviewed(), 73 as PrNumber, { at: T0 + 2 });
      yield* store.startReview(72 as PrNumber, HEAD, "main", Option.none(), Option.none(), T0);
      const bound = T0 + 1 + END_DUE_MS;
      const lifts = bound + 15 * 60_000;
      w.fails.set("pull", limit(lifts));
      const started: Array<string> = [];
      const out = yield* pass(
        worker({
          place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
          repo: "o/r",
          store,
          pull: w.pull,
          told: w.told,
          filesChanged: () => Effect.succeed(1),
          headOf: () => Effect.succeed("base"),
          threads: () => Effect.succeed([]),
          credential: () => Effect.succeed(Option.some({ onPlan: false })),
          start: () =>
            Effect.sync(() => void started.push("start")).pipe(
              Effect.as({ kind: "started" } as const),
            ),
          failed: () => Effect.die("no failed end here"),
        }),
        w.c,
        (now) => Effect.sync(() => void w.reads.push(`posts ${now}`)).pipe(Effect.as([])),
      )(bound);
      expect(out.due).toEqual([
        { kind: "concluded", review: d.id, status: "failed", limited: Option.some(lifts) },
      ]);
      expect(out.limited).toEqual(Option.some(lifts));
      // Nothing after it ran into the limit: no post, no take.
      expect(w.reads).toEqual(["pull"]);
      expect(started).toEqual([]);
      expect(nextPass(out, Option.none(), bound)).toEqual({ kind: "at", at: lifts });
    }).pipe(Effect.provide(stores)),
  );

  it("the worker's own end, or its pause, given up on a limit tells the pass the limit", () =>
    Effect.runSync(
      Effect.gen(function* () {
        const r = { id: 5 } as Store.ReviewRecord;
        const reads: Array<string> = [];
        const unreviewed = {
          kind: "unreviewed",
          review: r,
          unreviewed: { why: "This PR is too large", refused: true },
        } as Taken;
        const own = {
          kind: "concluded",
          review: 5,
          status: "failed",
          limited: Option.some(T0 + 60_000),
        };
        const byOwn = yield* passOver([], unreviewed, own, reads)(T0);
        expect(byOwn.limited).toEqual(Option.some(T0 + 60_000));
        expect(nextPass(byOwn, Option.none(), T0)).toEqual({ kind: "at", at: T0 + 60_000 });
        for (const kind of ["failed", "lost"] as const) {
          const paused = { kind, review: r, limited: Option.some(T0 + 7) } as Taken;
          const out = yield* passOver([], paused, undefined, reads)(T0);
          expect(out.limited, kind).toEqual(Option.some(T0 + 7));
        }
        // A lost end given up on a limit stops the pass before the posts too.
        const lost = { kind: "lost", review: 5, limited: Option.none() };
        const stopped = yield* passOver([lost], { kind: "none" }, undefined, reads)(T0);
        expect(stopped.limited).toEqual(Option.none());
        // Each pass that did not stop on an end ran its posts; the one that stopped, none.
        expect(reads).toEqual([`posts ${T0}`, `posts ${T0}`, `posts ${T0}`]);
      }),
    ));

  it.effect(
    "the worker's own end, its reads failing a day: its own reason stands, and that GitHub could not be read",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const w = yield* world();
        w.fails.set("told", new Error("502 Bad Gateway"));
        const r = Option.getOrThrow(
          yield* Effect.flatMap(
            store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0),
            () => store.claimReview(LEASE, T0),
          ),
        );
        // Before the day: its claim given back a minute on, as before.
        expect((yield* w.c.concludeOwn(r, refusedEnd, T0 + HELD_FOR_MS - 1)).kind).toBe("waiting");
        const later = T0 + HELD_FOR_MS - 1 + 60_000;
        const again = Option.getOrThrow(yield* store.claimReview(LEASE, later));
        expect(yield* w.c.concludeOwn(again, refusedEnd, later)).toEqual({
          kind: "concluded",
          review: r.id,
          status: "failed",
        });
        const why =
          "This PR is too large. Its review could not be concluded: GitHub could not be read for 24 hours. The last failure: 502 Bad Gateway";
        expect(yield* seen(r.id)).toMatchObject({
          status: "failed",
          error: why,
          refused: true,
          asked: [],
          post: 1,
          activity: [`review-failed: ${why}`],
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("the worker's own end, its reads failing at exactly the day: ended, not waiting", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const w = yield* world();
      w.fails.set("told", new Error("502 Bad Gateway"));
      const r = Option.getOrThrow(
        yield* Effect.flatMap(
          store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0),
          () => store.claimReview(LEASE, T0),
        ),
      );
      expect((yield* w.c.concludeOwn(r, refusedEnd, T0 + HELD_FOR_MS)).kind).toBe("concluded");
      // A reason with no stop of its own gets one; one with its own keeps it, no second.
      expect(
        (yield* seen(r.id)).error?.startsWith("This PR is too large. Its review could not"),
      ).toBe(true);
      for (const reason of ["Too large.", "Too large!", "Too large?"])
        expect(heldLine({ ran: false, by: "reads", hours: 24, reason })).toMatch(
          /^Too large[.!?] Its review could not/,
        );
      const line = (reason?: string) =>
        heldLine({
          ran: false,
          by: "reads",
          hours: 24,
          ...(reason === undefined ? {} : { reason }),
        });
      // A stop mid-sentence is not its end: one is added.
      expect(line("See v1.2 for details")).toMatch(/^See v1\.2 for details\. Its review could not/);
      // Trimmed first: a stop before a newline or a space is its end; one is added after none.
      for (const [reason, lead] of [
        ["It failed.\n", "It failed. Its review"],
        ["It failed. ", "It failed. Its review"],
        ["  It failed  ", "It failed. Its review"],
      ] as const)
        expect(line(reason).startsWith(lead), reason).toBe(true);
      // An ellipsis, as a cut reason ends: nothing added.
      expect(line("It failed on…")).toMatch(/^It failed on… Its review could not/);
      // An empty reason is none.
      for (const reason of ["", "  \n"]) expect(line(reason), reason).toBe(line());
      expect(line()).toMatch(/^The automatic review could not start: /);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("an end due given up keeps its review open to its author's retry", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const w = yield* world();
      w.fails.set("pull", new Error("pull unavailable"));
      const r = yield* due(reviewed());
      expect((yield* w.c.concludeDue(T0 + 1 + END_DUE_MS))[0]?.kind).toBe("concluded");
      expect(yield* seen(r.id)).toMatchObject({ status: "failed", refused: false });
      expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 5, T0 + 2 + END_DUE_MS)).toBe(true);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "the store failing in the conclusion's read is the store's: nothing kept, no line",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const repo = yield* Store.RepoStore;
        const w = yield* world();
        const busy = new Store.StoreError({ message: "the store is busy" });
        const c = conclusion({
          store: { ...store, reviewsOf: () => Effect.fail(busy) },
          pull: w.pull,
          told: w.told,
          asked: () => Effect.succeed([]),
          concluded: (r, by, end, said, now) =>
            Store.concludeSaying(store, repo)(r.id, by, end, now, said),
        });
        const r = yield* due(reviewed());
        // Past its bound all the same: not given up, nor kept as a try.
        expect(yield* c.concludeDue(T0 + 1 + END_DUE_MS)).toEqual([
          { kind: "left due", review: r.id, why: "the store is busy" },
        ]);
        const [row] = yield* exec(
          "SELECT conclusion_wait, conclusion_next_at FROM review_attempts WHERE review = ?",
          r.id,
        );
        expect(row).toEqual({ conclusion_wait: null, conclusion_next_at: null });
        expect(yield* seen(r.id)).toEqual(untouched());
        // The worker's own end: the conclusion fails, as the store did.
        const own = Option.getOrThrow(
          yield* Effect.flatMap(
            store.startReview(8 as PrNumber, HEAD, "main", Option.none(), Option.none(), T0),
            () => store.claimReview(LEASE, T0),
          ),
        );
        expect(yield* Effect.flip(c.concludeOwn(own, refusedEnd, T0 + 2))).toBe(busy);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("an unreadable delivery given up on a limit: no warning that it was unreadable", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const w = yield* world();
      yield* due('{"something":"else"}');
      w.fails.set("pull", limit(T0 + 2 + END_DUE_MS));
      const out = yield* w.c.concludeDue(T0 + 1 + END_DUE_MS).pipe(Effect.provide(logged));
      expect(out[0]?.kind).toBe("concluded");
      expect(logs.filter((l) => l.includes("could not be read: the review ended failed"))).toEqual(
        [],
      );
    }).pipe(Effect.provide(stores)),
  );
});
