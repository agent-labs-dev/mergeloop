// The review worker's conclusion (`Conclusion.ts`), over the real store: each end due, and the
// worker's own, concluded through `concludeSaying` after the PR is read again. Each test ends with
// the review's row, its end due, its post owed, the PR's activity and the reads made, in order.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review, ReviewSettings } from "@mergeloop/core";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { type Concluded, conclusion, outputOf, pass, UNREADABLE } from "../src/Conclusion.ts";
import { type DeliveredEnd, keptOf } from "../src/Deliveries.ts";
import { type StartAnswer, worker } from "../src/Worker.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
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

const finding = (id: string, lean: "fine" | "change") =>
  Schema.decodeUnknownSync(Review.Finding)({
    id,
    kind: "other",
    title: "The loop never ends",
    file: "a.rs",
    line: 3,
    confidence: 90,
    lean,
    finding: "f",
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "s",
  });

const exec = (q: string, ...p: ReadonlyArray<string | number>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Record<string, unknown>>(q, p));

/** GitHub as the conclusion reads it, each read logged, and failing while `fails` names it. */
const world = (o: { head?: string; fork?: boolean; requested?: boolean } = {}) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const repo = yield* Store.RepoStore;
    const reads: Array<string> = [];
    const fails = new Set<string>();
    const read = <A>(name: string, a: A) =>
      Effect.suspend(() => {
        reads.push(name);
        return fails.has(name) ? Effect.fail(new Error(`${name} unavailable`)) : Effect.succeed(a);
      });
    const pull = () =>
      read("pull", {
        head: o.head ?? HEAD,
        fork: o.fork ?? false,
        base: "main",
        trunk: "main",
        private: false,
        changedFiles: 1,
      });
    const told = () =>
      read(
        "told",
        o.requested === false
          ? ({ requested: false } as const)
          : ({ requested: true, settings: defaultSettings(), bars: BARS } as const),
      );
    const c = conclusion({
      store,
      pull,
      told,
      asked: () => read("asked", ["mona"]),
      concluded: (r, by, end, line, now) =>
        Store.concludeSaying(store, repo)(
          r.id,
          by,
          end,
          now,
          line === undefined
            ? undefined
            : { pr: r.number, kind: line[0], message: line[1], key: `review:${r.id}:${now}` },
        ),
    });
    return { store, c, reads, fails, pull, told };
  });

/** A review of `head` on `pr`, its run delivered as `ended`, its end due. */
const due = (ended: DeliveredEnd | string, pr: PrNumber = PR, head = HEAD) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const r = yield* store.startReview(pr, head, Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
    const at = { review: r.id, kind: "review", attempt: c.claim } as const;
    yield* store.attemptAwaited(at, T0);
    const kept = typeof ended === "string" ? ended : keptOf(ended, null, []);
    expect(yield* store.attemptDelivered(at, head, kept, { kind: "conclude" }, T0 + 1)).toBe("due");
    return c;
  });

/** The review's row, its end due, and its post owed. */
const state = (id: number) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const r = Option.getOrThrow(yield* store.review(id));
    const [row] = yield* exec("SELECT post_due FROM reviews WHERE id = ?", id);
    return {
      status: r.status,
      error: Option.getOrNull(r.error),
      summary: r.summary,
      ranOut: Option.isSome(r.ranOut),
      refused: r.refused,
      asked: r.asked,
      attempts: r.attempts,
      due: Option.isSome(yield* store.deliveryDue(id)),
      post: row?.post_due,
    };
  });

const activity = (pr: PrNumber = PR) =>
  Effect.flatMap(Store.RepoStore, (repo) =>
    Effect.map(repo.events(Option.some(pr), 10), (events) =>
      events.map((e) => `${e.kind}: ${e.message}`).reverse(),
    ),
  );

const reviewed = (findings: ReadonlyArray<Review.Finding> = []): DeliveredEnd => ({
  kind: "reviewed",
  output: { summary: "it reads well", findings },
});

describe("an end due, concluded", () => {
  it.effect("is judged by the bars: approved, said, its post owed, no human asked", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* due(reviewed());
      expect(yield* w.c.concludeDue(T0 + 2)).toEqual([
        { kind: "concluded", review: r.id, status: "approved" },
      ]);
      expect(w.reads).toEqual(["pull", "told"]);
      expect(yield* state(r.id)).toEqual({
        status: "approved",
        error: null,
        summary: "it reads well",
        ranOut: false,
        refused: false,
        asked: [],
        attempts: 0,
        due: false,
        post: 1,
      });
      expect(yield* activity()).toEqual(["review-approved: cleared 0 things alone"]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("ends failed with the limit it reached, asking a human", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* due({ kind: "ranOut", ranOut: RAN_OUT, why: "ran out of time" });
      expect(yield* w.c.concludeDue(T0 + 2)).toEqual([
        { kind: "concluded", review: r.id, status: "failed" },
      ]);
      expect(w.reads).toEqual(["pull", "told", "asked"]);
      expect(yield* state(r.id)).toMatchObject({
        status: "failed",
        error: "ran out of time",
        ranOut: true,
        asked: ["mona"],
        due: false,
        post: 1,
      });
      expect(yield* activity()).toEqual(["review-failed: ran out of time"]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("settles what an earlier review held the PR for, as this one says of it", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const store = yield* Store.ReviewStore;
      // The earlier head's review sent the finding back.
      const e = yield* store.startReview(PR, "e".repeat(40), Option.none(), Option.none(), T0 - 9);
      const ec = Option.getOrThrow(yield* store.claimReview(LEASE, T0 - 9));
      const sent = Review.judge(BARS, [finding("e1", "change")]).map((j) => ({
        ...j,
        sent_back: true,
        asked: false,
      }));
      yield* store.finishReview(
        e.id,
        ec.claim,
        {
          status: "changes",
          error: Option.none(),
          refused: false,
          ranOut: Option.none(),
          summary: "",
          findings: sent,
          asked: [],
        },
        T0 - 9,
      );
      // This head raises it again as fine: fixed.
      const r = yield* due(reviewed([finding("n1", "fine")]));
      expect((yield* w.c.concludeDue(T0 + 2))[0]).toMatchObject({
        kind: "concluded",
        review: r.id,
      });
      const earlier = Option.getOrThrow(yield* store.review(e.id));
      expect(earlier.findings.map((f) => f.outcome)).toEqual([Option.some("fixed")]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "drops the review as stale where its PR was pushed to or is no longer told to merge",
    () =>
      Effect.gen(function* () {
        for (const o of [{ head: "x".repeat(40) }, { requested: false }] as const) {
          const w = yield* world(o);
          const r = yield* due(reviewed(), (10 + ("head" in o ? 1 : 2)) as PrNumber);
          expect(yield* w.c.concludeDue(T0 + 2), JSON.stringify(o)).toEqual([
            { kind: "stale", review: r.id },
          ]);
          // A moved head is not read further.
          expect(w.reads, JSON.stringify(o)).toEqual("head" in o ? ["pull"] : ["pull", "told"]);
          expect(yield* state(r.id)).toMatchObject({ status: "stale", due: false, post: 0 });
          expect(yield* activity(r.number)).toEqual([]);
        }
      }).pipe(Effect.provide(stores)),
  );

  it.effect("does not take a fork's head for a push: its pull ref lags", () =>
    Effect.gen(function* () {
      const w = yield* world({ head: "x".repeat(40), fork: true });
      const r = yield* due(reviewed());
      expect((yield* w.c.concludeDue(T0 + 2))[0]).toMatchObject({
        kind: "concluded",
        review: r.id,
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "differs from the Rust on purpose: a read that fails leaves the end due, no attempt spent",
    () =>
      Effect.gen(function* () {
        // The Rust took a failed read in its conclusion as an error outside the PR: an attempt
        // spent, the run made again. Here the run's result is kept, and read again next pass.
        const r = yield* due({ kind: "ranOut", ranOut: RAN_OUT, why: "ran out of time" });
        for (const failing of ["pull", "told", "asked"]) {
          const w = yield* world();
          w.fails.add(failing);
          expect(yield* w.c.concludeDue(T0 + 2), failing).toEqual([
            { kind: "left due", review: r.id, why: `${failing} unavailable` },
          ]);
          expect(yield* state(r.id), failing).toMatchObject({
            status: "running",
            attempts: 0,
            due: true,
            post: 0,
          });
        }
        expect(yield* activity()).toEqual([]);
        const w = yield* world();
        expect((yield* w.c.concludeDue(T0 + 3))[0]).toMatchObject({ kind: "concluded" });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("ends one whose kept delivery it cannot read as failed, saying so", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* due('{"something":"else"}');
      expect((yield* w.c.concludeDue(T0 + 2))[0]).toMatchObject({
        kind: "concluded",
        status: "failed",
      });
      expect(yield* state(r.id)).toMatchObject({ error: UNREADABLE, due: false, post: 1 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("concludes each end due, oldest first", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const a = yield* due(reviewed(), 21 as PrNumber);
      const b = yield* due(reviewed(), 22 as PrNumber);
      expect((yield* w.c.concludeDue(T0 + 2)).map((o: Concluded) => o.review)).toEqual([
        a.id,
        b.id,
      ]);
      expect(yield* w.c.concludeDue(T0 + 3)).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("an end due, judged with what came before", () => {
  /** A finding the bars send back: its evidence ran and failed on the PR's head. */
  const failing = Schema.decodeUnknownSync(Review.Finding)({
    id: "n1",
    kind: "other",
    title: "The loop never ends",
    file: "a.rs",
    line: 3,
    confidence: 95,
    lean: "change",
    finding: "f",
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "s",
    evidence: { command: "cargo test", failed: true },
  });

  it.effect("sends a finding back, or asks a human once the author has had their rounds", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      // A first review: sent back to the author.
      const w = yield* world();
      const first = yield* due(reviewed([failing]), 41 as PrNumber);
      expect((yield* w.c.concludeDue(T0 + 2))[0]).toMatchObject({
        review: first.id,
        status: "changes",
      });
      // Three earlier rounds sent back, none answered: the same finding now asks a human.
      for (const [i, head] of ["1", "2", "3"].entries()) {
        const e = yield* store.startReview(
          42 as PrNumber,
          head.repeat(40),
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
      const r = yield* due(reviewed([failing]), 42 as PrNumber);
      expect((yield* w.c.concludeDue(T0 + 3))[0]).toEqual({
        kind: "concluded",
        review: r.id,
        status: "asks",
      });
      expect(yield* state(r.id)).toMatchObject({ status: "asks", asked: ["mona"] });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("ends failed with a run's failure past its attempts, as it said", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* due({ kind: "failed", why: "the job did not run: lost" });
      expect((yield* w.c.concludeDue(T0 + 2))[0]).toMatchObject({ status: "failed" });
      expect(yield* state(r.id)).toMatchObject({
        error: "the job did not run: lost",
        ranOut: false,
      });
      expect(yield* activity()).toEqual(["review-failed: the job did not run: lost"]);
    }).pipe(Effect.provide(stores)),
  );

  it("reads a moved head's end, never due, as unreadable", () => {
    expect(outputOf(keptOf({ kind: "outdated" }, null, []))).toEqual({
      kind: "unreviewed",
      why: UNREADABLE,
      ranOut: Option.none(),
    });
  });
});

describe("the worker's own end, concluded under its claim", () => {
  const refusedEnd = { why: "This PR is too large", refused: true } as const;

  it.effect("ends failed, refused, said, its post owed", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const store = yield* Store.ReviewStore;
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
      const r = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + 1)).toEqual({
        kind: "concluded",
        review: r.id,
        status: "failed",
      });
      expect(yield* state(r.id)).toMatchObject({
        status: "failed",
        error: "This PR is too large",
        refused: true,
        asked: ["mona"],
        post: 1,
      });
      expect(yield* activity()).toEqual(["review-failed: This PR is too large"]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("yields to an end due: lost, nothing written or said", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = yield* due(reviewed());
      expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + 2)).toEqual({ kind: "lost", review: r.id });
      expect(yield* state(r.id)).toMatchObject({ status: "running", due: true, post: 0 });
      expect(yield* activity()).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("gives its claim back a minute on where a read fails, no attempt spent", () =>
    Effect.gen(function* () {
      const w = yield* world();
      w.fails.add("pull");
      const store = yield* Store.ReviewStore;
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
      const r = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + 1)).toEqual({
        kind: "waiting",
        review: r.id,
        why: "pull unavailable",
      });
      expect(yield* state(r.id)).toMatchObject({ status: "pending", attempts: 0, post: 0 });
      expect(yield* exec("SELECT retry_at FROM reviews WHERE id = ?", r.id)).toEqual([
        { retry_at: T0 + 1 + 60_000 },
      ]);
      // Its claim over meanwhile: lost.
      const again = { ...r, claim: r.claim + 5 };
      expect(yield* w.c.concludeOwn(again, refusedEnd, T0 + 2)).toEqual({
        kind: "lost",
        review: r.id,
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("keeps a limit an earlier head reached, carried to this one", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const store = yield* Store.ReviewStore;
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
      const r = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      const carried = {
        why: "ran out of time, on an earlier head",
        refused: false,
        ranOut: RAN_OUT,
      };
      expect((yield* w.c.concludeOwn(r, carried, T0 + 1)).kind).toBe("concluded");
      expect(yield* state(r.id)).toMatchObject({ status: "failed", ranOut: true, refused: false });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("drops nothing as stale where its end is due: lost", () =>
    Effect.gen(function* () {
      const w = yield* world({ head: "x".repeat(40) });
      const r = yield* due(reviewed());
      expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + 2)).toEqual({ kind: "lost", review: r.id });
      expect(yield* state(r.id)).toMatchObject({ status: "running", due: true });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("drops it as stale where its PR moved, nothing said", () =>
    Effect.gen(function* () {
      const w = yield* world({ head: "x".repeat(40) });
      const store = yield* Store.ReviewStore;
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
      const r = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      expect(yield* w.c.concludeOwn(r, refusedEnd, T0 + 1)).toEqual({
        kind: "stale",
        review: r.id,
      });
      expect(yield* state(r.id)).toMatchObject({ status: "stale", post: 0 });
      expect(yield* activity()).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a pass of the worker", () => {
  it.effect("concludes the ends due first, then takes a review and concludes its own end", () =>
    Effect.gen(function* () {
      const w = yield* world({ fork: true });
      const store = yield* Store.ReviewStore;
      const d = yield* due(reviewed(), 31 as PrNumber);
      // A fork's PR: the take refuses it, for the conclusion to end.
      const fork = yield* store.startReview(32 as PrNumber, HEAD, Option.none(), Option.none(), T0);
      const lost: StartAnswer = { kind: "lost", why: "unreached" };
      const wk = worker({
        place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
        repo: "o/r",
        store,
        pull: w.pull,
        told: w.told,
        filesChanged: () => Effect.succeed(1),
        headOf: () => Effect.succeed("base"),
        threads: () => Effect.succeed([]),
        credential: () => Effect.succeed(Option.some({ onPlan: false })),
        start: () => Effect.succeed(lost),
        failed: () => Effect.die("no failed end here"),
      });
      const out = yield* pass(wk, w.c)(T0 + 2);
      expect(out.due).toEqual([{ kind: "concluded", review: d.id, status: "approved" }]);
      expect(out.ran).toMatchObject({ kind: "unreviewed", review: { id: fork.id } });
      expect(out.own).toEqual({ kind: "concluded", review: fork.id, status: "failed" });
      expect(yield* state(fork.id)).toMatchObject({ status: "failed", refused: true, post: 1 });
      expect(yield* activity(31 as PrNumber)).toEqual(["review-approved: cleared 0 things alone"]);
      expect((yield* activity(32 as PrNumber)).length).toBe(1);
    }).pipe(Effect.provide(stores)),
  );
});
