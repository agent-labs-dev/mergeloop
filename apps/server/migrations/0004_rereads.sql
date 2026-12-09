-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

CREATE TABLE reread_asks (
    installation INTEGER NOT NULL CHECK (installation > 0),
    repository INTEGER NOT NULL CHECK (repository >= 0),
    gen INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (installation, repository)
  ) STRICT;

CREATE INDEX reread_asks_due ON reread_asks (due_at, installation, repository);

CREATE TABLE reread_runs (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    holder TEXT NOT NULL,
    held_until INTEGER NOT NULL
  ) STRICT;

CREATE TABLE reread_scan (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    next_page INTEGER NOT NULL CHECK (next_page >= 1)
  ) STRICT;

CREATE TABLE reread_listing (
    token TEXT NOT NULL,
    repo_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    private INTEGER NOT NULL CHECK (private IN (0, 1)),
    has_config INTEGER NOT NULL CHECK (has_config IN (0, 1)),
    PRIMARY KEY (token, repo_id)
  ) STRICT;
