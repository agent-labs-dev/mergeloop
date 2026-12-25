// The queue is the only writer of its tables: no source outside `packages/queue` (and the store
// that defines them) calls a writer of the pins, the lanes, the runs or their timers, or writes
// those tables in SQL. The door hands the queue what GitHub said (`Hosted.handOver`) instead.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..", "..");

/** Every TypeScript source under `dir`, tests and dependencies left out. */
const sources = (dir: string): Array<string> =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === "node_modules" || name === "test" || name.startsWith(".")) return [];
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith(".ts") ? [path] : [];
  });

/** The tables the queue writes, through its store (`packages/store`) and its steps' commits. */
const TABLES = [
  "label_heads",
  "lanes",
  "lane_runs",
  "wakeups",
  "jobs",
  "outbox",
  "fork_waits",
  "merged_recently",
  "job_errors",
  "sticky_comments",
  "stack_records",
];
// `events` and `exits` are left out: the workspace's projection on D1 has tables of those names,
// its own to write. The queue's are in the object's SQLite, which nothing outside it reaches.

/** The store's methods that write them: every one of `QueueStore` that is no read, and these. */
const QUEUE_STORE_READS = new Set([
  "wakeups",
  "nextWakeup",
  "run",
  "runs",
  "job",
  "jobsUnder",
  "jobsOfPr",
  "outbox",
  "due",
  "nextWrite",
  "failingSince",
  "failingUnder",
  "forkSpent",
  "stickyComment",
  "forkWait",
  "mergedRecently",
  "stackRecord",
  "unsettledStacks",
]);
const REPO_STORE_WRITERS = [
  "saveLane",
  "deleteLane",
  "record",
  "recordExit",
  "setLabelHead",
  "clearLabel",
  "clearLabelHead",
];

/** `QueueStore`'s methods, as its interface names them. */
const queueStoreMethods = () =>
  [
    ...readFileSync(join(ROOT, "packages", "store", "src", "QueueStore.ts"), "utf8").matchAll(
      /^ {4}readonly (\w+)/gm,
    ),
  ].map((m) => m[1] ?? "");

const writerCalls = () => {
  const names = [
    ...queueStoreMethods().filter((m) => !QUEUE_STORE_READS.has(m)),
    ...REPO_STORE_WRITERS,
  ];
  return new RegExp(`\\.(${names.join("|")})\\(`);
};

/** SQL that writes a queue table, however it is cased or broken over lines. */
const writerSql = new RegExp(
  `\\b(insert(\\s+or\\s+\\w+)?\\s+into|replace\\s+into|update|delete\\s+from)\\s+["\`']?(${TABLES.join("|")})\\b`,
  "i",
);

/**
 * Each line of `text` a writer is on: a call of the store's writers, in a file that reaches the
 * store (`RepoStore`, `QueueStore`), or SQL that writes a queue table, read across lines.
 */
const writersIn = (text: string): Array<number> => {
  const at = new Set<number>();
  if (/\b(RepoStore|QueueStore)\b/.test(text)) {
    const calls = writerCalls();
    text.split("\n").forEach((line, i) => {
      if (calls.test(line)) at.add(i + 1);
    });
  }
  for (const m of text.matchAll(new RegExp(writerSql.source, "gi"))) {
    at.add(text.slice(0, m.index).split("\n").length);
  }
  return [...at].sort((a, b) => a - b);
};

/** The queue, and the store that defines its tables: the writers' own homes. */
const HOMES = [join(ROOT, "packages", "queue"), join(ROOT, "packages", "store")];

const outside = () =>
  ["packages", "apps"].flatMap((top) =>
    readdirSync(join(ROOT, top))
      .map((name) => join(ROOT, top, name))
      .filter((dir) => !HOMES.includes(dir) && statSync(dir).isDirectory())
      .flatMap((dir) => (existsSync(join(dir, "src")) ? sources(join(dir, "src")) : [])),
  );

describe("the queue's tables", () => {
  it("haveNoWriterOutsideTheQueue", () => {
    const found = outside().flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return writersIn(text).map((line) => `${relative(ROOT, file)}:${line}`);
    });
    expect(found).toEqual([]);
  });

  it("areLookedForWhereTheyWouldBe", () => {
    // The scan reaches the server's sources.
    const files = outside().map((f) => relative(ROOT, f));
    expect(files).toContain("apps/server/src/Delivery.ts");
    expect(files).toContain("apps/server/src/RepoQueue.ts");
    // Every way a write could be put: each probe is found, on its line.
    const probes = [
      "      yield* store.setLabelHead(f.number, f.label, f.head);",
      "      yield* q.arm(TICK, now);",
      "      yield* q.enqueue(write);",
      "      yield* q.setStickyComment(1, 2);",
      "      yield* q.rememberMerged(1, 2);",
      "      yield* store.recordExit(exit);",
      "      sql`INSERT INTO\n        label_heads (pr) VALUES (1)`",
      "      sql`insert into lanes (trunk) values ('main')`",
      "      sql`REPLACE INTO wakeups VALUES (1)`",
      "      sql`INSERT OR REPLACE INTO merged_recently VALUES (1)`",
      "      sql`update job_errors set n = 1`",
      "      sql`DELETE\n FROM sticky_comments`",
      "      sql`delete from fork_waits`",
      '      sql`UPDATE "outbox" SET x = 1`',
      "      sql`INSERT INTO stack_records VALUES ('x', 1, '{}', 0)`",
      "      yield* q.writeStackRecord(id, 0, next);",
    ];
    for (const probe of probes) {
      expect(writersIn(`// a file of the RepoStore\n${probe}\n`), probe).toEqual([2]);
    }
    // Reads are not writes.
    expect(writersIn("q.wakeups; q.nextWakeup; sql`SELECT * FROM lanes`; store.lanes;")).toEqual(
      [],
    );
    // The interface was read: its writers are many.
    expect(queueStoreMethods().length).toBeGreaterThan(30);
  });
});

/** The review's tables, which the review gate writes through its store, beside the queue's. */
const REVIEW_TABLES = ["reviews", "review_findings", "review_questions", "review_attempts"];

/** `ReviewStore`'s methods that read: every other one writes. */
const REVIEW_STORE_READS = new Set([
  "review",
  "latestReview",
  "reviewAtHead",
  "latestReviews",
  "reviewsOf",
  "reviewsSince",
  "reviewsOfPrsSince",
  "isAttemptAwaited",
  "attemptHolds",
  "attemptsAwaiting",
  "deliveryDue",
  "endsDue",
  "postsDue",
  "dueAt",
  "workDueAt",
  "waitingSince",
]);

const reviewStoreWriters = () =>
  [
    ...readFileSync(join(ROOT, "packages", "store", "src", "ReviewStore.ts"), "utf8").matchAll(
      /^ {4}readonly (\w+)/gm,
    ),
  ]
    .map((m) => m[1] ?? "")
    .filter((m) => !REVIEW_STORE_READS.has(m));

const reviewWriterSql = new RegExp(
  `\\b(insert(\\s+or\\s+\\w+)?\\s+into|replace\\s+into|update|delete\\s+from)\\s+["\`']?(${REVIEW_TABLES.join("|")})\\b`,
  "i",
);

/** Each line of `text` a writer of the review's tables is on, as `writersIn` finds the queue's. */
const reviewWritersIn = (text: string): Array<number> => {
  const at = new Set<number>();
  if (/\bReviewStore\b/.test(text)) {
    const calls = new RegExp(`\\.(${reviewStoreWriters().join("|")})\\(`);
    text.split("\n").forEach((line, i) => {
      if (calls.test(line)) at.add(i + 1);
    });
  }
  for (const m of text.matchAll(new RegExp(reviewWriterSql.source, "gi"))) {
    at.add(text.slice(0, m.index).split("\n").length);
  }
  return [...at].sort((a, b) => a - b);
};

/** The review, and the store that defines its tables: the review's writers' homes. */
const REVIEW_HOMES = [join(ROOT, "packages", "review"), join(ROOT, "packages", "store")];

describe("the review's tables", () => {
  it("haveNoWriterOutsideTheReview", () => {
    const found = ["packages", "apps"]
      .flatMap((top) =>
        readdirSync(join(ROOT, top))
          .map((name) => join(ROOT, top, name))
          .filter((dir) => !REVIEW_HOMES.includes(dir) && statSync(dir).isDirectory())
          .flatMap((dir) => (existsSync(join(dir, "src")) ? sources(join(dir, "src")) : [])),
      )
      .flatMap((file) =>
        reviewWritersIn(readFileSync(file, "utf8")).map((l) => `${relative(ROOT, file)}:${l}`),
      );
    expect(found).toEqual([]);
  });

  it("areLookedForWhereTheyWouldBe", () => {
    const probes = [
      "      yield* store.startReview(1, h, id, since, now);",
      "      yield* reviews.carryReview(1, a, b, now);",
      "      yield* store.approveResolved(id, now);",
      "      yield* store.answerReview(id, a, now);",
      "      sql`INSERT INTO\n        reviews (number) VALUES (1)`",
      "      sql`update review_findings set x = 1`",
      "      sql`DELETE FROM review_questions`",
      "      sql`INSERT INTO review_attempts (review) VALUES (1)`",
      "      yield* reviews.attemptAwaited(at, now);",
      "      yield* reviews.attemptForgotten(at, claim);",
      "      yield* reviews.attemptConcluded(at, now);",
      "      yield* reviews.attemptDelivered(at, head, kept, end, now);",
      "      yield* reviews.concludeReview(id, by, end, now);",
      "      yield* reviews.postDone(id, claim, now);",
      "      yield* reviews.postTried(id, end, now);",
    ];
    for (const probe of probes) {
      expect(reviewWritersIn(`// a file of the ReviewStore\n${probe}\n`), probe).toEqual([2]);
    }
    expect(reviewWritersIn("store.latestReview(1); sql`SELECT * FROM reviews`;")).toEqual([]);
    expect(reviewStoreWriters().length).toBeGreaterThan(15);
  });
});
