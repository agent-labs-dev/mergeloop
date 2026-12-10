-- `REDELIVERY_ROTATION_DDL` of `@mergeloop/workspace`, which a test holds this file to.
ALTER TABLE redeliveries ADD COLUMN attempted_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX redeliveries_pending ON redeliveries (given_up, attempted_at, delivery_id);
