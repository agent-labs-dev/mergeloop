-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

CREATE TABLE pushed_commits (
    installation_id INTEGER NOT NULL,
    repo TEXT NOT NULL,
    branch TEXT NOT NULL,
    sha TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (installation_id, repo, branch, sha)
  ) STRICT;
