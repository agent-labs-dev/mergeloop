// The workspace database's schema: one D1 database for what spans repositories. Derived from the
// Postgres tables after `crates/store/migrations/0035`; what is one repository's lives in its
// Durable Object (`@mergeloop/store`).
//
// Conventions, as in `@mergeloop/store`: times are INTEGER unix milliseconds; JSON is TEXT;
// booleans are INTEGER 0 or 1; tables are STRICT. A repository is keyed by GitHub's numeric id,
// which survives renames and transfers. No foreign keys, which D1 would check on every write:
// `Projection` refuses, as "not yet", a row whose installation has no `repos` row of its
// repository, live or former, so every projection row has one.
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";

/** Each statement of the first migration: the DDL, in order. */
export const WORKSPACE_DDL: ReadonlyArray<string> = [
  // One installation of the GitHub App, as GitHub showed it at a sign-in.
  `CREATE TABLE workspaces (
    installation_id INTEGER PRIMARY KEY,
    account TEXT NOT NULL,
    account_type TEXT NOT NULL,
    avatar_url TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,

  // The repositories MergeLoop knows of, each under the installation it was in: a repo that moves
  // to another installation gets a row there, and its old one stays as a former repository, so
  // history keeps a name and no installation reads another's. `gone_at` NULL: live. One live row
  // per repo id, and per installation and name; a gone row keeps the name it last had.
  // `enabled` NULL follows `has_config`. `private` NULL: never read. `agent` is `[AgentTask]`.
  `CREATE TABLE repos (
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    gone_at INTEGER,
    enabled INTEGER CHECK (enabled IN (0, 1)),
    has_config INTEGER NOT NULL DEFAULT 0 CHECK (has_config IN (0, 1)),
    config_error TEXT,
    private INTEGER CHECK (private IN (0, 1)),
    agent TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (installation_id, repo_id)
  ) STRICT`,
  "CREATE UNIQUE INDEX repos_live_id ON repos (repo_id) WHERE gone_at IS NULL",
  "CREATE UNIQUE INDEX repos_live_name ON repos (installation_id, name) WHERE gone_at IS NULL",
  "CREATE INDEX repos_gone ON repos (gone_at) WHERE gone_at IS NOT NULL",
  // A list of repositories a write of `repos` moves names among, under the write's own token:
  // filled, used and emptied in that write's one batch.
  `CREATE TABLE repo_moves (
    token TEXT NOT NULL,
    repo_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (token, repo_id)
  ) STRICT`,

  // A workspace's settings of each kind: `repo_defaults` (`WorkspaceDefaults`), `review`
  // (`ReviewSettings`), `build` (`BuildSettings`). No row: the defaults.
  `CREATE TABLE workspace_settings (
    installation_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('repo_defaults', 'review', 'build')),
    settings TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (installation_id, kind)
  ) STRICT`,

  // `token_hash` is the SHA-256 of the cookie value. `installations` is a JSON array.
  // `checking_until` holds the session for the request that re-reads its installations.
  `CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('user', 'setup')),
    login TEXT,
    avatar_url TEXT,
    installations TEXT NOT NULL DEFAULT '[]',
    expires_at INTEGER NOT NULL,
    checked_at INTEGER NOT NULL DEFAULT 0,
    checking_until INTEGER NOT NULL DEFAULT 0,
    github_nonce BLOB,
    github_ciphertext BLOB,
    CHECK (kind = 'setup' OR (login IS NOT NULL AND avatar_url IS NOT NULL))
  ) STRICT`,
  "CREATE INDEX sessions_expiry ON sessions (expires_at)",

  // A one-time code that hands a session to an MCP client.
  `CREATE TABLE login_codes (
    code_hash TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    challenge TEXT NOT NULL,
    token_nonce BLOB NOT NULL,
    token_ciphertext BLOB NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT`,
  "CREATE INDEX login_codes_expiry ON login_codes (expires_at)",

  // A sign-in for an MCP client that waits for the user's yes.
  `CREATE TABLE consents (
    request_hash TEXT PRIMARY KEY,
    browser_hash TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    token_nonce BLOB NOT NULL,
    token_ciphertext BLOB NOT NULL,
    client TEXT NOT NULL,
    login TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT`,
  "CREATE INDEX consents_expiry ON consents (expires_at)",

  // Encrypted secrets. `scope` is `instance` or `installation:<id>`. `key_id` names the master
  // key that encrypted the row: NULL for a row imported from before keys had ids.
  `CREATE TABLE secrets (
    scope TEXT NOT NULL,
    name TEXT NOT NULL,
    nonce BLOB NOT NULL,
    ciphertext BLOB NOT NULL,
    hint TEXT NOT NULL,
    key_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope, name)
  ) STRICT`,

  // Each workspace's Stripe subscription, as Stripe last told.
  `CREATE TABLE billing (
    installation_id INTEGER PRIMARY KEY,
    stripe_customer TEXT NOT NULL,
    stripe_subscription TEXT NOT NULL,
    stripe_item TEXT NOT NULL,
    status TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    trial_end INTEGER
  ) STRICT`,
  `CREATE TABLE seats (
    installation_id INTEGER NOT NULL,
    login TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (installation_id, login)
  ) STRICT`,
  // What the fair-use limit counts: `pr` and `job`. Only the last hour matters.
  `CREATE TABLE fair_use (
    installation_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pr', 'job')),
    at INTEGER NOT NULL
  ) STRICT`,
  "CREATE INDEX fair_use_by_installation ON fair_use (installation_id, kind, at)",
  "CREATE INDEX fair_use_by_at ON fair_use (at)",

  // Failed webhook deliveries, by `guid`: the latest attempt's id and the redeliveries GitHub
  // took. A row `given_up` stays, so a later failure of its delivery does not go again.
  `CREATE TABLE redeliveries (
    guid TEXT PRIMARY KEY,
    delivery_id INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    given_up INTEGER NOT NULL DEFAULT 0 CHECK (given_up IN (0, 1)),
    updated_at INTEGER NOT NULL
  ) STRICT`,
  "CREATE INDEX redeliveries_age ON redeliveries (updated_at)",
  // The newest delivery seen: where the next listing starts.
  `CREATE TABLE redelivery_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last INTEGER NOT NULL
  ) STRICT`,

  // Projections, written only by repository objects, each row under the installation the repo
  // was in when it was written: the tenant boundary, never a join. Each is idempotent on its
  // key. `id` is assigned at insert, the order lists page in, as Postgres's identity was.
  // A repository's events that tell of agent runs, by the object's own `seq`, with the run
  // as `Spend.parse` reads it from the event, so the statistics sum in SQL: `task` NULL for an
  // event that tells of none. `12_events_without_spend` drops the run's columns.
  `CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    pr INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    task TEXT CHECK (task IN ('rebase', 'fix', 'review')),
    done INTEGER CHECK (done IN (0, 1)),
    turns INTEGER,
    cost_usd REAL,
    model TEXT,
    effort TEXT,
    UNIQUE (installation_id, repo_id, seq)
  ) STRICT`,
  "CREATE INDEX events_by_at ON events (installation_id, at)",
  "CREATE INDEX events_age ON events (at)",
  // Each time a PR left a queue. `author_login` is `summary.author.login`; `duration_secs` is
  // `at - enqueued_at` in seconds, NULL with `enqueued_at`.
  `CREATE TABLE exits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    trunk TEXT NOT NULL,
    pr INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    detail TEXT NOT NULL,
    summary TEXT NOT NULL,
    author_login TEXT,
    enqueued_at INTEGER,
    duration_secs REAL,
    steps TEXT,
    head TEXT,
    at INTEGER NOT NULL,
    UNIQUE (installation_id, repo_id, seq)
  ) STRICT`,
  "CREATE INDEX exits_by_id ON exits (installation_id, id)",
  "CREATE INDEX exits_by_at ON exits (installation_id, at)",
  "CREATE INDEX exits_by_pr ON exits (installation_id, repo_id, pr)",
  "CREATE INDEX exits_by_author ON exits (installation_id, author_login, at)",
  // `History` names the next four by `INDEXED BY`, as do `exit_steps_by_step` and
  // `review_facts_by_created` below: a migration that renames or drops one ships before the code
  // that names it stops naming it, or every statement naming it fails.
  // Each group's durations in order, for the percentiles: every exit, every repo's, every author's.
  "CREATE INDEX exits_merged ON exits (installation_id, outcome, duration_secs, at)",
  "CREATE INDEX exits_merged_by_repo ON exits (installation_id, outcome, repo_id, duration_secs, at)",
  "CREATE INDEX exits_merged_by_author ON exits (installation_id, outcome, author_login, duration_secs, at)",
  "CREATE INDEX exits_age ON exits (at)",
  // A merged exit's seconds in each step: what `jsonb_each_text(steps)` gave the step statistics,
  // with the exit's time and author, so they read no exit.
  `CREATE TABLE exit_steps (
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    step TEXT NOT NULL,
    secs REAL NOT NULL,
    at INTEGER NOT NULL,
    author_login TEXT,
    PRIMARY KEY (installation_id, repo_id, seq, step)
  ) STRICT, WITHOUT ROWID`,
  // Each step's times in order, as the statistics number them: no sort.
  "CREATE INDEX exit_steps_by_step ON exit_steps (installation_id, step, secs, at)",
  "CREATE INDEX exit_steps_age ON exit_steps (at)",
  // Each lane as its object last saved it: the lane without its entries, NULL once deleted, and
  // its entries, one row each, all of `version`. A write lands only with a higher `version`;
  // `writer` names the write that landed, so only its entries follow. `at`: when it was saved.
  `CREATE TABLE lane_views (
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    trunk TEXT NOT NULL,
    header TEXT,
    version INTEGER NOT NULL,
    writer TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (installation_id, repo_id, trunk)
  ) STRICT`,
  "CREATE INDEX lane_views_deleted ON lane_views (at) WHERE header IS NULL",
  `CREATE TABLE lane_entries (
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    trunk TEXT NOT NULL,
    position INTEGER NOT NULL,
    version INTEGER NOT NULL,
    entry TEXT NOT NULL,
    PRIMARY KEY (installation_id, repo_id, trunk, position)
  ) STRICT`,
  // What the review statistics read of each review. A write lands only with a higher `version`.
  `CREATE TABLE review_facts (
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    review_id INTEGER NOT NULL,
    number INTEGER NOT NULL,
    status TEXT NOT NULL
      CHECK (status IN ('pending', 'running', 'asks', 'failed', 'approved', 'changes', 'stale')),
    answered INTEGER NOT NULL CHECK (answered IN (0, 1)),
    waited_secs INTEGER,
    findings TEXT NOT NULL,
    answers TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY (installation_id, repo_id, review_id)
  ) STRICT`,
  "CREATE INDEX review_facts_by_created ON review_facts (installation_id, created_at)",
  "CREATE INDEX review_facts_by_pr ON review_facts (installation_id, repo_id, number, created_at)",
  "CREATE INDEX review_facts_age ON review_facts (created_at)",
];

/**
 * The pending redeliveries rotate: a delivery's last attempt (`attempted_at`, 0 for none), so one
 * GitHub refuses goes to the back, not first again.
 */
export const REDELIVERY_ROTATION_DDL: ReadonlyArray<string> = [
  "ALTER TABLE redeliveries ADD COLUMN attempted_at INTEGER NOT NULL DEFAULT 0",
  "CREATE INDEX redeliveries_pending ON redeliveries (given_up, attempted_at, delivery_id)",
];

/**
 * What discovery keeps (`@mergeloop/discovery`, `Discovered`): the asks to read an installation or
 * a repository of it again, the one run that serves them, where the scan of the App's
 * installations goes on, and a listing an installation's write moves names through.
 */
export const REREADS_DDL: ReadonlyArray<string> = [
  // An ask to read again: the whole installation (`repository` 0) or one repository of it. Not
  // named `installation_id` and `repo_id`: it is no projection, and outlives a repository. A set:
  // asking again bumps `gen`, so a read that began before the ask cannot settle it. `due_at`: not
  // to be served before; `tries`: reads that failed since it was last served.
  `CREATE TABLE reread_asks (
    installation INTEGER NOT NULL CHECK (installation > 0),
    repository INTEGER NOT NULL CHECK (repository >= 0),
    gen INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (installation, repository)
  ) STRICT`,
  "CREATE INDEX reread_asks_due ON reread_asks (due_at, installation, repository)",
  // The one run that serves asks, until `held_until`.
  `CREATE TABLE reread_runs (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    holder TEXT NOT NULL,
    held_until INTEGER NOT NULL
  ) STRICT`,
  // The page of the App's installations the scan reads next.
  `CREATE TABLE reread_scan (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    next_page INTEGER NOT NULL CHECK (next_page >= 1)
  ) STRICT`,
  // An installation's listing, under its write's own token: filled, used and emptied in that
  // write's one batch, as `repo_moves`.
  `CREATE TABLE reread_listing (
    token TEXT NOT NULL,
    repo_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    private INTEGER NOT NULL CHECK (private IN (0, 1)),
    has_config INTEGER NOT NULL CHECK (has_config IN (0, 1)),
    PRIMARY KEY (token, repo_id)
  ) STRICT`,
];

/**
 * Round two of discovery: the App discovery reads as, an installation's state (alive, suspended,
 * gone) apart from its account, what a 404 retired, the guard every write of a run carries, and
 * the index of the repositories whose queues run.
 */
export const REREADS_STATE_DDL: ReadonlyArray<string> = [
  // The App discovery read as the first time it ran. A run as another App does nothing.
  `CREATE TABLE reread_app (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    app_id INTEGER NOT NULL CHECK (app_id > 0)
  ) STRICT`,
  // What GitHub last showed of an installation, as the App: suspended since `suspended_at`; or
  // gone (a 404) since `gone_at`. No row, or neither: alive. Written by one function only,
  // `Discovered.sighted`. Kept apart from `workspaces`, which a sign-in writes and which an
  // installation may lack.
  `CREATE TABLE installation_states (
    installation_id INTEGER PRIMARY KEY CHECK (installation_id > 0),
    suspended_at INTEGER,
    gone_at INTEGER,
    CHECK (suspended_at IS NULL OR gone_at IS NULL)
  ) STRICT`,
  // A row its installation's 404 retired: set by that sighting alone, which the next sighting of
  // it alive brings back. Any other write of the row clears it (the trigger), so a row retired or
  // written for any other reason is never brought back by one.
  `ALTER TABLE repos ADD COLUMN gone_with_installation INTEGER NOT NULL DEFAULT 0
    CHECK (gone_with_installation IN (0, 1))`,
  `CREATE TRIGGER repos_gone_with_installation AFTER UPDATE ON repos
    WHEN OLD.gone_with_installation = 1 AND NEW.gone_with_installation = 1
    BEGIN UPDATE repos SET gone_with_installation = 0 WHERE rowid = NEW.rowid; END`,
  // A row a run's batch writes first and deletes last: it can be written only while that run
  // holds `reread_runs`, so a batch of a run that lost it fails whole.
  `CREATE TABLE reread_guard (
    token TEXT PRIMARY KEY,
    held INTEGER NOT NULL CHECK (held = 1)
  ) STRICT`,
  // The repositories whose queues run: live, and on.
  `CREATE INDEX repos_on ON repos (installation_id, name)
    WHERE gone_at IS NULL AND (enabled = 1 OR (enabled IS NULL AND has_config = 1))`,
];

/**
 * The one sweep of failed webhook deliveries that runs at a time, until `held_until`, and the
 * guard each of its writes carries: two at once would each count a try of the same delivery.
 * Not yet deployed anywhere, so edited in place rather than followed by another.
 */
export const REDELIVERY_RUNS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE redelivery_runs (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    holder TEXT NOT NULL,
    held_until INTEGER NOT NULL
  ) STRICT`,
  // A row a sweep's batch writes first and deletes last: it can be written only while that
  // sweep holds `redelivery_runs`, so a batch of a sweep another has taken over fails whole.
  `CREATE TABLE redelivery_guard (
    token TEXT PRIMARY KEY,
    held INTEGER NOT NULL CHECK (held = 1)
  ) STRICT`,
];

/**
 * The commits MergeLoop made for its own branches of a repo (`Pushes`): written before each push,
 * so a branch is MergeLoop's only at a head recorded for it.
 */
export const PUSHES_DDL: ReadonlyArray<string> = [
  `CREATE TABLE pushed_commits (
    installation_id INTEGER NOT NULL,
    repo TEXT NOT NULL,
    branch TEXT NOT NULL,
    sha TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (installation_id, repo, branch, sha)
  ) STRICT`,
];

/**
 * A user session's GitHub user id, as GitHub gave it at sign-in: who the user is, whatever their
 * login is now. Null for a session made before it, until its next hourly check gains it.
 */
export const SESSION_USER_DDL: ReadonlyArray<string> = [
  "ALTER TABLE sessions ADD COLUMN user_id INTEGER",
];

/**
 * The sign-ins whose code was traded with GitHub, by a hash of their state, until the state
 * expires: a sign-in trades once, however often its callback is sent. Read by its hash, pruned by
 * its expiry: each has its index.
 */
export const SIGN_INS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE sign_ins (
    state_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  ) STRICT`,
  "CREATE INDEX sign_ins_expires_at ON sign_ins (expires_at)",
];

/**
 * What billing keeps of Stripe that Stripe cannot be asked for at once (`StripeLedger`): each
 * workspace's Stripe customer, once made, and the one seat sync's hold and where it got to.
 */
export const STRIPE_DDL: ReadonlyArray<string> = [
  `CREATE TABLE stripe_customers (
    installation_id INTEGER PRIMARY KEY,
    customer TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE seat_sync_runs (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    holder TEXT NOT NULL,
    held_until INTEGER NOT NULL,
    after INTEGER NOT NULL DEFAULT 0
  ) STRICT`,
];

/**
 * A fair-use count that names what it counts (a job's start, a PR's joining), so a start replayed
 * after a crash, or a step retried, is counted once: one row per workspace, kind and key. Rows
 * without a key, as the Rust wrote them, count beside them.
 */
export const FAIR_USE_KEYS_DDL: ReadonlyArray<string> = [
  "ALTER TABLE fair_use ADD COLUMN key TEXT",
  "CREATE UNIQUE INDEX fair_use_by_key ON fair_use (installation_id, kind, key) WHERE key IS NOT NULL",
];

/**
 * What each attempt of a job spent, as the model proxy metered it, under the job's key and
 * attempt: written by the job's requester as its result is delivered, once, a replay changing
 * nothing. `unit` NULL: no call was admitted. The cost in dollars is `amount` unless `unit` is
 * `tokens`, when there is none. `shown_*` are what the job's own events said of its agent runs,
 * for the dashboard alone: billing never reads them.
 */
export const RUNS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    job_key TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    pr INTEGER NOT NULL,
    at INTEGER NOT NULL,
    task TEXT NOT NULL CHECK (task IN ('rebase', 'fix', 'review')),
    model TEXT NOT NULL,
    effort TEXT,
    unit TEXT CHECK (unit IN ('usd', 'tokens')),
    amount REAL NOT NULL CHECK (amount >= 0),
    input INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    cache_write_long INTEGER NOT NULL,
    output INTEGER NOT NULL,
    refusals INTEGER NOT NULL,
    responses INTEGER NOT NULL,
    cut INTEGER NOT NULL,
    shown_runs INTEGER NOT NULL,
    shown_failed INTEGER NOT NULL CHECK (shown_failed <= shown_runs),
    shown_turns INTEGER NOT NULL,
    UNIQUE (installation_id, job_key, attempt)
  ) STRICT`,
  "CREATE INDEX runs_by_at ON runs (installation_id, at)",
  "CREATE INDEX runs_age ON runs (at)",
];

/**
 * What an event told of an agent run, as the Rust's history read it from the message: no longer
 * read, since a job's spend is the proxy's meter (`runs`). The message keeps all of it.
 */
export const EVENTS_WITHOUT_SPEND_DDL: ReadonlyArray<string> = [
  "ALTER TABLE events DROP COLUMN task",
  "ALTER TABLE events DROP COLUMN done",
  "ALTER TABLE events DROP COLUMN turns",
  "ALTER TABLE events DROP COLUMN cost_usd",
  "ALTER TABLE events DROP COLUMN model",
  "ALTER TABLE events DROP COLUMN effort",
];

/** A PR's events, newest first, as `History.events` reads one PR's: no scan of the repo's others. */
export const EVENTS_BY_PR_DDL: ReadonlyArray<string> = [
  "CREATE INDEX events_by_pr ON events (installation_id, repo_id, pr, seq)",
];

/** By `<id>_<name>`: each migration's statements, applied in one batch. */
export const migrations: Readonly<Record<string, ReadonlyArray<string>>> = {
  "1_workspace": WORKSPACE_DDL,
  "2_redelivery_rotation": REDELIVERY_ROTATION_DDL,
  "3_rereads": REREADS_DDL,
  "4_reread_state": REREADS_STATE_DDL,
  "5_redelivery_runs": REDELIVERY_RUNS_DDL,
  "6_pushed_commits": PUSHES_DDL,
  "7_stripe": STRIPE_DDL,
  "8_session_user": SESSION_USER_DDL,
  "9_sign_ins": SIGN_INS_DDL,
  "10_fair_use_keys": FAIR_USE_KEYS_DDL,
  "11_runs": RUNS_DDL,
  "12_events_without_spend": EVENTS_WITHOUT_SPEND_DDL,
  "13_events_by_pr": EVENTS_BY_PR_DDL,
};

/**
 * Applies the migrations the database has not run, by `<id>_<name>`, and returns them. Each is one
 * batch of its statements and its `migrations` row, so a failure keeps the ones before it. The
 * table is the one Effect's `Migrator` makes on SQLite.
 */
export const migrateWith = (records: Readonly<Record<string, ReadonlyArray<string>>>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const batch = yield* Batch;
    yield* sql`CREATE TABLE IF NOT EXISTS migrations (
      migration_id integer PRIMARY KEY NOT NULL,
      created_at datetime NOT NULL DEFAULT current_timestamp,
      name VARCHAR(255) NOT NULL
    )`;
    const all = Object.entries(records)
      .map(([key, ddl]) => {
        const m = /^(\d+)_(.+)$/.exec(key);
        return m?.[1] === undefined || m[2] === undefined
          ? undefined
          : ([Number(m[1]), m[2], ddl] as const);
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
    const applied: Array<readonly [number, string]> = [];
    for (const [id, name, ddl] of pending) {
      const ran = yield* batch
        .run([
          ...ddl.map((statement) => sql.unsafe(statement)),
          sql`INSERT INTO migrations (migration_id, name) VALUES (${id}, ${name})`,
        ])
        .pipe(
          Effect.as(true),
          // Another migrator that read the same state applied this same migration first: its
          // batch committed, ours rolled back whole. Applied is applied; only the same id and
          // name is the same migration.
          Effect.catch((cause) =>
            Effect.flatMap(
              sql<{ n: number }>`SELECT count(*) AS n FROM migrations
                WHERE migration_id = ${id} AND name = ${name}`,
              (rows) =>
                rows[0]?.n === 1
                  ? Effect.succeed(false)
                  : Effect.fail(
                      new Migrator.MigrationError({
                        cause,
                        kind: "Failed",
                        message: `Migration "${id}_${name}" failed`,
                      }),
                    ),
            ),
          ),
        );
      if (ran) applied.push([id, name] as const);
    }
    return applied;
  });

/**
 * Brings the database up to date: the one entry point that migrates, for tests and for nothing
 * deployed. On D1 the deploy applies `apps/server/migrations/`, which
 * `apps/server/scripts/migrations.mts` writes from `migrations` above and a test holds to them;
 * this migrator keeps its own `migrations` table, so running both against one database fails the
 * second. No service layer runs it. Safe to run from several processes at once: each migration
 * is one batch, and one that another applied first counts as applied.
 */
export const migrate = migrateWith(migrations);
