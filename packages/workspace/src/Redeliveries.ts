// What the redelivery of failed webhooks keeps between its runs: ported from `Failed` in
// `crates/mergepatrol/src/redeliver.rs`, which kept it in memory, so a restart forgot it.

import { StoreError, wrap } from "@mergeloop/store/errors";
import { naturals, option } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { Batch } from "./Batch.ts";
import { recordFits } from "./internal.ts";
import { REMAINING_CAP, type Swept, sweepSize } from "./Sessions.ts";
import { pageSize } from "./Workspaces.ts";

/** Whether a failure, or one of its causes, says `pattern`: as `Discovered` reads its guard's. */
const says = (e: unknown, pattern: RegExp): boolean => {
  for (let at = e, n = 0; at !== undefined && at !== null && n < 6; n++) {
    const message = (at as { message?: unknown }).message;
    if (typeof message === "string" && pattern.test(message)) return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
};

/** A delivery fails this often for a reason a redelivery does not fix. */
export const TRIES = 3;

/** A webhook delivery, as GitHub lists them. */
export interface Delivery {
  readonly id: number;
  readonly guid: string;
  /** Whether it succeeded: a 2xx status. */
  readonly delivered: boolean;
}

/** The most deliveries one `take` or `record` takes in: GitHub lists 100 a page. */
export const MAX_DELIVERIES = 1000;

export interface Pending {
  /** To send again, by delivery id: the oldest `limit`. */
  readonly redeliver: ReadonlyArray<{ readonly guid: string; readonly id: number }>;
  /** More are pending than `redeliver` holds. */
  readonly more: boolean;
  /** Tried `TRIES` times by now: given up. */
  readonly gaveUp: ReadonlyArray<string>;
}

/** What `settle` decided: the pending, and how many rows past their age it forgot. */
export interface Settled extends Pending {
  readonly pruned: number;
}

/** What the redelivery of failed webhooks keeps: `Redeliveries`. */
export interface RedeliveriesShape {
  /** The newest delivery seen: where the next listing starts. */
  readonly last: Effect.Effect<Option.Option<number>, StoreError>;
  /**
   * Takes in the deliveries since the last call, newest first, at most `MAX_DELIVERIES`, as one
   * batch: the ones to send again, up to `limit` (1 to `MAX_PAGE`), those never attempted first,
   * then by their last attempt, each by delivery id. `last` becomes the newest given, and never
   * goes back. A delivery older than the one a guid's row holds changes nothing of it, so a
   * listing taken in again, or out of order, is harmless.
   */
  readonly take: (
    deliveries: ReadonlyArray<Delivery>,
    now: number,
    limit: number,
  ) => Effect.Effect<Pending, StoreError>;
  /**
   * Records part of a listing, newest first, at most `MAX_DELIVERIES`: what each guid's
   * deliveries say, and nothing else. It gives nothing up and moves no cursor, so a listing in
   * several parts is recorded whole before anything is decided on it; and it never moves a row
   * backwards, so recording a part twice is harmless.
   */
  readonly record: (
    deliveries: ReadonlyArray<Delivery>,
    now: number,
  ) => Effect.Effect<void, StoreError>;
  /**
   * Decides, once a whole listing is recorded, in one batch and in this order: gives up the
   * rows tried `TRIES` times; forgets up to `pruneLimit` rows untouched since `pruneBefore`;
   * moves `last` to `newest`, never back; and selects the pending, as `take` does.
   */
  readonly settle: (
    newest: Option.Option<number>,
    now: number,
    limit: number,
    prune: { readonly before: number; readonly limit: number },
  ) => Effect.Effect<Settled, StoreError>;
  /**
   * One try of delivery `id`, and to the back of the pending: GitHub took the redelivery, or
   * said it no longer has the delivery (which may be a moment's answer, so it gets its `TRIES`
   * too). Nothing if the row has moved on to another delivery; no time moves backwards.
   */
  readonly sent: (guid: string, id: number, now: number) => Effect.Effect<void, StoreError>;
  /**
   * GitHub refused the redelivery of `id`: no try, but to the back of the pending. Its age
   * stays. Nothing if the row has moved on; no time moves backwards.
   */
  readonly refused: (guid: string, id: number, now: number) => Effect.Effect<void, StoreError>;
  /**
   * Forgets up to `limit` deliveries untouched since `before`: GitHub keeps them three days.
   * Call again while `remaining` is not 0.
   */
  readonly prune: (before: number, limit: number) => Effect.Effect<Swept, StoreError>;
  /**
   * Holds the one sweep for `holder` until `until`, if no other holds it at `now`: whether it
   * did. Two sweeps at once would each count a try of the same delivery.
   */
  readonly hold: (holder: string, now: number, until: number) => Effect.Effect<boolean, StoreError>;
  /** Lets the sweep go, if `holder` still holds it. */
  readonly release: (holder: string) => Effect.Effect<void, StoreError>;
  /**
   * This store, every write of it guarded by `holder`'s hold: each batch writes, first, a row
   * of `redelivery_guard` that only a holder of the sweep can write, and deletes it last, so a
   * sweep whose hold another has since taken writes nothing, and fails.
   */
  readonly heldBy: (holder: string) => RedeliveriesShape;
}

export class Redeliveries extends Context.Service<Redeliveries, RedeliveriesShape>()(
  "@mergeloop/workspace/Redeliveries",
) {
  static readonly layer = Layer.effect(
    Redeliveries,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const unguarded = yield* Batch;
      /** The statements that record `deliveries`: each guid's last word, never backwards. */
      const recording = (deliveries: ReadonlyArray<Delivery>, now: number) =>
        Effect.gen(function* () {
          yield* naturals({ now });
          if (deliveries.length > MAX_DELIVERIES) {
            return yield* new StoreError({
              message: `${deliveries.length} deliveries pass the ${MAX_DELIVERIES} one take takes`,
            });
          }
          for (const d of deliveries) {
            yield* naturals({ id: d.id });
            yield* recordFits("redeliveries", { guid: d.guid });
          }
          // Each guid's last word, oldest first as Rust took them in: a success drops it; a
          // failure after a success in this listing starts its tries over.
          const last = new Map<string, { id: number; delivered: boolean; restart: boolean }>();
          for (const d of [...deliveries].reverse()) {
            const before = last.get(d.guid);
            last.set(d.guid, {
              id: d.id,
              delivered: d.delivered,
              // Carried through every failure after the success, not just the first.
              restart: !d.delivered && ((before?.delivered ?? false) || (before?.restart ?? false)),
            });
          }
          const all = [...last.entries()];
          const done = JSON.stringify(
            all.filter(([, v]) => v.delivered || v.restart).map(([g, v]) => [g, v.id]),
          );
          const failed = JSON.stringify(
            all.filter(([, v]) => !v.delivered).map(([g, v]) => [g, v.id]),
          );
          return [
            // Never backwards: a success or a restart older than the row's delivery is past.
            sql`DELETE FROM redeliveries WHERE given_up = 0 AND EXISTS (SELECT 1
              FROM json_each(${done}) WHERE json_extract(value, '$[0]') = redeliveries.guid
                AND json_extract(value, '$[1]') >= redeliveries.delivery_id)`,
            // A repeat of the row's own delivery keeps its newer time.
            sql`INSERT INTO redeliveries (guid, delivery_id, updated_at)
              SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ${now}
              FROM json_each(${failed}) WHERE true
              ON CONFLICT (guid) DO UPDATE SET delivery_id = excluded.delivery_id,
                updated_at = max(redeliveries.updated_at, excluded.updated_at)
              WHERE redeliveries.given_up = 0
                AND excluded.delivery_id >= redeliveries.delivery_id`,
          ] as const;
        });

      /** The statements that decide, in order: give up, prune, move the cursor, select. */
      const settling = (
        newest: Option.Option<number>,
        now: number,
        limit: number,
        prune: Option.Option<{ readonly before: number; readonly limit: number }>,
      ) =>
        Effect.gen(function* () {
          yield* naturals({ now });
          yield* pageSize(limit);
          return [
            sql<{ guid: string }>`UPDATE redeliveries SET given_up = 1, updated_at = ${now}
              WHERE given_up = 0 AND tries >= ${TRIES} RETURNING guid`,
            Option.match(prune, {
              onNone: () => sql<{ guid: string }>`SELECT guid FROM redeliveries WHERE false`,
              onSome: (p) => sql<{ guid: string }>`DELETE FROM redeliveries WHERE guid IN
                (SELECT guid FROM redeliveries WHERE updated_at < ${p.before} LIMIT ${p.limit})
                RETURNING guid`,
            }),
            Option.match(newest, {
              onNone: () => sql`SELECT 1 WHERE false`,
              onSome: (id) => sql`INSERT INTO redelivery_cursor (id, last) VALUES (1, ${id})
                ON CONFLICT (id) DO UPDATE SET last = max(last, excluded.last)`,
            }),
            sql<{ guid: string; delivery_id: number }>`SELECT guid, delivery_id
              FROM redeliveries WHERE given_up = 0 ORDER BY attempted_at, delivery_id
              LIMIT ${limit + 1}`,
          ] as const;
        });

      const pendingOf = (
        gaveUp: ReadonlyArray<{ readonly guid: string }>,
        pending: ReadonlyArray<{ readonly guid: string; readonly delivery_id: number }>,
        limit: number,
      ): Pending => ({
        redeliver: pending.slice(0, limit).map((r) => ({ guid: r.guid, id: r.delivery_id })),
        more: pending.length > limit,
        gaveUp: gaveUp.map((r) => r.guid).sort(),
      });

      /** The store, its writes guarded by `holder`'s hold when one is given. */
      const make = (holder: string | undefined): RedeliveriesShape => {
        const batch = {
          run: <const S extends ReadonlyArray<Statement.Statement<object>>>(statements: S) =>
            holder === undefined
              ? unguarded.run(statements)
              : Effect.gen(function* () {
                  const token = crypto.randomUUID();
                  const results = yield* unguarded
                    .run([
                      sql`INSERT INTO redelivery_guard (token, held)
                        SELECT ${token}, count(*) FROM redelivery_runs
                        WHERE id = 1 AND holder = ${holder}`,
                      ...statements,
                      sql`DELETE FROM redelivery_guard WHERE token = ${token}`,
                    ])
                    .pipe(
                      Effect.mapError((cause) =>
                        says(cause, /held = 1|CHECK constraint failed: redelivery_guard/)
                          ? new StoreError({ message: `${holder} no longer holds the sweep` })
                          : cause,
                      ),
                    );
                  return results.slice(1, -1) as unknown as Effect.Success<
                    ReturnType<typeof unguarded.run<S>>
                  >;
                }),
        };
        return Redeliveries.of({
          last: sql<{ last: number }>`SELECT last FROM redelivery_cursor WHERE id = 1`.pipe(
            Effect.map((rows) => option(rows[0]?.last)),
            wrap("read redelivery cursor"),
          ),
          take: (deliveries, now, limit) =>
            Effect.gen(function* () {
              const recorded = yield* recording(deliveries, now);
              const settled = yield* settling(option(deliveries[0]?.id), now, limit, Option.none());
              const [, , gaveUp, , , pending] = yield* batch.run([...recorded, ...settled]);
              return pendingOf(gaveUp, pending, limit);
            }).pipe(wrap("take failed deliveries")),
          record: (deliveries, now) =>
            Effect.gen(function* () {
              yield* batch.run(yield* recording(deliveries, now));
            }).pipe(wrap("record deliveries")),
          settle: (newest, now, limit, prune) =>
            Effect.gen(function* () {
              yield* naturals({ before: prune.before });
              yield* sweepSize(prune.limit);
              const [gaveUp, pruned, , pending] = yield* batch.run(
                yield* settling(newest, now, limit, Option.some(prune)),
              );
              return { ...pendingOf(gaveUp, pending, limit), pruned: pruned.length };
            }).pipe(wrap("settle deliveries")),
          hold: (holder, now, until) =>
            Effect.gen(function* () {
              yield* naturals({ now, until });
              yield* recordFits("redelivery_runs", { holder });
              const held = yield* sql<{ holder: string }>`INSERT INTO redelivery_runs
                (id, holder, held_until) VALUES (1, ${holder}, ${until})
              ON CONFLICT (id) DO UPDATE SET holder = excluded.holder,
                held_until = excluded.held_until
              WHERE redelivery_runs.held_until <= ${now}
              RETURNING holder`;
              return held.length === 1;
            }).pipe(wrap("hold the sweep")),
          release: (holder) =>
            sql`UPDATE redelivery_runs SET held_until = 0, holder = '' WHERE holder = ${holder}`.pipe(
              Effect.asVoid,
              wrap("release the sweep"),
            ),
          sent: (guid, id, now) =>
            Effect.gen(function* () {
              yield* naturals({ id, now });
              yield* batch.run([
                sql`UPDATE redeliveries SET tries = tries + 1,
                updated_at = max(updated_at, ${now}), attempted_at = max(attempted_at, ${now})
              WHERE guid = ${guid} AND delivery_id = ${id} AND given_up = 0`,
              ]);
            }).pipe(wrap("count redelivery")),
          refused: (guid, id, now) =>
            Effect.gen(function* () {
              yield* naturals({ id, now });
              // Its age stays: GitHub keeps a delivery three days, and `prune` goes by it.
              yield* batch.run([
                sql`UPDATE redeliveries SET attempted_at = max(attempted_at, ${now})
              WHERE guid = ${guid} AND delivery_id = ${id} AND given_up = 0`,
              ]);
            }).pipe(wrap("refuse redelivery")),
          prune: (before, limit) =>
            Effect.gen(function* () {
              yield* naturals({ before });
              yield* sweepSize(limit);
              const [gone, left] = yield* batch.run([
                sql<{ guid: string }>`DELETE FROM redeliveries WHERE guid IN (SELECT guid
                FROM redeliveries WHERE updated_at < ${before} LIMIT ${limit}) RETURNING guid`,
                sql<{ n: number }>`SELECT count(*) AS n FROM (SELECT 1 FROM redeliveries
                WHERE updated_at < ${before} LIMIT ${REMAINING_CAP})`,
              ]);
              return { deleted: gone.length, remaining: left[0]?.n ?? 0 };
            }).pipe(wrap("prune redeliveries")),
          heldBy: (other) => make(other),
        });
      };
      return make(undefined);
    }),
  );
}
