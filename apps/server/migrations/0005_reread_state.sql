-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit
-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.

CREATE TABLE reread_app (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    app_id INTEGER NOT NULL CHECK (app_id > 0)
  ) STRICT;

CREATE TABLE installation_states (
    installation_id INTEGER PRIMARY KEY CHECK (installation_id > 0),
    suspended_at INTEGER,
    gone_at INTEGER,
    CHECK (suspended_at IS NULL OR gone_at IS NULL)
  ) STRICT;

ALTER TABLE repos ADD COLUMN gone_with_installation INTEGER NOT NULL DEFAULT 0
    CHECK (gone_with_installation IN (0, 1));

CREATE TRIGGER repos_gone_with_installation AFTER UPDATE ON repos
    WHEN OLD.gone_with_installation = 1 AND NEW.gone_with_installation = 1
    BEGIN UPDATE repos SET gone_with_installation = 0 WHERE rowid = NEW.rowid; END;

CREATE TABLE reread_guard (
    token TEXT PRIMARY KEY,
    held INTEGER NOT NULL CHECK (held = 1)
  ) STRICT;

CREATE INDEX repos_on ON repos (installation_id, name)
    WHERE gone_at IS NULL AND (enabled = 1 OR (enabled IS NULL AND has_config = 1));
