-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

CREATE TABLE runs (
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
  ) STRICT;

CREATE INDEX runs_by_at ON runs (installation_id, at);

CREATE INDEX runs_age ON runs (at);
