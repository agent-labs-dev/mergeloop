-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

CREATE INDEX events_by_pr ON events (installation_id, repo_id, pr, seq);
