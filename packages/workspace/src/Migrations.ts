// The workspace database's schema: one D1 database for what spans repositories. Derived from the
// Postgres tables after `crates/store/migrations/0035`; what is one repository's lives in its
// Durable Object (`@mergeloop/store`).
//
// Conventions, as in `@mergeloop/store`: times are INTEGER unix milliseconds; JSON is TEXT;
// booleans are INTEGER 0 or 1; tables are STRICT. A repository is keyed by GitHub's numeric id,
// which survives renames and transfers. No foreign keys: projections arrive from repository
// objects in any order relative to `repos`, and reads join on `repos` instead.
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

  // The repositories MergeLoop knows of. `name` is `owner/name` as GitHub last called it.
  // `enabled` NULL follows `has_config`. `private` NULL: never read. `agent` is `[AgentTask]`.
  `CREATE TABLE repos (
    repo_id INTEGER PRIMARY KEY,
    installation_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER CHECK (enabled IN (0, 1)),
    has_config INTEGER NOT NULL DEFAULT 0 CHECK (has_config IN (0, 1)),
    config_error TEXT,
    private INTEGER CHECK (private IN (0, 1)),
    agent TEXT NOT NULL DEFAULT '[]',
    UNIQUE (installation_id, name)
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
    github_ciphertext BLOB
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
  // The newest delivery seen: where the next listing starts.
  `CREATE TABLE redelivery_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last INTEGER NOT NULL
  ) STRICT`,

  // Projections, written only by repository objects, each idempotent on its key.
  // A repository's events that tell of agent runs, by the object's own `seq`.
  `CREATE TABLE events (
    repo_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    pr INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    PRIMARY KEY (repo_id, seq)
  ) STRICT, WITHOUT ROWID`,
  "CREATE INDEX events_by_at ON events (repo_id, at)",
  // Each time a PR left a queue. `author_login` is `summary.author.login`; `duration_secs` is
  // `at - enqueued_at` in seconds, NULL with `enqueued_at`.
  `CREATE TABLE exits (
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
    PRIMARY KEY (repo_id, seq)
  ) STRICT`,
  "CREATE INDEX exits_by_at ON exits (repo_id, at)",
  "CREATE INDEX exits_by_pr ON exits (repo_id, pr, seq)",
  // An exit's seconds in each step: what `jsonb_each_text(steps)` gave.
  `CREATE TABLE exit_steps (
    repo_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    step TEXT NOT NULL,
    secs REAL NOT NULL,
    PRIMARY KEY (repo_id, seq, step)
  ) STRICT, WITHOUT ROWID`,
  // Each lane as its object last saved it. `lane` NULL: deleted. A write lands only with a
  // higher `version`.
  `CREATE TABLE lane_views (
    repo_id INTEGER NOT NULL,
    trunk TEXT NOT NULL,
    lane TEXT,
    version INTEGER NOT NULL,
    PRIMARY KEY (repo_id, trunk)
  ) STRICT`,
  // What the review statistics read of each review. A write lands only with a higher `version`.
  `CREATE TABLE review_facts (
    repo_id INTEGER NOT NULL,
    review_id INTEGER NOT NULL,
    number INTEGER NOT NULL,
    status TEXT NOT NULL,
    answered INTEGER NOT NULL CHECK (answered IN (0, 1)),
    waited_secs INTEGER,
    findings TEXT NOT NULL,
    answers TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY (repo_id, review_id)
  ) STRICT`,
  "CREATE INDEX review_facts_by_pr ON review_facts (repo_id, number)",
  "CREATE INDEX review_facts_by_created ON review_facts (repo_id, created_at)",
];

/** By `<id>_<name>`: each migration's statements, applied in one batch. */
export const migrations: Readonly<Record<string, ReadonlyArray<string>>> = {
  "1_workspace": WORKSPACE_DDL,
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
    for (const [id, name, ddl] of pending) {
      yield* batch
        .run([
          ...ddl.map((statement) => sql.unsafe(statement)),
          sql`INSERT INTO migrations (migration_id, name) VALUES (${id}, ${name})`,
        ])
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

/** Brings the database up to date. Run it before any service call. */
export const migrate = migrateWith(migrations);
