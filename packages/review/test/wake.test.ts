// When the review's next pass is due (`Wake.ts`): the time a pass's answer and the store's due
// times call for, a wake's bounded run of passes, and the wiring's adapters over the real store.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber, Review } from "@mergeloop/core";
import { LIMIT_UNTOLD_SECS, type PullRequest } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { endKey, postKey } from "../src/Keys.ts";
import { REPLY_PRS_PER_PASS } from "../src/Replies.ts";
import type { PostOutcome } from "../src/Sending.ts";
import { nextPass, PASS_GAP_MS, PASSES_PER_WAKE, type PassAnswer, wake } from "../src/Wake.ts";
import { concluded, failed, postPass, postPull, settle } from "../src/Wiring.ts";
import { LEASE_MS, LIMIT_UNTOLD_MS, RETRY_AFTER_MS } from "../src/Worker.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const NOW = 1_000_000;
const R = {} as Store.ReviewRecord;

/** A pass's answer: nothing done, nothing owed, unless `o` says. */
const answer = (o: Partial<PassAnswer> = {}): PassAnswer =>
  ({
    due: [],
    posts: [],
    limited: undefined,
    ran: { kind: "none" },
    own: undefined,
    ...o,
  }) as PassAnswer;
const at = (t: number) => ({ kind: "at", at: t });

describe("when the next pass is due", () => {
  it("a limit: when it lifts, or GitHub's fallback where it gave no time; never sooner than the gap", () => {
    expect(LIMIT_UNTOLD_MS).toBe(LIMIT_UNTOLD_SECS * 1000);
    expect(
      nextPass(answer({ limited: Option.some(NOW + 300_000) }), Option.some(NOW), NOW),
    ).toEqual(at(NOW + 300_000));
    expect(nextPass(answer({ limited: Option.none() }), Option.none(), NOW)).toEqual(
      at(NOW + LIMIT_UNTOLD_MS),
    );
    // A limit already lifted: the gap.
    expect(nextPass(answer({ limited: Option.some(NOW - 5) }), Option.none(), NOW)).toEqual(
      at(NOW + PASS_GAP_MS),
    );
    // A limit wins over work at once.
    expect(
      nextPass(
        answer({
          limited: Option.some(NOW + 300_000),
          own: { kind: "concluded", review: 1, status: "failed" },
        }),
        Option.none(),
        NOW,
      ),
    ).toEqual(at(NOW + 300_000));
  });

  it("the worker's own end concluded, or a take that started, dropped or ended a review: at once", () => {
    expect(
      nextPass(
        answer({ own: { kind: "concluded", review: 1, status: "failed" } }),
        Option.none(),
        NOW,
      ),
    ).toEqual({ kind: "now" });
    // Its own end found stale: its claim gone, another may be ready.
    expect(nextPass(answer({ own: { kind: "stale", review: 1 } }), Option.none(), NOW)).toEqual({
      kind: "now",
    });
    for (const kind of ["started", "stale", "failed"] as const)
      expect(nextPass(answer({ ran: { kind, review: R } }), Option.none(), NOW), kind).toEqual({
        kind: "now",
      });
  });

  it("replies that answered a review: due at once, no gap, so the queue runs at the alarm's next", () => {
    const answeredOne = answer({
      replies: [
        { kind: "dropped", pr: 6 as PrNumber, why: "no review" },
        { kind: "answered", pr: 7 as PrNumber, status: "approved" },
      ],
    });
    expect(nextPass(answeredOne, Option.some(NOW + 50_000), NOW)).toEqual(at(NOW));
    // An answer asking a change lets the PR go to its author: at once too.
    const changes = answer({
      replies: [{ kind: "answered", pr: 7 as PrNumber, status: "changes" }],
    });
    expect(nextPass(changes, Option.none(), NOW)).toEqual(at(NOW));
    // A limit still wins.
    expect(
      nextPass({ ...answeredOne, limited: Option.some(NOW + 300_000) }, Option.none(), NOW),
    ).toEqual(at(NOW + 300_000));
    // None answered: no time of their own.
    expect(
      nextPass(
        answer({ replies: [{ kind: "unanswered", pr: 7 as PrNumber }] }),
        Option.none(),
        NOW,
      ),
    ).toEqual({ kind: "none" });
  });

  it("a full page of replies taken: at once, for the rest; one kept on a failure: at its retry", () => {
    const page = Array.from({ length: REPLY_PRS_PER_PASS }, (_, i) => ({
      kind: "unanswered" as const,
      pr: (i + 1) as PrNumber,
    }));
    expect(nextPass(answer({ replies: page }), Option.none(), NOW)).toEqual({ kind: "now" });
    expect(nextPass(answer({ replies: page.slice(1) }), Option.none(), NOW)).toEqual({
      kind: "none",
    });
    // A full page with a failure in it waits that failure's retry: never at once.
    const failing = answer({
      replies: page.map((r) => ({ kind: "failed" as const, pr: r.pr, next: NOW + RETRY_AFTER_MS })),
    });
    expect(nextPass(failing, Option.none(), NOW)).toEqual(at(NOW + RETRY_AFTER_MS));
    const oneFailed = answer({
      replies: [
        ...page.slice(1),
        { kind: "failed", pr: 99 as PrNumber, next: NOW + RETRY_AFTER_MS },
      ],
    });
    expect(nextPass(oneFailed, Option.none(), NOW)).toEqual(at(NOW + RETRY_AFTER_MS));
    // The wake's share of its requests spent: the next wake's, a gap on; never at once.
    const spent = answer({
      replies: [...page.slice(1), { kind: "spent", pr: 99 as PrNumber, until: NOW }],
    });
    expect(nextPass(spent, Option.none(), NOW)).toEqual(at(NOW + PASS_GAP_MS));
    expect(nextPass(spent, Option.some(NOW + 1_000), NOW)).toEqual(at(NOW + PASS_GAP_MS));
    // The minute's share spent, or a PR backing off: not before the pace lets it be read.
    for (const kind of ["spent", "held"] as const) {
      const held = answer({
        replies: [...page.slice(1), { kind, pr: 99 as PrNumber, until: NOW + 50_000 }],
      });
      expect(nextPass(held, Option.none(), NOW), kind).toEqual(at(NOW + 50_000));
      expect(nextPass(held, Option.some(NOW + 20_000), NOW), kind).toEqual(at(NOW + 20_000));
    }
    const failedOne = answer({
      replies: [{ kind: "failed", pr: 7 as PrNumber, next: NOW + RETRY_AFTER_MS }],
    });
    expect(nextPass(failedOne, Option.none(), NOW)).toEqual(at(NOW + RETRY_AFTER_MS));
    expect(nextPass(failedOne, Option.some(NOW + 20_000), NOW)).toEqual(at(NOW + 20_000));
  });

  it("a full page taken with a PR held by its back-off: at once; less than a page: not", () => {
    const taken = Array.from({ length: REPLY_PRS_PER_PASS }, (_, i) => ({
      kind: "unanswered" as const,
      pr: (i + 1) as PrNumber,
    }));
    const held = { kind: "held" as const, pr: 99 as PrNumber, until: NOW + 3_600_000 };
    expect(nextPass(answer({ replies: [...taken, held] }), Option.none(), NOW)).toEqual({
      kind: "now",
    });
    expect(nextPass(answer({ replies: [...taken.slice(1), held] }), Option.none(), NOW)).toEqual(
      at(NOW + 3_600_000),
    );
  });

  it("a take that waited, retried, lost or found none: the store's due time", () => {
    for (const ran of [
      { kind: "waiting", review: R },
      { kind: "retried", review: R },
      { kind: "lost", review: R },
      { kind: "none" },
    ] as const)
      expect(nextPass(answer({ ran }), Option.some(NOW + 60_000), NOW), ran.kind).toEqual(
        at(NOW + 60_000),
      );
    // The worker's own end left waiting: the store's.
    expect(
      nextPass(
        answer({ own: { kind: "waiting", review: 1, why: "502" } }),
        Option.some(NOW + 60_000),
        NOW,
      ),
    ).toEqual(at(NOW + 60_000));
  });

  it("posts: the earliest of their next tries and the store's; the store's due at once: the gap", () => {
    const posts: ReadonlyArray<PostOutcome> = [
      { kind: "waiting", review: 1, until: NOW + 90_000 },
      { kind: "left owed", review: 2, why: "502", onGitHub: false, next: NOW + 70_000 },
      { kind: "failed", review: 3, why: "busy", next: NOW + 80_000 },
      { kind: "posted", review: 4, skipped: [] },
    ];
    expect(nextPass(answer({ posts }), Option.some(NOW + 100_000), NOW)).toEqual(at(NOW + 70_000));
    expect(nextPass(answer({ posts }), Option.some(NOW + 20_000), NOW)).toEqual(at(NOW + 20_000));
    expect(
      nextPass(
        answer({ posts: [{ kind: "waiting", review: 1, until: NOW + 30_000 }] }),
        Option.some(NOW + 50_000),
        NOW,
      ),
    ).toEqual(at(NOW + 30_000));
    expect(
      nextPass(
        answer({ posts: [{ kind: "failed", review: 3, why: "busy", next: NOW + 80_000 }] }),
        Option.none(),
        NOW,
      ),
    ).toEqual(at(NOW + 80_000));
    // An end left due, or a review pending now: due at once, so the gap.
    expect(
      nextPass(answer({ due: [{ kind: "left due", review: 5, why: "502" }] }), Option.some(0), NOW),
    ).toEqual(at(NOW + PASS_GAP_MS));
  });

  it("nothing owed anywhere: none", () => {
    expect(nextPass(answer(), Option.none(), NOW)).toEqual({ kind: "none" });
    expect(
      nextPass(answer({ posts: [{ kind: "posted", review: 4, skipped: [] }] }), Option.none(), NOW),
    ).toEqual({ kind: "none" });
  });
});

describe("a wake", () => {
  /**
   * Passes answering `answers` in turn, each taking `took` ms of the test's clock, the store's
   * due time `due`; each pass's time logged.
   */
  const run = (
    answers: ReadonlyArray<PassAnswer>,
    due: Effect.Effect<Option.Option<number>, Store.StoreError>,
    took = 0,
  ) => {
    const ran: Array<number> = [];
    const stale: Array<number> = [];
    return {
      ran,
      stale,
      go: wake(
        (now) =>
          Effect.gen(function* () {
            ran.push(now);
            if (took > 0) yield* TestClock.adjust(took);
            return answers[Math.min(ran.length - 1, answers.length - 1)] ?? answer();
          }),
        {
          dueAt: (s) =>
            Effect.suspend(() => {
              stale.push(s);
              return due;
            }),
        },
      ),
    };
  };
  const progress = answer({ ran: { kind: "started", review: R } });

  it.effect("runs again while a pass answers at once, then answers the alarm's time", () =>
    Effect.gen(function* () {
      const w = run([progress, answer()], Effect.succeed(Option.some(60_000)));
      const out = yield* w.go;
      expect(out.passes).toHaveLength(2);
      expect(out.next).toEqual(Option.some(60_000));
      // The store asked with the worker's lease, and only after the pass that did not say when.
      expect(w.stale).toEqual([LEASE_MS]);
    }),
  );

  it.effect("at once on every pass: stops after its count, then the gap", () =>
    Effect.gen(function* () {
      const w = run([progress], Effect.succeed(Option.none()));
      const out = yield* w.go;
      expect(PASSES_PER_WAKE).toBe(5);
      expect(out.passes).toHaveLength(PASSES_PER_WAKE);
      expect(out.next).toEqual(Option.some(PASS_GAP_MS));
    }),
  );

  it.effect("a limit ends it at once; nothing owed: no alarm", () =>
    Effect.gen(function* () {
      const limited = run(
        [answer({ limited: Option.some(500_000) }), progress],
        Effect.succeed(Option.none()),
      );
      const out = yield* limited.go;
      expect(out.passes).toHaveLength(1);
      expect(out.next).toEqual(Option.some(500_000));
      const idle = run([answer()], Effect.succeed(Option.none()));
      expect((yield* idle.go).next).toEqual(Option.none());
    }),
  );

  it.effect(
    "the store failing to say when the reviews fall due: tried again soon, said, never no alarm",
    () =>
      Effect.gen(function* () {
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        const w = run(
          [answer()],
          Effect.fail(new Store.StoreError({ message: "the store is busy" })),
        );
        const out = yield* w.go.pipe(Effect.provide(logged));
        expect(out.next).toEqual(Option.some(RETRY_AFTER_MS));
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain("when the reviews fall due could not be read");
        expect(logs[0]).toContain('why="the store is busy"');
      }),
  );

  it.effect("answers its times from the clock after the pass, however long the pass took", () =>
    Effect.gen(function* () {
      // Each pass at once takes 15 s: each runs at its own time, and the gap counts from the last.
      const atOnce = run([progress], Effect.succeed(Option.none()), 15_000);
      expect((yield* atOnce.go).next).toEqual(Option.some(5 * 15_000 + PASS_GAP_MS));
      expect(atOnce.ran).toEqual([0, 15_000, 30_000, 45_000, 60_000]);
      const from = 5 * 15_000;
      // Due at once by the store, after a 15 s pass: the gap from its end.
      const due = run([answer()], Effect.succeed(Option.some(0)), 15_000);
      expect((yield* due.go).next).toEqual(Option.some(from + 15_000 + PASS_GAP_MS));
      // A 65 s pass and the store failing: a minute from its end.
      const failing = run(
        [answer()],
        Effect.fail(new Store.StoreError({ message: "the store is busy" })),
        65_000,
      );
      const after = from + 15_000 + 65_000;
      expect((yield* failing.go).next).toEqual(Option.some(after + RETRY_AFTER_MS));
      // A 65 s pass that met a limit GitHub gave no time for: its wait from the pass's end.
      const untold = run(
        [answer({ limited: Option.none() })],
        Effect.succeed(Option.none()),
        65_000,
      );
      expect((yield* untold.go).next).toEqual(Option.some(after + 65_000 + LIMIT_UNTOLD_MS));
    }),
  );

  it.effect("answers from the clock after the store, however long it took to say", () =>
    Effect.gen(function* () {
      const slow = run([answer()], Effect.as(TestClock.adjust(30_000), Option.some(0)));
      expect((yield* slow.go).next).toEqual(Option.some(30_000 + PASS_GAP_MS));
    }),
  );

  it.effect("a store slow to fail: its retry counts from the clock after it failed", () =>
    Effect.gen(function* () {
      const slow = run(
        [answer()],
        Effect.andThen(
          TestClock.adjust(30_000),
          Effect.fail(new Store.StoreError({ message: "the store is busy" })),
        ),
      );
      expect((yield* slow.go).next).toEqual(Option.some(30_000 + RETRY_AFTER_MS));
    }),
  );

  it.effect("asks the store nothing where the pass says when: a limit's time stands", () =>
    Effect.gen(function* () {
      const busy = Effect.fail(new Store.StoreError({ message: "the store is busy" }));
      const limited = run([answer({ limited: Option.some(900_000) })], busy);
      expect((yield* limited.go).next).toEqual(Option.some(900_000));
      expect(limited.stale).toEqual([]);
      const atOnce = run([progress], busy);
      expect((yield* atOnce.go).next).toEqual(Option.some(PASS_GAP_MS));
      expect(atOnce.stale).toEqual([]);
    }),
  );
});

describe("the wiring's adapters", () => {
  const PR = 7 as PrNumber;
  const T0 = 1_000_000;
  const done = (status: "failed" | "approved") => ({
    status,
    error: status === "failed" ? Option.some("it failed") : Option.none(),
    refused: false,
    ranOut: Option.none<Review.RanOut>(),
    summary: "",
    findings: [],
    asked: [],
  });

  it.effect(
    "conclude and end a review with the line they are handed; list, time, try and settle a post",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const repo = yield* Store.RepoStore;
        const r = yield* store.startReview(
          PR,
          "a".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, T0));
        const said = { pr: PR, kind: "review-approved", message: "cleared", key: endKey(r.id, 1) };
        expect(
          yield* concluded(store, repo)(
            c,
            { kind: "claim", claim: c.claim },
            { kind: "done", done: done("approved"), settles: [] },
            said,
            T0 + 1,
          ),
        ).toBe(true);
        const p = postPass(store, repo);
        expect(yield* p.postsDue).toEqual([{ review: r.id, end: 1 }]);
        expect(yield* p.owedSince({ review: r.id, end: 1 })).toEqual(Option.some(T0 + 1));
        // Owed again after a drop: owed since the later of its end's line and then; with no line,
        // since then.
        expect(yield* p.owedSince({ review: r.id, end: 1, owedAt: T0 + 50 })).toEqual(
          Option.some(T0 + 50),
        );
        expect(yield* p.owedSince({ review: r.id, end: 1, owedAt: T0 - 50 })).toEqual(
          Option.some(T0 + 1),
        );
        expect(yield* p.owedSince({ review: r.id, end: 9, owedAt: T0 + 50 })).toEqual(
          Option.some(T0 + 50),
        );
        expect(yield* p.owedSince({ review: r.id, end: 9 })).toEqual(Option.none());
        expect(yield* p.tried({ review: r.id, end: 1 }, T0 + 2)).toBe(true);
        expect(yield* p.postsDue).toEqual([{ review: r.id, end: 1, triedAt: T0 + 2 }]);
        const posted = {
          pr: PR,
          kind: "review-posted",
          message: "posted",
          key: postKey(r.id, 1),
        };
        expect(yield* settle(store, repo)(r.id, 1, T0 + 3, posted)).toBe(true);
        expect(yield* p.postsDue).toEqual([]);
        expect(yield* repo.recordedAt(postKey(r.id, 1))).toEqual(Option.some(T0 + 3));
        // Its worker's failed end, under its claim.
        const s = yield* store.startReview(
          8 as PrNumber,
          "b".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const d = Option.getOrThrow(yield* store.claimReview(LEASE_MS, T0));
        expect(d.id).toBe(s.id);
        const line = {
          pr: 8 as PrNumber,
          kind: "review-failed",
          message: "it failed",
          key: endKey(s.id, 1),
        };
        expect(yield* failed(store, repo)(d, done("failed"), line, T0 + 4)).toBe(true);
        expect(yield* repo.recordedAt(endKey(s.id, 1))).toEqual(Option.some(T0 + 4));
        expect((yield* repo.events(Option.none(), 10)).map((e) => e.kind)).toEqual([
          "review-failed",
          "review-posted",
          "review-approved",
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it("the PR's author from its read: none for one gone", () => {
    const now = {
      head: "h",
      fork: false,
      base: "main",
      trunk: "main",
      private: false,
      changedFiles: 1,
    };
    const pr = (
      author: Option.Option<{ login: string }>,
      requested: ReadonlyArray<{ login: string }> = [],
    ) =>
      ({
        details: { author, requestedReviewers: requested },
      }) as unknown as PullRequest.PullRequest;
    expect(postPull(now, pr(Option.some({ login: "ada" }), [{ login: "mona" }]))).toEqual({
      ...now,
      author: Option.some("ada"),
      requested: ["mona"],
    });
    expect(postPull(now, pr(Option.none()))).toEqual({
      ...now,
      author: Option.none(),
      requested: [],
    });
  });
});
