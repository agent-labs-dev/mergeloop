// What the redelivery of failed webhooks keeps between its runs: ported from `Failed` in
// `crates/mergepatrol/src/redeliver.rs`, which kept it in memory, so a restart forgot it.

import { StoreError, wrap } from "@mergeloop/store/errors";
import { naturals, option } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";
import { recordFits } from "./internal.ts";
import { REMAINING_CAP, type Swept, sweepSize } from "./Sessions.ts";
import { pageSize } from "./Workspaces.ts";

/** A delivery fails this often for a reason a redelivery does not fix. */
export const TRIES = 3;

/** A webhook delivery, as GitHub lists them. */
export interface Delivery {
  readonly id: number;
  readonly guid: string;
  /** Whether it succeeded: a 2xx status. */
  readonly delivered: boolean;
}

/** The most deliveries one `take` takes in: GitHub lists 100 a page. */
export const MAX_DELIVERIES = 1000;

export interface Pending {
  /** To send again, by delivery id: the oldest `limit`. */
  readonly redeliver: ReadonlyArray<{ readonly guid: string; readonly id: number }>;
  /** More are pending than `redeliver` holds. */
  readonly more: boolean;
  /** Tried `TRIES` times by now: given up. */
  readonly gaveUp: ReadonlyArray<string>;
}

/**
 * Where the redelivery sweep is in GitHub's listing, newest first. Every delivery up to `last`
 * is taken in; a catch-up in progress began at a listing whose newest was `top`, and goes on from
 * the page `next` names, until it meets `last`: then `top` is the new `last`.
 */
export interface Place {
  readonly last: Option.Option<number>;
  readonly catchUp: Option.Option<{ readonly top: number; readonly next: string }>;
}

export class Redeliveries extends Context.Service<
  Redeliveries,
  {
    /** The newest delivery seen: where the next listing starts. */
    readonly last: Effect.Effect<Option.Option<number>, StoreError>;
    /** Where the sweep is: `last`, and a catch-up in progress. */
    readonly place: Effect.Effect<Place, StoreError>;
    /**
     * Takes in the deliveries since the last call, newest first, at most `MAX_DELIVERIES`, as one
     * batch: the ones to send again, up to `limit` (1 to `MAX_PAGE`), those never attempted first,
     * then by their last attempt, each by delivery id. In the same batch the place becomes
     * `place`, or without it `last` becomes the newest delivery given.
     */
    readonly take: (
      deliveries: ReadonlyArray<Delivery>,
      now: number,
      limit: number,
      place?: Place,
    ) => Effect.Effect<Pending, StoreError>;
    /** GitHub took the redelivery: one try, and to the back of the pending. */
    readonly sent: (guid: string, now: number) => Effect.Effect<void, StoreError>;
    /** GitHub refused the redelivery: no try, but to the back of the pending. Its age stays. */
    readonly refused: (guid: string, now: number) => Effect.Effect<void, StoreError>;
    /** GitHub no longer has the delivery: given up at once. */
    readonly gone: (guid: string, now: number) => Effect.Effect<void, StoreError>;
    /**
     * Forgets up to `limit` deliveries untouched since `before`: GitHub keeps them three days.
     * Call again while `remaining` is not 0.
     */
    readonly prune: (before: number, limit: number) => Effect.Effect<Swept, StoreError>;
  }
>()("@mergeloop/workspace/Redeliveries") {
  static readonly layer = Layer.effect(
    Redeliveries,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;
      return Redeliveries.of({
        last: sql<{ last: number }>`SELECT last FROM redelivery_cursor WHERE id = 1`.pipe(
          Effect.map((rows) => option(rows[0]?.last)),
          wrap("read redelivery cursor"),
        ),
        place: sql<{
          last: number;
          catch_up_top: number | null;
          catch_up_next: string | null;
        }>`SELECT last, catch_up_top, catch_up_next FROM redelivery_cursor WHERE id = 1`.pipe(
          Effect.map((rows): Place => {
            const row = rows[0];
            return {
              last: option(row?.last),
              catchUp:
                row?.catch_up_top != null && row.catch_up_next != null
                  ? Option.some({ top: row.catch_up_top, next: row.catch_up_next })
                  : Option.none(),
            };
          }),
          wrap("read redelivery place"),
        ),
        take: (deliveries, now, limit, place) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            yield* pageSize(limit);
            if (deliveries.length > MAX_DELIVERIES) {
              return yield* new StoreError({
                message: `${deliveries.length} deliveries pass the ${MAX_DELIVERIES} one take takes`,
              });
            }
            for (const d of deliveries) {
              yield* naturals({ id: d.id });
              yield* recordFits("redeliveries", { guid: d.guid });
            }
            const top = place === undefined ? undefined : Option.getOrUndefined(place.catchUp);
            if (place !== undefined) {
              if (Option.isNone(place.last) && top !== undefined) {
                return yield* new StoreError({ message: "a catch-up needs a last delivery" });
              }
              yield* naturals({ last: Option.getOrElse(place.last, () => 0), top: top?.top ?? 0 });
              yield* recordFits("redelivery_cursor", { catch_up_next: top?.next ?? null });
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
                restart:
                  !d.delivered && ((before?.delivered ?? false) || (before?.restart ?? false)),
              });
            }
            const all = [...last.entries()];
            const done = JSON.stringify(
              all.filter(([, v]) => v.delivered || v.restart).map(([g]) => g),
            );
            const failed = JSON.stringify(
              all.filter(([, v]) => !v.delivered).map(([g, v]) => [g, v.id]),
            );
            const newest = deliveries[0];
            const [, , gaveUp, , pending] = yield* batch.run([
              sql`DELETE FROM redeliveries
                WHERE given_up = 0 AND guid IN (SELECT value FROM json_each(${done}))`,
              sql`INSERT INTO redeliveries (guid, delivery_id, updated_at)
                SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ${now}
                FROM json_each(${failed}) WHERE true
                ON CONFLICT (guid) DO UPDATE SET delivery_id = excluded.delivery_id,
                  updated_at = excluded.updated_at
                WHERE redeliveries.given_up = 0`,
              sql<{ guid: string }>`UPDATE redeliveries SET given_up = 1, updated_at = ${now}
                WHERE given_up = 0 AND tries >= ${TRIES} RETURNING guid`,
              place !== undefined
                ? Option.match(place.last, {
                    onNone: () => sql`SELECT 1 WHERE false`,
                    onSome: (last) => sql`INSERT INTO redelivery_cursor
                        (id, last, catch_up_top, catch_up_next)
                      VALUES (1, ${last}, ${top?.top ?? null}, ${top?.next ?? null})
                      ON CONFLICT (id) DO UPDATE SET last = excluded.last,
                        catch_up_top = excluded.catch_up_top,
                        catch_up_next = excluded.catch_up_next`,
                  })
                : newest === undefined
                  ? sql`SELECT 1 WHERE false`
                  : sql`INSERT INTO redelivery_cursor (id, last) VALUES (1, ${newest.id})
                      ON CONFLICT (id) DO UPDATE SET last = excluded.last`,
              sql<{ guid: string; delivery_id: number }>`SELECT guid, delivery_id
                FROM redeliveries WHERE given_up = 0 ORDER BY attempted_at, delivery_id
                LIMIT ${limit + 1}`,
            ]);
            return {
              redeliver: pending.slice(0, limit).map((r) => ({ guid: r.guid, id: r.delivery_id })),
              more: pending.length > limit,
              gaveUp: gaveUp.map((r) => r.guid).sort(),
            };
          }).pipe(wrap("take failed deliveries")),
        sent: (guid, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            yield* sql`UPDATE redeliveries SET tries = tries + 1, updated_at = ${now},
                attempted_at = ${now}
              WHERE guid = ${guid} AND given_up = 0`;
          }).pipe(wrap("count redelivery")),
        refused: (guid, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            // Its age stays: GitHub keeps a delivery three days, and `prune` goes by it.
            yield* sql`UPDATE redeliveries SET attempted_at = ${now}
              WHERE guid = ${guid} AND given_up = 0`;
          }).pipe(wrap("refuse redelivery")),
        gone: (guid, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            yield* sql`UPDATE redeliveries SET given_up = 1, updated_at = ${now}
              WHERE guid = ${guid} AND given_up = 0`;
          }).pipe(wrap("give up a gone delivery")),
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
      });
    }),
  );
}
