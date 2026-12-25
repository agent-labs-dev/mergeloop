import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { TABLE_COLUMNS } from "../src/internal.ts";
import {
  HEARD_DDL,
  migrate,
  migrateWith,
  migrations,
  REPO_STORE_DDL,
  STACK_UNSETTLED_DDL,
} from "../src/Migrations.ts";
import { RepoStore } from "../src/RepoStore.ts";
import { ReviewStore } from "../src/ReviewStore.ts";
import { DO_MAX_STATEMENT_BYTES, exec, Sqlite, seen } from "./support.ts";

/** The text of a migration as deployed, which never changes after. */
const digest = (ddl: ReadonlyArray<string>) =>
  createHash("sha256").update(JSON.stringify(ddl)).digest("hex");

/** A label head written with a time and one without, as `main`'s server writes it, read back. */
const useLabelHeads = Effect.gen(function* () {
  const store = yield* RepoStore;
  yield* store.setLabelHead(7, "mp", "a", 10);
  yield* store.setLabelHead(8, "mp", "b");
  expect(yield* store.labelling(7, "mp")).toEqual(Option.some({ head: "a", at: Option.some(10) }));
  expect(yield* store.labelling(8, "mp")).toEqual(Option.some({ head: "b", at: Option.none() }));
}).pipe(Effect.provide(RepoStore.layer));

/** A migration of one statement. */
const ddl = (statement: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(statement);
  });

/** `n` migrations of one small table each. */
const many = (n: number) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [
      `${i + 1}_t${i + 1}`,
      ddl(`CREATE TABLE t${i + 1} (x INTEGER)`),
    ]),
  );

// `main`'s, as deployed.
const REPO_STORE_DIGEST = "f3264a02e97e0db54bc7e05b6d328e7db1d0b638baa4d526dfad0c3f29a0bbe3";
const HEARD_DIGEST = "8adb11d69224c1772c51a969cb4e2ffccc8660a6d69b653fffa0875cd0c8cbd1";

describe("Migrations", () => {
  it.effect("applyOnceAndAgainSafely", () =>
    Effect.gen(function* () {
      expect(yield* migrate).toEqual([
        [1, "repo_store"],
        [2, "heard"],
        [3, "queue_steps"],
        [4, "outbox_effects"],
        [5, "prep"],
        [6, "flakes"],
        [7, "job_asked"],
        [8, "stack_records"],
        [9, "review_attempts"],
        [10, "attempt_delivery"],
        [11, "review_post"],
        [12, "review_ends"],
        [13, "review_post_tried"],
        [14, "review_backoff"],
        [15, "stack_unsettled"],
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      const tables = (yield* exec(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )) as ReadonlyArray<{ name: string }>;
      expect(tables.map((t) => t.name)).toEqual([
        "events",
        "exits",
        "flakes",
        "fork_waits",
        "gh_prs",
        "gh_repo",
        "gh_repo_reads",
        "gh_value_prefixes",
        "gh_values",
        "heard_deliveries",
        "heard_facts",
        "job_errors",
        "jobs",
        "label_heads",
        "label_reads",
        "lane_runs",
        "lanes",
        "merged_recently",
        "meta",
        "migrations",
        "outbox",
        "prep_marks",
        "review_attempts",
        "review_findings",
        "review_questions",
        "reviews",
        "stack_records",
        "sticky_comments",
        "wakeups",
      ]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it("neverChangeOnceDeployed", () => {
    // `main` deployed the first two: their text is fixed, and a later column comes in a later one.
    expect(digest(REPO_STORE_DDL)).toBe(REPO_STORE_DIGEST);
    expect(digest(HEARD_DDL)).toBe(HEARD_DIGEST);
  });

  it.effect("refuseALabelWriteWithNoBaseline", () =>
    Effect.gen(function* () {
      yield* migrate;
      const insert = (decided: number | null, after: number | null) =>
        Effect.exit(
          exec(
            "INSERT INTO outbox (pr, op, next_at, at, decided, after_count) VALUES (1, '{}', 0, 0, ?, ?)",
            decided,
            after,
          ),
        );
      expect(Exit.isSuccess(yield* insert(5, 3))).toBe(true);
      expect(Exit.isSuccess(yield* insert(null, null))).toBe(true);
      expect(Exit.isFailure(yield* insert(5, null))).toBe(true);
      expect(Exit.isFailure(yield* insert(null, 3))).toBe(true);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("bringTheLabelHeadsUpToDateFromMainsMigrations", () =>
    Effect.gen(function* () {
      yield* migrateWith({
        "1_repo_store": migrations["1_repo_store"],
        "2_heard": migrations["2_heard"],
      });
      yield* exec("INSERT INTO label_heads (pr, label, head_sha) VALUES (9, 'mp', 'old')");
      expect(yield* migrate).toEqual([
        [3, "queue_steps"],
        [4, "outbox_effects"],
        [5, "prep"],
        [6, "flakes"],
        [7, "job_asked"],
        [8, "stack_records"],
        [9, "review_attempts"],
        [10, "attempt_delivery"],
        [11, "review_post"],
        [12, "review_ends"],
        [13, "review_post_tried"],
        [14, "review_backoff"],
        [15, "stack_unsettled"],
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      yield* useLabelHeads;
      const old = yield* Effect.gen(function* () {
        return yield* (yield* RepoStore).labelling(9, "mp");
      }).pipe(Effect.provide(RepoStore.layer));
      // A row from before the time was kept has none.
      expect(old).toEqual(Option.some({ head: "old", at: Option.none() }));
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("addTheStackRecordsToAStoreWithRows", () =>
    Effect.gen(function* () {
      const {
        "8_stack_records": _,
        "9_review_attempts": __,
        "10_attempt_delivery": ___,
        "11_review_post": ____,
        "12_review_ends": _____,
        "13_review_post_tried": ______,
        "14_review_backoff": _______,
        "15_stack_unsettled": ________,
        "16_heard_replies": _16,
        "17_review_post_begun": p17,
        "18_review_post_reowe": p18,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO jobs (id, trunk, pr, spec, started_at, deadline, asked) VALUES ('j', 'main', 1, '{}', 0, 9, 'q/1/1/0')",
      );
      expect(yield* migrate).toEqual([
        [8, "stack_records"],
        [9, "review_attempts"],
        [10, "attempt_delivery"],
        [11, "review_post"],
        [12, "review_ends"],
        [13, "review_post_tried"],
        [14, "review_backoff"],
        [15, "stack_unsettled"],
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      // The rows it found stand; the new table starts empty.
      expect(yield* exec("SELECT id, asked FROM jobs")).toEqual([{ id: "j", asked: "q/1/1/0" }]);
      expect(yield* exec("SELECT id FROM stack_records")).toEqual([]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("addTheReviewAttemptsToAStoreWithRows", () =>
    Effect.gen(function* () {
      const {
        "9_review_attempts": _,
        "10_attempt_delivery": __,
        "11_review_post": ___,
        "12_review_ends": ____,
        "13_review_post_tried": _____,
        "14_review_backoff": ______,
        "15_stack_unsettled": _______,
        "16_heard_replies": _16,
        "17_review_post_begun": p17,
        "18_review_post_reowe": p18,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO reviews (number, head_sha, created_at, updated_at) VALUES (7, 'h', 0, 0)",
      );
      expect(yield* migrate).toEqual([
        [9, "review_attempts"],
        [10, "attempt_delivery"],
        [11, "review_post"],
        [12, "review_ends"],
        [13, "review_post_tried"],
        [14, "review_backoff"],
        [15, "stack_unsettled"],
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      expect(yield* exec("SELECT number, head_sha FROM reviews")).toEqual([
        { number: 7, head_sha: "h" },
      ]);
      expect(yield* exec("SELECT review FROM review_attempts")).toEqual([]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("takeAReviewsAttemptsWithItAndRefuseAnAttemptOfNone", () =>
    Effect.gen(function* () {
      yield* migrate;
      yield* exec(
        "INSERT INTO reviews (id, number, head_sha, created_at, updated_at) VALUES (1, 7, 'h', 0, 0)",
      );
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (1, 'review', '', 1, 5)",
      );
      const insert = (
        review: number,
        kind: string,
        question: string,
        attempt: number,
        at: number,
        concluded: number | null,
      ) =>
        Effect.exit(
          exec(
            "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at, concluded_at) VALUES (?, ?, ?, ?, ?, ?)",
            review,
            kind,
            question,
            attempt,
            at,
            concluded,
          ),
        );
      // Of no review, of no kind, a review's with a question, an answer's without, attempt 0, a
      // time before none, concluded before it was awaited: each refused.
      for (const bad of [
        insert(2, "review", "", 1, 5, null),
        insert(1, "rerun", "", 2, 5, null),
        insert(1, "review", "q1", 2, 5, null),
        insert(1, "answer", "", 2, 5, null),
        insert(1, "review", "", 0, 5, null),
        insert(1, "review", "", 2, -1, null),
        insert(1, "review", "", 2, 5, 4),
      ])
        expect(Exit.isFailure(yield* bad)).toBe(true);
      expect(Exit.isSuccess(yield* insert(1, "answer", "q1", 1, 5, 6))).toBe(true);
      // The review gone, its attempts go with it.
      yield* exec("DELETE FROM reviews WHERE id = 1");
      expect(yield* exec("SELECT review FROM review_attempts")).toEqual([]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("keepADeliveryOnAnAttemptItConcludedAndDueOnlyForAReviewsKept", () =>
    Effect.gen(function* () {
      // At 9, with an attempt awaited: migration 10 keeps it, with nothing delivered, none due.
      const {
        "10_attempt_delivery": _,
        "11_review_post": __,
        "12_review_ends": ___,
        "13_review_post_tried": ____,
        "14_review_backoff": _____,
        "15_stack_unsettled": ______,
        "16_heard_replies": _16,
        "17_review_post_begun": p17,
        "18_review_post_reowe": p18,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO reviews (id, number, head_sha, created_at, updated_at) VALUES (1, 7, 'h', 0, 0)",
      );
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (1, 'review', '', 1, 5)",
      );
      expect(yield* migrate).toEqual([
        [10, "attempt_delivery"],
        [11, "review_post"],
        [12, "review_ends"],
        [13, "review_post_tried"],
        [14, "review_backoff"],
        [15, "stack_unsettled"],
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      expect(yield* exec("SELECT attempt, delivery, conclusion_due FROM review_attempts")).toEqual([
        { attempt: 1, delivery: null, conclusion_due: 0 },
      ]);
      const insert = (
        kind: string,
        question: string,
        attempt: number,
        concluded: number | null,
        delivery: string | null,
        due: number,
      ) =>
        Effect.exit(
          exec(
            "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at, concluded_at, delivery, conclusion_due) VALUES (1, ?, ?, ?, 5, ?, ?, ?)",
            kind,
            question,
            attempt,
            concluded,
            delivery,
            due,
          ),
        );
      // A delivery not concluded, one that is no JSON, an end due with no delivery, an answer's
      // end due, a due that is neither: each refused.
      for (const bad of [
        insert("review", "", 2, null, "{}", 0),
        insert("review", "", 3, 6, "not json", 0),
        insert("review", "", 4, 6, null, 1),
        insert("answer", "q1", 1, 6, "{}", 1),
        insert("review", "", 5, 6, "{}", 2),
      ])
        expect(Exit.isFailure(yield* bad)).toBe(true);
      expect(Exit.isSuccess(yield* insert("review", "", 6, 6, "{}", 1))).toBe(true);
      expect(Exit.isSuccess(yield* insert("answer", "q1", 2, 6, "{}", 0))).toBe(true);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("oweNoPostOnAReviewItFindsAndRefuseAPostDueThatIsNeither", () =>
    Effect.gen(function* () {
      const {
        "11_review_post": _,
        "12_review_ends": __,
        "13_review_post_tried": ___,
        "14_review_backoff": ____,
        "15_stack_unsettled": _____,
        "16_heard_replies": _16,
        "17_review_post_begun": p17,
        "18_review_post_reowe": p18,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO reviews (id, number, head_sha, status, created_at, updated_at) VALUES (1, 7, 'h', 'approved', 0, 0)",
      );
      expect(yield* migrate).toEqual([
        [11, "review_post"],
        [12, "review_ends"],
        [13, "review_post_tried"],
        [14, "review_backoff"],
        [15, "stack_unsettled"],
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      expect(yield* exec("SELECT id, status, post_due FROM reviews")).toEqual([
        { id: 1, status: "approved", post_due: 0 },
      ]);
      expect(Exit.isFailure(yield* Effect.exit(exec("UPDATE reviews SET post_due = 2")))).toBe(
        true,
      );
      // Owed only by a review that ended: on an ended one taken, on an open one refused.
      expect(Exit.isSuccess(yield* Effect.exit(exec("UPDATE reviews SET post_due = 1")))).toBe(
        true,
      );
      expect(
        Exit.isFailure(yield* Effect.exit(exec("UPDATE reviews SET status = 'pending'"))),
      ).toBe(true);
      // The posts owed are found by their own index.
      expect(
        yield* exec(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'reviews_post_due'",
        ),
      ).toEqual([{ name: "reviews_post_due" }]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("countNoEndOnAReviewItFindsAndRefuseACountBelowNone", () =>
    Effect.gen(function* () {
      const {
        "12_review_ends": _,
        "13_review_post_tried": __,
        "14_review_backoff": ___,
        "15_stack_unsettled": ____,
        "16_heard_replies": _16,
        "17_review_post_begun": p17,
        "18_review_post_reowe": p18,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO reviews (id, number, head_sha, status, created_at, updated_at) VALUES (1, 7, 'h', 'approved', 0, 0)",
      );
      expect(yield* migrate).toEqual([
        [12, "review_ends"],
        [13, "review_post_tried"],
        [14, "review_backoff"],
        [15, "stack_unsettled"],
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      expect(yield* exec("SELECT id, ends FROM reviews")).toEqual([{ id: 1, ends: 0 }]);
      expect(Exit.isFailure(yield* Effect.exit(exec("UPDATE reviews SET ends = -1")))).toBe(true);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("keepNoEndTryNorWaitOnRowsItFindsAndRefuseTimesBelowNone", () =>
    Effect.gen(function* () {
      const {
        "14_review_backoff": _,
        "15_stack_unsettled": __,
        "16_heard_replies": _16,
        "17_review_post_begun": p17,
        "18_review_post_reowe": p18,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO reviews (id, number, head_sha, status, created_at, updated_at) VALUES (1, 7, 'h', 'running', 0, 0)",
      );
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (1, 'review', '', 1, 0)",
      );
      expect(yield* migrate).toEqual([
        [14, "review_backoff"],
        [15, "stack_unsettled"],
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      expect(yield* exec("SELECT waiting_since FROM reviews")).toEqual([{ waiting_since: null }]);
      expect(
        yield* exec("SELECT conclusion_wait, conclusion_next_at FROM review_attempts"),
      ).toEqual([{ conclusion_wait: null, conclusion_next_at: null }]);
      for (const bad of [
        "UPDATE reviews SET waiting_since = -1",
        "UPDATE review_attempts SET conclusion_wait = 0",
        "UPDATE review_attempts SET conclusion_next_at = -1",
      ])
        expect(Exit.isFailure(yield* Effect.exit(exec(bad))), bad).toBe(true);
      expect(
        Exit.isSuccess(
          yield* Effect.exit(
            exec("UPDATE review_attempts SET conclusion_wait = 60000, conclusion_next_at = 5"),
          ),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("keepNoPostTryOnAReviewItFindsAndRefuseATimeBelowNone", () =>
    Effect.gen(function* () {
      const {
        "13_review_post_tried": _,
        "14_review_backoff": __,
        "15_stack_unsettled": ___,
        "16_heard_replies": _16,
        "17_review_post_begun": p17,
        "18_review_post_reowe": p18,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO reviews (id, number, head_sha, status, created_at, updated_at, post_due) VALUES (1, 7, 'h', 'approved', 0, 0, 1)",
      );
      expect(yield* migrate).toEqual([
        [13, "review_post_tried"],
        [14, "review_backoff"],
        [15, "stack_unsettled"],
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      expect(yield* exec("SELECT id, post_due, post_tried_at FROM reviews")).toEqual([
        { id: 1, post_due: 1, post_tried_at: null },
      ]);
      expect(
        Exit.isFailure(yield* Effect.exit(exec("UPDATE reviews SET post_tried_at = -1"))),
      ).toBe(true);
      expect(Exit.isSuccess(yield* Effect.exit(exec("UPDATE reviews SET post_tried_at = 5")))).toBe(
        true,
      );
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("indexTheStackRunsNotSettledOverTheRowsItFinds", () =>
    Effect.gen(function* () {
      const {
        "15_stack_unsettled": _,
        "16_heard_replies": _16,
        "17_review_post_begun": p17,
        "18_review_post_reowe": p18,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO jobs (id, trunk, pr, spec, started_at, deadline) VALUES ('j', 'main', 10, '{}', 0, 9)",
      );
      yield* exec(
        "INSERT INTO stack_records (id, version, record, settled) VALUES ('j', 2, '{}', 0), ('k', 3, '{}', 1)",
      );
      expect(yield* migrate).toEqual([
        [15, "stack_unsettled"],
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      // The rows it found stand, and the runs not settled are read by the new index.
      expect(yield* exec("SELECT id, version, settled FROM stack_records ORDER BY id")).toEqual([
        { id: "j", version: 2, settled: 0 },
        { id: "k", version: 3, settled: 1 },
      ]);
      expect(yield* exec("SELECT id FROM jobs")).toEqual([{ id: "j" }]);
      expect(
        yield* exec(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'stack_records_unsettled'",
        ),
      ).toEqual([{ name: "stack_records_unsettled" }]);
      expect(
        yield* exec(
          "SELECT id FROM stack_records INDEXED BY stack_records_unsettled WHERE settled = 0",
        ),
      ).toEqual([{ id: "j" }]);
      // Run again over a store that has it, it is the same.
      yield* exec(STACK_UNSETTLED_DDL[0] ?? "");
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("keepEveryFactAndItsGenerationAsItWidensTheKindsToReplies", () =>
    Effect.gen(function* () {
      const {
        "16_heard_replies": _,
        "17_review_post_begun": _17,
        "18_review_post_reowe": _18,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO heard_facts (pr, kind, label, head, delivery, heard_at) VALUES (3, 'pushed', '', 'h', 'd1', 5), (4, 'labeled', 'mp', '', 'd2', 6)",
      );
      // The latest given since dropped: the sequence is ahead of every row kept.
      yield* exec(
        "INSERT INTO heard_facts (pr, kind, label, head, delivery, heard_at) VALUES (5, 'pushed', '', 'g', 'd3', 7)",
      );
      yield* exec("DELETE FROM heard_facts WHERE pr = 5");
      expect(yield* migrate).toEqual([
        [16, "heard_replies"],
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      expect(
        yield* exec(
          "SELECT gen, pr, kind, label, head, note, delivery FROM heard_facts ORDER BY gen",
        ),
      ).toEqual([
        { gen: 1, pr: 3, kind: "pushed", label: "", head: "h", note: "", delivery: "d1" },
        { gen: 2, pr: 4, kind: "labeled", label: "mp", head: "", note: "", delivery: "d2" },
      ]);
      // A reply is a fact of its own kind now, its generation past every one given before.
      yield* exec(
        "INSERT INTO heard_facts (pr, kind, label, head, note, delivery, heard_at) VALUES (3, 'changes_requested', 'ann', 'c', 'fix it', 'd4', 8)",
      );
      expect(yield* exec("SELECT gen FROM heard_facts WHERE kind = 'changes_requested'")).toEqual([
        { gen: 4 },
      ]);
      const refused = yield* Effect.exit(
        exec(
          "INSERT INTO heard_facts (pr, kind, label, head, delivery, heard_at) VALUES (3, 'dismissed', '', '', 'd5', 9)",
        ),
      );
      expect(Exit.isFailure(refused)).toBe(true);
      expect(
        yield* exec(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'heard_facts' AND name LIKE 'heard_facts_by_%' ORDER BY name",
        ),
      ).toEqual([{ name: "heard_facts_by_age" }, { name: "heard_facts_by_kind" }]);
      const columns = (index: string) =>
        Effect.map(exec(`PRAGMA index_info('${index}')`), (rows) =>
          (rows as ReadonlyArray<{ name: string }>).map((r) => r.name),
        );
      expect(yield* columns("heard_facts_by_kind")).toEqual(["kind", "gen"]);
      expect(yield* columns("heard_facts_by_age")).toEqual(["heard_at"]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("markAPostItFindsOwedBegunAtItsEndAndNoOther", () =>
    Effect.gen(function* () {
      const {
        "17_review_post_begun": _,
        "18_review_post_reowe": _18,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO reviews (id, number, head_sha, status, created_at, updated_at, ends, post_due) VALUES (1, 7, 'h', 'failed', 0, 0, 2, 1), (2, 8, 'h', 'approved', 0, 0, 3, 0), (3, 9, 'h', 'running', 0, 0, 0, 0)",
      );
      expect(yield* migrate).toEqual([
        [17, "review_post_begun"],
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      // A try the limits held left no record before: the post owed counts as begun, at its end.
      expect(yield* exec("SELECT id, post_begun FROM reviews ORDER BY id")).toEqual([
        { id: 1, post_begun: 2 },
        { id: 2, post_begun: null },
        { id: 3, post_begun: null },
      ]);
      const refused = yield* Effect.exit(exec("UPDATE reviews SET post_begun = 0 WHERE id = 3"));
      expect(Exit.isFailure(refused)).toBe(true);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("readEveryPostFoundOwedSettledOrGivenUpAsNeverDroppedNorOwedAgain", () =>
    Effect.gen(function* () {
      const {
        "18_review_post_reowe": _,
        "19_review_trunk": _19,
        "20_review_question_replies": _20,
        ...before
      } = migrations;
      yield* migrateWith(before);
      // Owed and begun; settled; given up (which left only its line); owed and never begun.
      yield* exec(
        "INSERT INTO reviews (id, number, head_sha, status, created_at, updated_at, ends, post_due, post_begun) VALUES (1, 7, 'h', 'changes', 0, 0, 1, 1, 1), (2, 8, 'h', 'approved', 0, 0, 1, 0, NULL), (3, 9, 'h', 'failed', 0, 0, 2, 0, NULL), (4, 10, 'h', 'asks', 0, 0, 1, 1, NULL)",
      );
      expect(yield* migrate).toEqual([
        [18, "review_post_reowe"],
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      // None marked, none at any round, none owed again at any time.
      expect(
        yield* exec("SELECT id, post_ended, post_round, post_owed_at FROM reviews ORDER BY id"),
      ).toEqual(
        [1, 2, 3, 4].map((id) => ({ id, post_ended: null, post_round: 0, post_owed_at: null })),
      );
      yield* Effect.gen(function* () {
        const store = yield* ReviewStore;
        // A post owed goes on as before: its first round, owed since its end's line, begun as it was.
        expect(yield* store.postsDue).toEqual([
          { review: 1, end: 1, begun: true },
          { review: 4, end: 1 },
        ]);
        for (const id of [1, 2, 3, 4]) {
          const r = Option.getOrThrow(yield* store.review(id));
          expect([r.postEnded, r.postRound], `${id}`).toEqual([undefined, undefined]);
          // No drop it never had: none owed again.
          expect(yield* store.reowePost(id, 10), `${id}`).toBe(false);
        }
        // Dropped from here on, the owed one is owed again at its first round.
        expect(yield* store.postDone(4, 1, 11, "dropped")).toBe(true);
        expect(yield* store.reowePost(4, 12)).toBe(true);
        expect(yield* store.postsDue).toEqual([
          { review: 1, end: 1, begun: true },
          { review: 4, end: 1, round: 1, owedAt: 12 },
        ]);
      }).pipe(Effect.provide(ReviewStore.layer));
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("keepNoBranchOnTheReviewsItFindsAndRefuseAnEmptyOne", () =>
    Effect.gen(function* () {
      const { "19_review_trunk": _, "20_review_question_replies": _20, ...before } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO reviews (id, number, head_sha, status, created_at, updated_at) VALUES (1, 7, 'h', 'approved', 0, 0)",
      );
      yield* exec("INSERT INTO review_findings (review, position, finding) VALUES (1, 0, '{}')");
      expect(yield* migrate).toEqual([
        [19, "review_trunk"],
        [20, "review_question_replies"],
      ]);
      expect(yield* migrate).toEqual([]);
      expect(yield* exec("SELECT id, trunk FROM reviews")).toEqual([{ id: 1, trunk: null }]);
      expect(yield* exec("SELECT review FROM review_findings")).toEqual([{ review: 1 }]);
      const refused = yield* Effect.exit(exec("UPDATE reviews SET trunk = '' WHERE id = 1"));
      expect(Exit.isFailure(refused)).toBe(true);
      yield* exec("UPDATE reviews SET trunk = 'main' WHERE id = 1");
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("oweNoReplyOnTheQuestionsItFindsAndRefuseOneThatIsNeither", () =>
    Effect.gen(function* () {
      const { "20_review_question_replies": _, ...before } = migrations;
      yield* migrateWith(before);
      yield* exec(
        "INSERT INTO reviews (id, number, head_sha, status, created_at, updated_at) VALUES (1, 7, 'h', 'changes', 0, 0)",
      );
      yield* exec(
        "INSERT INTO review_questions (review, position, id, finding, question, asked_by, answer) VALUES (1, 1, 'q1', 'f1', 'why?', 'ann', 'because')",
      );
      expect(yield* migrate).toEqual([[20, "review_question_replies"]]);
      expect(yield* migrate).toEqual([]);
      expect(
        yield* exec(
          "SELECT answer, asked_at, reply_due, reply_owed_at, reply_tried_at, reply_withdrew FROM review_questions",
        ),
      ).toEqual([
        {
          answer: "because",
          asked_at: null,
          reply_due: 0,
          reply_owed_at: null,
          reply_tried_at: null,
          reply_withdrew: 0,
        },
      ]);
      // A reply owed is owed since a time.
      for (const set of [
        "reply_due = 2",
        "reply_withdrew = 2",
        "asked_at = -1",
        "reply_owed_at = -1",
        "reply_due = 1",
      ])
        expect(
          Exit.isFailure(yield* Effect.exit(exec(`UPDATE review_questions SET ${set}`))),
          set,
        ).toBe(true);
      yield* exec("UPDATE review_questions SET reply_due = 1, reply_owed_at = 5");
      yield* Effect.gen(function* () {
        expect((yield* (yield* ReviewStore).owedDue).replies).toMatchObject([{ owedAt: 5 }]);
      }).pipe(Effect.provide(ReviewStore.layer));
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("bringTheLabelHeadsUpToDateFromNone", () =>
    Effect.gen(function* () {
      yield* migrate;
      yield* useLabelHeads;
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("leaveTheLabelHeadsUsableOnceAllRan", () =>
    Effect.gen(function* () {
      yield* migrate;
      expect(yield* migrate).toEqual([]);
      yield* useLabelHeads;
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("stayWithinADurableObjectsColumnLimit", () =>
    Effect.gen(function* () {
      yield* migrate;
      const columns = (yield* exec(
        `SELECT m.name AS name, count(*) AS n FROM sqlite_schema m, pragma_table_info(m.name)
         WHERE m.type = 'table' GROUP BY m.name`,
      )) as ReadonlyArray<{ name: string; n: number }>;
      expect(columns.every((c) => c.n <= 100)).toBe(true);
      expect(REPO_STORE_DDL.length).toBeGreaterThan(0);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("turnForeignKeysOnWhereTheyWereOff", () =>
    Effect.gen(function* () {
      yield* exec("PRAGMA foreign_keys = OFF");
      yield* migrate;
      const [row] = (yield* exec("PRAGMA foreign_keys")) as ReadonlyArray<{ foreign_keys: number }>;
      expect(row?.foreign_keys).toBe(1);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("leaveTheRepoRowInPlace", () =>
    Effect.gen(function* () {
      yield* migrate;
      yield* migrate;
      const rows = (yield* exec("SELECT id, changes, pruned_below FROM gh_repo")) as ReadonlyArray<
        Record<string, number>
      >;
      expect(rows.map((r) => ({ ...r }))).toEqual([{ id: 1, changes: 0, pruned_below: 0 }]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("areHeldToADurableObjectsLimitsFromTheFirstStatement", () =>
    Effect.gen(function* () {
      const before = seen.statements;
      yield* migrate;
      // The pragma, the table, the DDL and the row: every one passed the limit.
      expect(seen.statements - before).toBeGreaterThan(REPO_STORE_DDL.length);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("applyAHundredAndTwentyPendingWithinTheLimits", () =>
    Effect.gen(function* () {
      const applied = yield* migrateWith(many(120));
      expect(applied.length).toBe(120);
      const [row] = (yield* exec("SELECT count(*) AS n FROM migrations")) as ReadonlyArray<{
        n: number;
      }>;
      expect(row?.n).toBe(120);
      expect(yield* migrateWith(many(121))).toEqual([[121, "t121"]]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("whereEffectsMigratorBindsTooManyParameters", () =>
    Effect.gen(function* () {
      // What `migrateWith` replaces: one insert of every pending row passes 100 parameters.
      const run = Migrator.make({})({ loader: Migrator.fromRecord(many(51)), table: "migrations" });
      const exit = yield* Effect.exit(run);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "")).toContain(
        "a Durable Object refuses 102 parameters",
      );
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("keepAFailedMigrationsPredecessors", () =>
    Effect.gen(function* () {
      const records = {
        ...many(2),
        "3_bad": ddl("CREATE TABLE t1 (x INTEGER)"),
      };
      const failed = yield* Effect.flip(migrateWith(records));
      expect(failed.message).toContain('"3_bad"');
      const ids = (yield* exec("SELECT migration_id FROM migrations ORDER BY 1")) as ReadonlyArray<{
        migration_id: number;
      }>;
      expect(ids.map((r) => r.migration_id)).toEqual([1, 2]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it("haveNoStatementNearTheStatementLimit", () => {
    const widest = Math.max(
      ...[...REPO_STORE_DDL, ...HEARD_DDL].map((d) => new TextEncoder().encode(d).length),
    );
    expect(widest).toBeLessThan(DO_MAX_STATEMENT_BYTES / 10);
  });

  it.effect("nameEveryColumnTheSizeCheckCounts", () =>
    Effect.gen(function* () {
      yield* migrate;
      for (const [table, columns] of Object.entries(TABLE_COLUMNS)) {
        const rows = (yield* exec(
          "SELECT name FROM pragma_table_info(?) ORDER BY cid",
          table,
        )) as ReadonlyArray<{ name: string }>;
        expect(
          rows.map((r) => r.name),
          table,
        ).toEqual(columns);
      }
      const tables = (yield* exec(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'migrations'",
      )) as ReadonlyArray<{ name: string }>;
      expect(tables.map((t) => t.name).sort()).toEqual(Object.keys(TABLE_COLUMNS).sort());
    }).pipe(Effect.provide(Sqlite)),
  );
});
