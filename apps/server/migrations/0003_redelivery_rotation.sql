-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

ALTER TABLE redeliveries ADD COLUMN attempted_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX redeliveries_pending ON redeliveries (given_up, attempted_at, delivery_id);
