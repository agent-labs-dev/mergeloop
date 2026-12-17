-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

ALTER TABLE events DROP COLUMN task;

ALTER TABLE events DROP COLUMN done;

ALTER TABLE events DROP COLUMN turns;

ALTER TABLE events DROP COLUMN cost_usd;

ALTER TABLE events DROP COLUMN model;

ALTER TABLE events DROP COLUMN effort;
