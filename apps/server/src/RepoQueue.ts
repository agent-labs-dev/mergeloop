import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

/** How long after a wake the alarm fires. */
export const TICK_AFTER_MS = 1_000;

export interface RepoQueueState {
  readonly key: string;
  readonly wokeAt: number | null;
  readonly alarmAt: number | null;
  readonly ticks: number;
}

type Row = { key: string; woke_at: number | null; ticks: number };

/**
 * One repo's queue actor, addressed by `RepoKey.toString()`: the single writer of that repo's
 * queue. For now it only records wakes and counts alarm ticks.
 */
export default class RepoQueue extends Cloudflare.DurableObject<RepoQueue>()(
  "RepoQueue",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const sql = state.storage.sql;
      yield* sql.exec(
        `CREATE TABLE IF NOT EXISTS queue (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          key TEXT NOT NULL,
          woke_at INTEGER,
          ticks INTEGER NOT NULL DEFAULT 0
        )`,
      );

      const read = (key: string) =>
        Effect.gen(function* () {
          const rows = yield* (yield* sql.exec<Row>(
            "SELECT key, woke_at, ticks FROM queue WHERE id = 1",
          )).toArray();
          const alarmAt = yield* state.storage.getAlarm();
          const row = rows[0];
          return {
            key: row?.key ?? key,
            wokeAt: row?.woke_at ?? null,
            alarmAt: alarmAt ?? null,
            ticks: row?.ticks ?? 0,
          } satisfies RepoQueueState;
        });

      return {
        wake: (key: string) =>
          Effect.gen(function* () {
            const now = Date.now();
            yield* sql.exec(
              `INSERT INTO queue (id, key, woke_at) VALUES (1, ?, ?)
               ON CONFLICT (id) DO UPDATE SET key = excluded.key, woke_at = excluded.woke_at`,
              key,
              now,
            );
            yield* state.storage.setAlarm(now + TICK_AFTER_MS);
            return yield* read(key);
          }),
        status: (key: string) => read(key),
        alarm: () =>
          sql.exec("UPDATE queue SET ticks = ticks + 1 WHERE id = 1").pipe(Effect.asVoid),
      };
    });
  }),
) {}
