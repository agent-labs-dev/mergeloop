-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

CREATE TABLE sign_ins (
    state_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  ) STRICT;

CREATE INDEX sign_ins_expires_at ON sign_ins (expires_at);
