-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

ALTER TABLE fair_use ADD COLUMN key TEXT;

CREATE UNIQUE INDEX fair_use_by_key ON fair_use (installation_id, kind, key) WHERE key IS NOT NULL;
