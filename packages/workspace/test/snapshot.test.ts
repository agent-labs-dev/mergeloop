// Statistics as one snapshot, capped groups, and pages of the lists.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "../src/Batch.ts";
import { everything, History, MAX_GROUPS, MAX_LANES } from "../src/History.ts";
import { type LaneRow, Projection, type ReviewRow } from "../src/Projection.ts";
import { by, exit, INSTALLATION, repo } from "./fixtures.ts";
import { Services, T0 } from "./support.ts";

const NOW = T0 + 1;

/** A merged exit of `login`'s, written behind the services' back: another Worker's write. */
const landed = (seq: number, login: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO exits (installation_id, repo_id, seq, trunk, pr, outcome, detail,
        summary, author_login, enqueued_at, duration_secs, steps, head, at)
      VALUES (1, 1, ${seq}, 'main', ${seq}, 'merged', '',
        ${JSON.stringify({ title: "", url: "", author: { login, avatar_url: "", bot: false }, created_at: "", head_ref: "", additions: 0, deletions: 0, changed_files: 0, review_decision: null, reviews: [], requested: [], checks: null })},
        ${login}, ${T0 - 5000}, 5, NULL, NULL, ${T0})`;
  });

/** `History` over a `Batch` that runs `before(call)` ahead of each batch it is given. */
const racing = <R>(before: (call: number) => Effect.Effect<unknown, unknown, R>) =>
  Effect.gen(function* () {
    const real = yield* Batch;
    let calls = 0;
    const context = yield* Effect.context<R>();
    const batch = Layer.succeed(
      Batch,
      Batch.of({
        run: (statements) =>
          Effect.andThen(
            Effect.orDie(Effect.provideContext(before(calls++), context)),
            real.run(statements),
          ),
      }),
    );
    return { layer: Layer.fresh(History.layer).pipe(Layer.provide(batch)), calls: () => calls };
  });

const developers = Effect.gen(function* () {
  return yield* (yield* History).developerStats(INSTALLATION, everything, 30, NOW);
});

describe("statistics", () => {
  it.effect("aChangeBetweenTheReadsIsReadAgainNotMixed", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* landed(1, "ann");
      // Between the first read of the authors and the batch, bob's first exit lands.
      const r = yield* racing((call) => (call === 0 ? landed(2, "bob") : Effect.void));
      const devs = yield* Effect.provide(developers, r.layer);
      expect(devs.rows.map((d) => [d.author.login, d.merged])).toEqual([
        ["ann", 1],
        ["bob", 1],
      ]);
      expect(r.calls()).toBe(2);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("historyThatKeepsChangingFailsRatherThanMixing", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* landed(1, "ann");
      const r = yield* racing((call) => landed(10 + call, `dev${call}`));
      const e = yield* Effect.flip(Effect.provide(developers, r.layer));
      expect(e.message).toContain("three reads");
    }).pipe(Effect.provide(Services)),
  );

  it.effect("theLargestGroupsAreKeptAndTheRestFlagged", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      const p = yield* Projection;
      // MAX_GROUPS authors of two exits each, and five of one.
      const rows = [
        ...Array.from({ length: MAX_GROUPS }, (_, i) => [
          exit(1, 2 * i + 1, 2 * i + 1, "merged", { summary: by(`big${i}`), enqueuedAt: T0 - 1 }),
          exit(1, 2 * i + 2, 2 * i + 2, "ejected", { summary: by(`big${i}`) }),
        ]).flat(),
        ...Array.from({ length: 5 }, (_, i) =>
          exit(1, 10_000 + i, 10_000 + i, "merged", { summary: by(`small${i}`) }),
        ),
      ];
      yield* p.apply(rows);
      const devs = yield* developers;
      expect(devs.truncated).toBe(true);
      expect(devs.rows.length).toBe(MAX_GROUPS);
      expect(devs.rows.some((d) => d.author.login.startsWith("small"))).toBe(false);
      // Sorted by login, as Rust's.
      const logins = devs.rows.map((d) => d.author.login);
      expect(logins).toEqual([...logins].sort());
      const stats = yield* (yield* History).exitStats(INSTALLATION, everything, 30, 0, NOW);
      expect([stats.truncated, stats.rows.at(-1)?.merged]).toEqual([false, MAX_GROUPS + 5]);
    }).pipe(Effect.provide(Services)),
  );
});

const laneRow = (trunk: string, version = 1): LaneRow => ({
  _tag: "Lane",
  installationId: INSTALLATION,
  repoId: 1,
  trunk,
  lane: Option.some(Lane.emptyLane),
  version,
  at: T0,
});

const review = (reviewId: number, createdAt: number): ReviewRow => ({
  _tag: "Review",
  installationId: INSTALLATION,
  repoId: 1,
  reviewId,
  number: reviewId,
  status: "approved",
  answered: false,
  waitedSecs: Option.none(),
  findings: [],
  answers: {},
  createdAt,
  version: 1,
});

describe("pages", () => {
  it.effect("lanesPageByRepoAndTrunk", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply(
        Array.from({ length: MAX_LANES + 2 }, (_, i) => laneRow(`t${i}`)),
      );
      const h = yield* History;
      const first = yield* h.lanes(INSTALLATION, MAX_LANES, Option.none());
      expect(first.rows.length).toBe(MAX_LANES);
      const second = yield* h.lanes(INSTALLATION, MAX_LANES, first.next);
      expect([second.rows.map((l) => l.trunk), second.next]).toEqual([["t5", "t6"], Option.none()]);
      expect((yield* Effect.flip(h.lanes(INSTALLATION, MAX_LANES + 1, Option.none())))._tag).toBe(
        "StoreError",
      );
    }).pipe(Effect.provide(Services)),
  );

  it.effect("reviewsPageNewestFirstEvenInOneMillisecond", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        review(1, T0),
        review(2, T0),
        review(3, T0),
        review(4, T0 - 1),
      ]);
      const h = yield* History;
      const ids: Array<number> = [];
      let after = Option.none<{ createdAt: number; repoId: number; reviewId: number }>();
      for (let i = 0; i < 5; i++) {
        const page = yield* h.reviewsSince(INSTALLATION, 30, NOW, 2, after);
        ids.push(...page.rows.map((r) => r.reviewId));
        if (Option.isNone(page.next)) break;
        after = page.next;
      }
      expect(ids).toEqual([3, 2, 1, 4]);
      const ofPrs = yield* h.reviewsOfPrsSince(INSTALLATION, 30, NOW, 3, Option.none());
      expect([ofPrs.rows.length, Option.isSome(ofPrs.next)]).toEqual([3, true]);
    }).pipe(Effect.provide(Services)),
  );
});
