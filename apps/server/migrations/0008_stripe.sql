-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

CREATE TABLE stripe_customers (
    installation_id INTEGER PRIMARY KEY,
    customer TEXT NOT NULL
  ) STRICT;

CREATE TABLE seat_sync_runs (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    holder TEXT NOT NULL,
    held_until INTEGER NOT NULL,
    after INTEGER NOT NULL DEFAULT 0
  ) STRICT;
