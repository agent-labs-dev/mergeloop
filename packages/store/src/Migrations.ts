// The per-repo database's schema. Each repo's `RepoQueue` Durable Object holds one, and is its
// only writer. Derived from the Postgres tables after `crates/store/migrations/0035`, keyed by
// repo no longer: the database is the repo's.
//
// Conventions: times are INTEGER unix milliseconds; JSON is TEXT; booleans are INTEGER 0 or 1.
// Tables are STRICT, so a value of the wrong type fails as it did in Postgres instead of being
// stored under SQLite's type affinity.
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

const statements = (...ddl: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const statement of ddl) yield* sql.unsafe(statement);
  });

/** Each statement of the first migration: the DDL, in order. */
export const REPO_STORE_DDL: ReadonlyArray<string> = [
  // What the object knows of its repo: its installation, its name.
  `CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT`,

  // One lane per trunk: the serialized `Lane`. `version` counts its saves.
  `CREATE TABLE lanes (
    trunk TEXT PRIMARY KEY,
    lane TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
  ) STRICT`,

  // The queue's log. `effect_key` makes a write idempotent: a step replayed after a crash
  // records its event once. NULL never conflicts.
  `CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    pr INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    effect_key TEXT UNIQUE
  ) STRICT`,
  "CREATE INDEX events_by_pr ON events (pr, seq)",

  // Each time a PR left the queue. `joined_seq` is the `enqueued` event it left from, NULL for
  // a PR that left before it joined: what `hasLeft` compares, as times can tie.
  `CREATE TABLE exits (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    trunk TEXT NOT NULL,
    pr INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    detail TEXT NOT NULL,
    summary TEXT NOT NULL,
    enqueued_at INTEGER,
    steps TEXT,
    head TEXT,
    at INTEGER NOT NULL,
    joined_seq INTEGER
  ) STRICT`,
  "CREATE INDEX exits_by_pr ON exits (pr, seq)",

  // A fork PR's head when a label went on it.
  `CREATE TABLE label_heads (
    pr INTEGER NOT NULL,
    label TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    PRIMARY KEY (pr, label)
  ) STRICT`,

  // The repo's GitHub counters: one row, there for the life of the database, so they only
  // grow. `changes` counts the changes webhooks marked to the repo itself. Every PR or value
  // counter pruned was below `pruned_below`, and rows made since start there: a read that began
  // before a prune can never match a counter made after it.
  `CREATE TABLE gh_repo (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    changes INTEGER NOT NULL DEFAULT 0,
    changed_at INTEGER,
    pruned_below INTEGER NOT NULL DEFAULT 0
  ) STRICT`,
  "INSERT INTO gh_repo (id) VALUES (1)",
  `CREATE TRIGGER gh_repo_stays BEFORE DELETE ON gh_repo
    BEGIN SELECT RAISE(ABORT, 'gh_repo keeps its row: prune clears its reads'); END`,
  // What the queue last read of the repo itself, one row per part, so no part's size adds to
  // another's: `config` (the file's text, NULL for none) with `config_path`, and `labels`,
  // `repository` (JSON) with `codeowners:<i>`, each CODEOWNERS file's text in GitHub's order.
  // A part keeps the repo's `changes` its read began at, as `read`.
  `CREATE TABLE gh_repo_reads (
    part TEXT PRIMARY KEY,
    read INTEGER NOT NULL,
    read_at INTEGER NOT NULL,
    value TEXT
  ) STRICT`,
  `CREATE TABLE gh_prs (
    number INTEGER PRIMARY KEY,
    changes INTEGER NOT NULL DEFAULT 1,
    read INTEGER NOT NULL DEFAULT 0,
    node TEXT,
    changed_at INTEGER
  ) STRICT`,
  `CREATE TABLE gh_values (
    key TEXT PRIMARY KEY,
    changes INTEGER NOT NULL DEFAULT 0,
    changed_at INTEGER,
    read INTEGER,
    read_at INTEGER,
    value TEXT
  ) STRICT`,
  `CREATE TABLE gh_value_prefixes (
    prefix TEXT PRIMARY KEY,
    changed_at INTEGER NOT NULL
  ) STRICT`,

  // The agent's reviews, one per PR head.
  `CREATE TABLE reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    since_head TEXT,
    diff_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'running', 'asks', 'failed', 'approved', 'changes', 'stale')),
    claim INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    refused INTEGER NOT NULL DEFAULT 0 CHECK (refused IN (0, 1)),
    ran_out TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    author_attempts INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT '',
    asked TEXT NOT NULL DEFAULT '[]',
    answers TEXT NOT NULL DEFAULT '{}',
    answered_by TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    claimed_at INTEGER,
    retry_at INTEGER,
    nudged_at INTEGER,
    asked_at INTEGER,
    answered_at INTEGER,
    UNIQUE (number, head_sha)
  ) STRICT`,
  "CREATE INDEX reviews_by_pr ON reviews (number, id DESC)",
  "CREATE INDEX reviews_todo ON reviews (id) WHERE status IN ('pending', 'running')",
  "CREATE INDEX reviews_recent ON reviews (created_at)",

  // A review's findings, one row each in the review's order: a serialized `Judged`, with its
  // evidence capped. At most `FINDINGS_MAX` per review.
  `CREATE TABLE review_findings (
    review INTEGER NOT NULL REFERENCES reviews (id),
    position INTEGER NOT NULL,
    finding TEXT NOT NULL,
    PRIMARY KEY (review, position)
  ) STRICT`,

  // A review's questions: `position` 1, 2, … and `id` `q1`, `q2`, … in the review's order;
  // `seq` in the order asked, across reviews.
  `CREATE TABLE review_questions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    review INTEGER NOT NULL REFERENCES reviews (id),
    position INTEGER NOT NULL,
    id TEXT NOT NULL,
    finding TEXT NOT NULL,
    question TEXT NOT NULL,
    asked_by TEXT NOT NULL,
    answer TEXT,
    error TEXT,
    UNIQUE (review, position)
  ) STRICT`,
  "CREATE INDEX review_questions_open ON review_questions (review) WHERE answer IS NULL AND error IS NULL",
];

/**
 * Each statement of the second migration: what the repo's webhook deliveries left for the queue
 * to take (`Heard`), and the deliveries already applied, so a redelivery applies nothing twice.
 * Not yet deployed anywhere, so edited in place rather than followed by a third.
 */
export const HEARD_DDL: ReadonlyArray<string> = [
  // A fact a delivery stated of a PR: `pushed` (to `head`), `labeled` (`label` went on it). One
  // row per PR, kind and label; a new delivery for it replaces the row, so `gen`, which
  // AUTOINCREMENT never hands out twice, is the fact's generation. `label` and `head` are ''
  // where the kind has none. A fork PR's head when labeled is `label_heads`', not a fact here.
  `CREATE TABLE heard_facts (
    gen INTEGER PRIMARY KEY AUTOINCREMENT,
    pr INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pushed', 'labeled')),
    label TEXT NOT NULL,
    head TEXT NOT NULL,
    delivery TEXT NOT NULL,
    heard_at INTEGER NOT NULL,
    UNIQUE (pr, kind, label)
  ) STRICT`,
  "CREATE INDEX heard_facts_by_kind ON heard_facts (kind, gen)",
  "CREATE INDEX heard_facts_by_age ON heard_facts (heard_at)",
  // GitHub's id of each delivery applied here, while GitHub may still send it again.
  `CREATE TABLE heard_deliveries (
    delivery TEXT PRIMARY KEY,
    heard_at INTEGER NOT NULL
  ) STRICT`,
  "CREATE INDEX heard_deliveries_by_age ON heard_deliveries (heard_at)",
];

/**
 * Each statement of the third migration: what the queue's state machine keeps between its steps,
 * so a step that an eviction cut short runs again from what the last one committed.
 */
export const QUEUE_STEPS_DDL: ReadonlyArray<string> = [
  // When a label went on, as its `labeled` delivery says, in ms. NULL for a row written without
  // one: a retry mark, or a fork's head saved before the time was kept. Such a row is no labelling.
  "ALTER TABLE label_heads ADD COLUMN labelled_at INTEGER",

  // Every timer of the queue, by what it wakes: `tick`, `lane:<trunk>`, `wake`, `results`,
  // `outbox`. The object's one alarm is the earliest `at`.
  `CREATE TABLE wakeups (
    key TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  ) STRICT`,
  "CREATE INDEX wakeups_by_at ON wakeups (at, key)",

  // The job each lane runs, as JSON: where it is and what it waits for. One per lane at most.
  `CREATE TABLE lane_runs (
    trunk TEXT PRIMARY KEY,
    run TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
  ) STRICT`,

  // A sandbox job, under an id fixed before it starts, so a replayed start attaches to it.
  // `started` once the sandbox took it; `result` NULL until it reports or its deadline passes,
  // and then never written again.
  `CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    trunk TEXT NOT NULL,
    pr INTEGER NOT NULL,
    spec TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    deadline INTEGER NOT NULL,
    started INTEGER NOT NULL DEFAULT 0 CHECK (started IN (0, 1)),
    result TEXT,
    finished_at INTEGER
  ) STRICT`,
  "CREATE INDEX jobs_finished ON jobs (finished_at) WHERE finished_at IS NOT NULL",

  // GitHub writes no step reads back, made once their step's transaction commits: the status
  // comment, and from `4_outbox_effects` the queue's label writes and billing counts. A flat FIFO per PR: each PR's writes go out in `seq` order, and a
  // row goes once its write is done or dropped, or once it failed and a later write of its
  // `replaces` key takes its place. Nothing waits on it.
  `CREATE TABLE outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    pr INTEGER NOT NULL,
    op TEXT NOT NULL,
    replaces TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    at INTEGER NOT NULL
  ) STRICT`,
  "CREATE INDEX outbox_due ON outbox (next_at, seq)",
  "CREATE INDEX outbox_by_pr ON outbox (pr, seq)",

  // The PRs the queue merged, each until a few minutes on: a read of GitHub that still shows one
  // open takes it in no lane. GitHub's replicas lag a merge by seconds, more in an incident.
  `CREATE TABLE merged_recently (
    pr INTEGER PRIMARY KEY,
    until INTEGER NOT NULL
  ) STRICT`,

  // Since when the queue has waited for a fork PR's pin: the head its label went on at, which the
  // labeled webhook records. Rust's `Unpinned`, kept in memory there, and here across evictions.
  // A row goes when the PR joins or is dropped, or a read finds it no longer labeled.
  `CREATE TABLE fork_waits (
    pr INTEGER PRIMARY KEY,
    since INTEGER NOT NULL
  ) STRICT`,

  // Since when the job of a PR has been failing on errors outside it. Under the trunk
  // `FORK_FAILURES`, a fork PR's spend instead: `since` the time of the labelling it is counted
  // for, `spent` its jobs started and rebases since.
  `CREATE TABLE job_errors (
    trunk TEXT NOT NULL,
    pr INTEGER NOT NULL,
    since INTEGER NOT NULL,
    spent INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (trunk, pr)
  ) STRICT`,

  // The status comment MergeLoop keeps on each PR, once it exists: edited by its id after.
  `CREATE TABLE sticky_comments (
    pr INTEGER PRIMARY KEY,
    comment_id INTEGER NOT NULL
  ) STRICT`,
];

// The outbox's effects after a commit that ended or began an enqueue: a label write keeps its row
// once delivered, or refused for good, while reads of GitHub may not show it. `after_count` is
// where the PR's label history stood in the read the write was decided from: how many label events
// the PR had then, so its events from that index on are later. A label write has one from its
// insert (`decided` and `after_count` are both set or both not: the CHECK); a read showing the
// label changed later settles the row, and `claimed` is the event of its own write that did. A billing count goes as any write, in an order of its own. `outbox_due` takes
// only the writes still to make, so its scan passes no settled row.
//
// `label_reads`: each PR's count of label events at the queue's last read of it, only ever moved
// forward: the baseline of a write decided without a read of the PR in its own step.
const OUTBOX_EFFECTS_DDL = [
  "ALTER TABLE outbox ADD COLUMN decided INTEGER",
  "ALTER TABLE outbox ADD COLUMN delivered INTEGER",
  "ALTER TABLE outbox ADD COLUMN refused INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE outbox ADD COLUMN settled INTEGER",
  `ALTER TABLE outbox ADD COLUMN after_count INTEGER
    CHECK ((decided IS NULL) = (after_count IS NULL))`,
  "ALTER TABLE outbox ADD COLUMN claimed TEXT",
  `CREATE INDEX outbox_pending ON outbox (pr, seq)
    WHERE delivered IS NULL AND refused = 0 AND settled IS NULL`,
  "DROP INDEX outbox_due",
  `CREATE INDEX outbox_due ON outbox (next_at, seq)
    WHERE delivered IS NULL AND refused = 0 AND settled IS NULL`,
  `CREATE TABLE label_reads (
    pr INTEGER PRIMARY KEY,
    count INTEGER NOT NULL,
    at INTEGER NOT NULL
  ) STRICT`,
  "CREATE INDEX label_reads_at ON label_reads (at)",
];

// Getting a PR ready off the lane. Its jobs are rows of `jobs` under one key: `jobs_by_trunk`
// reads one key's rows without a scan of the lane's finished jobs.
//
// `prep_marks`: what getting ready knows of a PR's head, by kind, each with when, kept with the
// step that decides it: `conflict`, a conflict the lane found there that GitHub may not show yet;
// `left`, a head it left to the lane; `unavailable`, a head whose agent the provider would not
// run, and `why`; `since`, when its checks were first seen pending there.
const PREP_DDL = [
  "CREATE INDEX jobs_by_trunk ON jobs (trunk, started_at, id)",
  `CREATE TABLE prep_marks (
    pr INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('conflict', 'left', 'unavailable', 'since')),
    head TEXT NOT NULL,
    at INTEGER NOT NULL,
    why TEXT,
    PRIMARY KEY (pr, kind)
  ) STRICT`,
  "CREATE INDEX prep_marks_at ON prep_marks (at)",
];

// `flakes`: the failed jobs GitHub Actions ran again, by PR and the head they ran on, kept with the
// step that decides it: `refused`, a head on which GitHub ran none again, never asked again;
// `reran`, the jobs asked to run again there, as JSON, until its checks are read; `passed`, the
// note its checks passing made, for the comment the PR merges with.
const FLAKES_DDL = [
  `CREATE TABLE flakes (
    pr INTEGER NOT NULL,
    head TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('refused', 'reran', 'passed')),
    at INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (pr, head, kind)
  ) STRICT`,
];

// `jobs.asked`: the request of a job its sandbox was asked, by its requester's id, written before
// the ask is sent and kept: whether a start may have reached the sandbox, and as which request.
const JOB_ASKED_DDL = ["ALTER TABLE jobs ADD COLUMN asked TEXT"];

/**
 * A stack's run, by its queue job's id: its record as JSON, the version a write is made over, and
 * whether it is settled (nothing owed), for the sweep to find those that are not.
 */
const STACK_RECORDS_DDL = [
  `CREATE TABLE stack_records (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL CHECK (version > 0),
    record TEXT NOT NULL,
    settled INTEGER NOT NULL CHECK (settled IN (0, 1))
  ) STRICT`,
];

/**
 * The runs a review's worker asked of the job runner, each recorded as awaited before it is sent:
 * a review's attempt, or an answer's to one of its questions (`question`, none for a review's).
 * One a delivery ended is concluded; one whose count was taken back, as never held, is gone.
 * Rows go with their review.
 */
const REVIEW_ATTEMPTS_DDL = [
  `CREATE TABLE review_attempts (
    review INTEGER NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('review', 'answer')),
    question TEXT NOT NULL CHECK ((kind = 'review') = (question = '')),
    attempt INTEGER NOT NULL CHECK (attempt >= 1),
    awaited_at INTEGER NOT NULL CHECK (awaited_at >= 0),
    concluded_at INTEGER CHECK (concluded_at IS NULL OR concluded_at >= awaited_at),
    PRIMARY KEY (review, kind, question, attempt)
  ) STRICT`,
  "CREATE INDEX review_attempts_awaiting ON review_attempts (review) WHERE concluded_at IS NULL",
];

/**
 * What a delivery of an attempt brought, kept on its row as it concludes it (`delivery`), and
 * whether the review's end is still the conclusion's to take from it (`conclusion_due`): only a
 * review's, only of a delivery kept.
 */
const ATTEMPT_DELIVERY_DDL = [
  `ALTER TABLE review_attempts ADD COLUMN delivery TEXT
    CHECK (delivery IS NULL OR (concluded_at IS NOT NULL AND json_valid(delivery)))`,
  `ALTER TABLE review_attempts ADD COLUMN conclusion_due INTEGER NOT NULL DEFAULT 0
    CHECK (conclusion_due IN (0, 1)
      AND (conclusion_due = 0 OR (kind = 'review' AND delivery IS NOT NULL)))`,
  // One end due per review, kept by SQLite itself.
  "CREATE UNIQUE INDEX review_attempts_due ON review_attempts (review) WHERE conclusion_due = 1",
];

/**
 * Whether a concluded review's post to GitHub is still owed (`post_due`): set in the transaction
 * that concludes it, cleared once the post is made. A post owed is of one end: a review that is
 * not ended owes none, which SQLite keeps.
 */
const REVIEW_POST_DDL = [
  `ALTER TABLE reviews ADD COLUMN post_due INTEGER NOT NULL DEFAULT 0
    CHECK (post_due IN (0, 1)
      AND (post_due = 0 OR status IN ('approved', 'changes', 'asks', 'failed')))`,
  "CREATE INDEX reviews_post_due ON reviews (id) WHERE post_due = 1",
];

/**
 * How many ends a review has had (`ends`): moved on by each end the agent's review writes, and by
 * nothing else. A post owed is of the end it names, so a post fenced by it is settled for that
 * end alone, whatever else moves the review's claim.
 */
const REVIEW_ENDS_DDL = [
  "ALTER TABLE reviews ADD COLUMN ends INTEGER NOT NULL DEFAULT 0 CHECK (ends >= 0)",
];

/**
 * When the post owed was last tried and left owed (`post_tried_at`): written in its own small
 * write when a try leaves it owed (`postTried`, only while it is owed), and cleared by the doors
 * that settle or replace the post (`postDone`, an author's retry), which clear `post_due`. A
 * review comes to an end only owing no post, so its time is none then.
 */
const REVIEW_POST_TRIED_DDL = [
  "ALTER TABLE reviews ADD COLUMN post_tried_at INTEGER CHECK (post_tried_at IS NULL OR post_tried_at >= 0)",
];

/**
 * An end due's tries, on its attempt's row: the wait after its last failed try
 * (`conclusion_wait`), and when it is next due (`conclusion_next_at`), both none until a try
 * fails; written only while the end is due (`endTried`). And when a review last began waiting to
 * start (`waiting_since`): none reads as its `created_at`; set where a review starts waiting
 * again (a stale one revived, an author's retry, a run's delivery that retries it).
 */
const REVIEW_BACKOFF_DDL = [
  `ALTER TABLE review_attempts ADD COLUMN conclusion_wait INTEGER
    CHECK (conclusion_wait IS NULL OR conclusion_wait > 0)`,
  `ALTER TABLE review_attempts ADD COLUMN conclusion_next_at INTEGER
    CHECK (conclusion_next_at IS NULL OR conclusion_next_at >= 0)`,
  "ALTER TABLE reviews ADD COLUMN waiting_since INTEGER CHECK (waiting_since IS NULL OR waiting_since >= 0)",
];

/**
 * The runs of stacks not settled, read whole by the sweep: by a partial index, not a scan of every
 * record kept.
 */
export const STACK_UNSETTLED_DDL = [
  "CREATE INDEX IF NOT EXISTS stack_records_unsettled ON stack_records (id) WHERE settled = 0",
];

/**
 * A person's word on a PR, kept for the agent's review beside the queue's facts: four more kinds
 * of `heard_facts` (`approved`, `changes_requested`, `thread`, `said`), by whom in `label` and the
 * commit in `head`, and a request's note in `note`, '' for every other kind. SQLite cannot widen a
 * CHECK, so the table is made again, its rows and its sequence kept: no generation is given twice.
 */
export const HEARD_REPLIES_DDL = [
  `CREATE TABLE heard_facts_next (
    gen INTEGER PRIMARY KEY AUTOINCREMENT,
    pr INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN
      ('pushed', 'labeled', 'approved', 'changes_requested', 'thread', 'said')),
    label TEXT NOT NULL,
    head TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    delivery TEXT NOT NULL,
    heard_at INTEGER NOT NULL,
    UNIQUE (pr, kind, label)
  ) STRICT`,
  `INSERT INTO heard_facts_next (gen, pr, kind, label, head, delivery, heard_at)
    SELECT gen, pr, kind, label, head, delivery, heard_at FROM heard_facts`,
  "DELETE FROM sqlite_sequence WHERE name = 'heard_facts_next'",
  `INSERT INTO sqlite_sequence (name, seq)
    SELECT 'heard_facts_next', seq FROM sqlite_sequence WHERE name = 'heard_facts'`,
  "DROP TABLE heard_facts",
  "ALTER TABLE heard_facts_next RENAME TO heard_facts",
  "CREATE INDEX heard_facts_by_kind ON heard_facts (kind, gen)",
  "CREATE INDEX heard_facts_by_age ON heard_facts (heard_at)",
];

/**
 * The end whose post owed has had a try begun (`post_begun`): marked before a try sends anything
 * (`postBegun`), so a post whose mark is not its review's end has never been tried. A post owed
 * when the column arrives is marked begun: a try GitHub's limits held left no record of itself
 * before, so whether one was made is not known, and only a post known never to have begun is
 * given up without a try.
 */
const REVIEW_POST_BEGUN_DDL = [
  "ALTER TABLE reviews ADD COLUMN post_begun INTEGER CHECK (post_begun IS NULL OR post_begun >= 1)",
  "UPDATE reviews SET post_begun = ends WHERE post_due = 1 AND ends >= 1",
];

/**
 * How a post owed ended where it did not go out (`post_ended`): `dropped`, its PR no longer in the
 * queue, owed again (`reowePost`) once the PR is back on that head; or `given_up`, never posted.
 * When a post was last owed again (`post_owed_at`), what its bound is reckoned from; and how many
 * times it has been (`post_round`), which names its activity lines apart and caps the rounds.
 */
const REVIEW_POST_REOWE_DDL = [
  "ALTER TABLE reviews ADD COLUMN post_ended TEXT CHECK (post_ended IS NULL OR post_ended IN ('dropped', 'given_up'))",
  "ALTER TABLE reviews ADD COLUMN post_owed_at INTEGER CHECK (post_owed_at IS NULL OR post_owed_at >= 0)",
  "ALTER TABLE reviews ADD COLUMN post_round INTEGER NOT NULL DEFAULT 0 CHECK (post_round >= 0)",
];

/**
 * The branch a review was made for (`trunk`): the one its PR merged into then. A review of another
 * branch does not answer for the PR. NULL on rows from before it was kept, which answer for any.
 */
const REVIEW_TRUNK_DDL = [
  "ALTER TABLE reviews ADD COLUMN trunk TEXT CHECK (trunk IS NULL OR trunk <> '')",
];

/**
 * A question's time asked (`asked_at`), and the reply its answer owes in its finding's thread:
 * owed (`reply_due`) since `reply_owed_at`, last tried at `reply_tried_at`, and whether this very
 * question's answer withdrew the finding (`reply_withdrew`), which the reply resolves the thread
 * for. A question from before reads as asked at no known time, its reply not owed.
 */
const REVIEW_QUESTION_REPLIES_DDL = [
  "ALTER TABLE review_questions ADD COLUMN asked_at INTEGER CHECK (asked_at IS NULL OR asked_at >= 0)",
  "ALTER TABLE review_questions ADD COLUMN reply_owed_at INTEGER CHECK (reply_owed_at IS NULL OR reply_owed_at >= 0)",
  "ALTER TABLE review_questions ADD COLUMN reply_due INTEGER NOT NULL DEFAULT 0 CHECK (reply_due IN (0, 1) AND (reply_due = 0 OR reply_owed_at IS NOT NULL))",
  "ALTER TABLE review_questions ADD COLUMN reply_tried_at INTEGER CHECK (reply_tried_at IS NULL OR reply_tried_at >= 0)",
  "ALTER TABLE review_questions ADD COLUMN reply_withdrew INTEGER NOT NULL DEFAULT 0 CHECK (reply_withdrew IN (0, 1))",
  "CREATE INDEX review_questions_reply_due ON review_questions (seq) WHERE reply_due = 1",
];

/** By `<id>_<name>`, as `Migrator.fromRecord` reads them: no files, so a Durable Object can run them. */
export const migrations = {
  "1_repo_store": statements(...REPO_STORE_DDL),
  "2_heard": statements(...HEARD_DDL),
  "3_queue_steps": statements(...QUEUE_STEPS_DDL),
  "4_outbox_effects": statements(...OUTBOX_EFFECTS_DDL),
  "5_prep": statements(...PREP_DDL),
  "6_flakes": statements(...FLAKES_DDL),
  "7_job_asked": statements(...JOB_ASKED_DDL),
  "8_stack_records": statements(...STACK_RECORDS_DDL),
  "9_review_attempts": statements(...REVIEW_ATTEMPTS_DDL),
  "10_attempt_delivery": statements(...ATTEMPT_DELIVERY_DDL),
  "11_review_post": statements(...REVIEW_POST_DDL),
  "12_review_ends": statements(...REVIEW_ENDS_DDL),
  "13_review_post_tried": statements(...REVIEW_POST_TRIED_DDL),
  "14_review_backoff": statements(...REVIEW_BACKOFF_DDL),
  "15_stack_unsettled": statements(...STACK_UNSETTLED_DDL),
  "16_heard_replies": statements(...HEARD_REPLIES_DDL),
  "17_review_post_begun": statements(...REVIEW_POST_BEGUN_DDL),
  "18_review_post_reowe": statements(...REVIEW_POST_REOWE_DDL),
  "19_review_trunk": statements(...REVIEW_TRUNK_DDL),
  "20_review_question_replies": statements(...REVIEW_QUESTION_REPLIES_DDL),
};

/**
 * Turns on foreign keys for the connection, and fails if they stay off: `review_questions.review`
 * must not be a constraint that does nothing. `node:sqlite` and D1 have them on already, and then
 * nothing is set. Run outside a transaction, where the pragma is a no-op.
 */
export const enforceForeignKeys = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const on = Effect.map(
    sql.unsafe<{ foreign_keys: number }>("PRAGMA foreign_keys"),
    (rows) => rows[0]?.foreign_keys === 1,
  );
  if (yield* on) return;
  yield* sql.unsafe("PRAGMA foreign_keys = ON");
  if (!(yield* on)) {
    return yield* new Migrator.MigrationError({
      kind: "Failed",
      message: "SQLite does not enforce foreign keys on this connection",
    });
  }
});

/** A migration, by `<id>_<name>`: the statements it runs. */
export type MigrationRecords = Readonly<
  Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>
>;

/**
 * Applies the migrations the database has not run, by `<id>_<name>`, and returns them. Each runs
 * in a transaction of its own with its row of `migrations` inserted in it, so a failure keeps the
 * ones before it. Not Effect's `Migrator`: it records every pending migration in one insert of two
 * parameters each, which past 50 pending passes the 100 a Durable Object binds. The table is the
 * one `Migrator` makes on SQLite, so a database it migrated carries on here.
 */
export const migrateWith = (records: MigrationRecords) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* enforceForeignKeys;
    yield* sql`CREATE TABLE IF NOT EXISTS migrations (
      migration_id integer PRIMARY KEY NOT NULL,
      created_at datetime NOT NULL DEFAULT current_timestamp,
      name VARCHAR(255) NOT NULL
    )`;
    const all = Object.entries(records)
      .map(([key, effect]) => {
        const m = /^(\d+)_(.+)$/.exec(key);
        return m?.[1] === undefined || m[2] === undefined
          ? undefined
          : ([Number(m[1]), m[2], effect] as const);
      })
      .filter((m) => m !== undefined)
      .sort(([a], [b]) => a - b);
    if (all.length !== Object.keys(records).length) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: "a migration is not named <id>_<name>",
      });
    }
    if (new Set(all.map(([id]) => id)).size !== all.length) {
      return yield* new Migrator.MigrationError({
        kind: "Duplicates",
        message: "Found duplicate migration id's",
      });
    }
    const [latest] = yield* sql<{ id: number | null }>`SELECT max(migration_id) AS id
      FROM migrations`;
    const pending = all.filter(([id]) => id > (latest?.id ?? 0));
    for (const [id, name, effect] of pending) {
      yield* sql
        .withTransaction(
          Effect.andThen(
            effect,
            sql`INSERT INTO migrations (migration_id, name) VALUES (${id}, ${name})`,
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new Migrator.MigrationError({
                cause,
                kind: "Failed",
                message: `Migration "${id}_${name}" failed`,
              }),
          ),
        );
    }
    return pending.map(([id, name]) => [id, name] as const);
  });

/**
 * Brings the database up to date: the migrations it has not run yet, by id and name. Run it at
 * startup, before any store call.
 */
export const migrate = migrateWith(migrations);
