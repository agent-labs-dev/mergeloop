-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

CREATE TABLE redelivery_runs (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    holder TEXT NOT NULL,
    held_until INTEGER NOT NULL
  ) STRICT;

CREATE TABLE redelivery_guard (
    token TEXT PRIMARY KEY,
    held INTEGER NOT NULL CHECK (held = 1)
  ) STRICT;
