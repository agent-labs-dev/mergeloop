// What the redelivery of failed webhooks keeps between its runs: ported from `Failed` in
// `crates/mergepatrol/src/redeliver.rs`, which kept it in memory, so a restart forgot it.

import { StoreError, wrap } from "@mergeloop/store/errors";
import { naturals, option } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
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

export class Redeliveries extends Context.Service<
  Redeliveries,
  {
    /** The newest delivery seen: where the next listing starts. */
    readonly last: Effect.Effect<Option.Option<number>, StoreError>;
    /**
     * Takes in the deliveries since the last call, newest first, at most `MAX_DELIVERIES`, as one
     * batch: the ones to send again, oldest first, up to `limit` (1 to `MAX_PAGE`).
     */
    readonly take: (
      deliveries: ReadonlyArray<Delivery>,
      now: number,
      limit: number,
    ) => Effect.Effect<Pending, StoreError>;
    /** GitHub took the redelivery: one try. */
    readonly sent: (guid: string, now: number) => Effect.Effect<void, StoreError>;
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
        take: (deliveries, now, limit) =>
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
              newest === undefined
                ? sql`SELECT 1 WHERE false`
                : sql`INSERT INTO redelivery_cursor (id, last) VALUES (1, ${newest.id})
                    ON CONFLICT (id) DO UPDATE SET last = excluded.last`,
              sql<{ guid: string; delivery_id: number }>`SELECT guid, delivery_id
                FROM redeliveries WHERE given_up = 0 ORDER BY delivery_id LIMIT ${limit + 1}`,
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
            yield* sql`UPDATE redeliveries SET tries = tries + 1, updated_at = ${now}
              WHERE guid = ${guid} AND given_up = 0`;
          }).pipe(wrap("count redelivery")),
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
