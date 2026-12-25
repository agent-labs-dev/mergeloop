-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.
-- The probe's table of the first PR, whose columns the workspace's `workspaces` does not share.
-- It holds nothing: only spike stages ever ran `0001`, and they are destroyed.
DROP TABLE workspaces;

CREATE TABLE workspaces (
    installation_id INTEGER PRIMARY KEY,
    account TEXT NOT NULL,
    account_type TEXT NOT NULL,
    avatar_url TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

CREATE TABLE repos (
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
  ) STRICT;

CREATE UNIQUE INDEX repos_live_id ON repos (repo_id) WHERE gone_at IS NULL;

CREATE UNIQUE INDEX repos_live_name ON repos (installation_id, name) WHERE gone_at IS NULL;

CREATE INDEX repos_gone ON repos (gone_at) WHERE gone_at IS NOT NULL;

CREATE TABLE repo_moves (
    token TEXT NOT NULL,
    repo_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (token, repo_id)
  ) STRICT;

CREATE TABLE workspace_settings (
    installation_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('repo_defaults', 'review', 'build')),
    settings TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (installation_id, kind)
  ) STRICT;

CREATE TABLE sessions (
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
  ) STRICT;

CREATE INDEX sessions_expiry ON sessions (expires_at);

CREATE TABLE login_codes (
    code_hash TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    challenge TEXT NOT NULL,
    token_nonce BLOB NOT NULL,
    token_ciphertext BLOB NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;

CREATE INDEX login_codes_expiry ON login_codes (expires_at);

CREATE TABLE consents (
    request_hash TEXT PRIMARY KEY,
    browser_hash TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    token_nonce BLOB NOT NULL,
    token_ciphertext BLOB NOT NULL,
    client TEXT NOT NULL,
    login TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;

CREATE INDEX consents_expiry ON consents (expires_at);

CREATE TABLE secrets (
    scope TEXT NOT NULL,
    name TEXT NOT NULL,
    nonce BLOB NOT NULL,
    ciphertext BLOB NOT NULL,
    hint TEXT NOT NULL,
    key_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope, name)
  ) STRICT;

CREATE TABLE billing (
    installation_id INTEGER PRIMARY KEY,
    stripe_customer TEXT NOT NULL,
    stripe_subscription TEXT NOT NULL,
    stripe_item TEXT NOT NULL,
    status TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    trial_end INTEGER
  ) STRICT;

CREATE TABLE seats (
    installation_id INTEGER NOT NULL,
    login TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (installation_id, login)
  ) STRICT;

CREATE TABLE fair_use (
    installation_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pr', 'job')),
    at INTEGER NOT NULL
  ) STRICT;

CREATE INDEX fair_use_by_installation ON fair_use (installation_id, kind, at);

CREATE INDEX fair_use_by_at ON fair_use (at);

CREATE TABLE redeliveries (
    guid TEXT PRIMARY KEY,
    delivery_id INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    given_up INTEGER NOT NULL DEFAULT 0 CHECK (given_up IN (0, 1)),
    updated_at INTEGER NOT NULL
  ) STRICT;

CREATE INDEX redeliveries_age ON redeliveries (updated_at);

CREATE TABLE redelivery_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last INTEGER NOT NULL
  ) STRICT;

CREATE TABLE events (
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
  ) STRICT;

CREATE INDEX events_by_at ON events (installation_id, at);

CREATE INDEX events_age ON events (at);

CREATE TABLE exits (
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
  ) STRICT;

CREATE INDEX exits_by_id ON exits (installation_id, id);

CREATE INDEX exits_by_at ON exits (installation_id, at);

CREATE INDEX exits_by_pr ON exits (installation_id, repo_id, pr);

CREATE INDEX exits_by_author ON exits (installation_id, author_login, at);

CREATE INDEX exits_merged ON exits (installation_id, outcome, duration_secs, at);

CREATE INDEX exits_merged_by_repo ON exits (installation_id, outcome, repo_id, duration_secs, at);

CREATE INDEX exits_merged_by_author ON exits (installation_id, outcome, author_login, duration_secs, at);

CREATE INDEX exits_age ON exits (at);

CREATE TABLE exit_steps (
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    step TEXT NOT NULL,
    secs REAL NOT NULL,
    at INTEGER NOT NULL,
    author_login TEXT,
    PRIMARY KEY (installation_id, repo_id, seq, step)
  ) STRICT, WITHOUT ROWID;

CREATE INDEX exit_steps_by_step ON exit_steps (installation_id, step, secs, at);

CREATE INDEX exit_steps_age ON exit_steps (at);

CREATE TABLE lane_views (
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    trunk TEXT NOT NULL,
    header TEXT,
    version INTEGER NOT NULL,
    writer TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (installation_id, repo_id, trunk)
  ) STRICT;

CREATE INDEX lane_views_deleted ON lane_views (at) WHERE header IS NULL;

CREATE TABLE lane_entries (
    installation_id INTEGER NOT NULL,
    repo_id INTEGER NOT NULL,
    trunk TEXT NOT NULL,
    position INTEGER NOT NULL,
    version INTEGER NOT NULL,
    entry TEXT NOT NULL,
    PRIMARY KEY (installation_id, repo_id, trunk, position)
  ) STRICT;

CREATE TABLE review_facts (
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
  ) STRICT;

CREATE INDEX review_facts_by_created ON review_facts (installation_id, created_at);

CREATE INDEX review_facts_by_pr ON review_facts (installation_id, repo_id, number, created_at);

CREATE INDEX review_facts_age ON review_facts (created_at);
