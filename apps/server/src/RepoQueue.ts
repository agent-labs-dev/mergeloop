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

/** The alarm after a wake that wants one at `wanted`: an earlier pending alarm stands. */
export const nextAlarm = (pending: number | null, wanted: number): number =>
  pending === null ? wanted : Math.min(pending, wanted);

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

      const row = (key: string) =>
        Effect.gen(function* () {
          const rows = yield* (yield* sql.exec<Row>(
            "SELECT key, woke_at, ticks FROM queue WHERE id = 1",
          )).toArray();
          const row = rows[0];
          return { key: row?.key ?? key, wokeAt: row?.woke_at ?? null, ticks: row?.ticks ?? 0 };
        });

      return {
        // One transaction each: the row and the alarm commit together or not at all, and no
        // other storage call lands between them, so the state returned is the state stored.
        wake: (key: string) =>
          state.storage.transaction((txn) =>
            Effect.gen(function* () {
              const now = Date.now();
              yield* sql.exec(
                `INSERT INTO queue (id, key, woke_at) VALUES (1, ?, ?)
                 ON CONFLICT (id) DO UPDATE SET key = excluded.key, woke_at = excluded.woke_at`,
                key,
                now,
              );
              const pending = yield* txn.getAlarm();
              const alarmAt = nextAlarm(pending, now + TICK_AFTER_MS);
              if (alarmAt !== pending) yield* txn.setAlarm(alarmAt);
              return { ...(yield* row(key)), alarmAt } satisfies RepoQueueState;
            }),
          ),
        status: (key: string) =>
          state.storage.transaction((txn) =>
            Effect.gen(function* () {
              const alarmAt = yield* txn.getAlarm();
              return { ...(yield* row(key)), alarmAt } satisfies RepoQueueState;
            }),
          ),
        alarm: () =>
          sql.exec("UPDATE queue SET ticks = ticks + 1 WHERE id = 1").pipe(Effect.asVoid),
      };
    });
  }),
) {}
