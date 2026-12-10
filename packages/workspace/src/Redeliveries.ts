// What the redelivery of failed webhooks keeps between its runs: ported from `Failed` in
// `crates/mergepatrol/src/redeliver.rs`, which kept it in memory, so a restart forgot it.

import { type StoreError, wrap } from "@mergeloop/store/errors";
import { naturals, option } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";

/** A delivery fails this often for a reason a redelivery does not fix. */
export const TRIES = 3;

/** A webhook delivery, as GitHub lists them. */
export interface Delivery {
  readonly id: number;
  readonly guid: string;
  /** Whether it succeeded: a 2xx status. */
  readonly delivered: boolean;
}

export interface Taken {
  /** To send again, by delivery id. */
  readonly redeliver: ReadonlyArray<{ readonly guid: string; readonly id: number }>;
  /** Tried `TRIES` times by now: given up. */
  readonly gaveUp: ReadonlyArray<string>;
}

export class Redeliveries extends Context.Service<
  Redeliveries,
  {
    /** The newest delivery seen: where the next listing starts. */
    readonly last: Effect.Effect<Option.Option<number>, StoreError>;
    /**
     * Takes in the deliveries since the last call, newest first, as one batch: the ones to send
     * again, oldest first.
     */
    readonly take: (
      deliveries: ReadonlyArray<Delivery>,
      now: number,
    ) => Effect.Effect<Taken, StoreError>;
    /** GitHub took the redelivery: one try. */
    readonly sent: (guid: string, now: number) => Effect.Effect<void, StoreError>;
    /** Forgets deliveries untouched since `before`: GitHub keeps them three days. */
    readonly prune: (before: number) => Effect.Effect<number, StoreError>;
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
        take: (deliveries, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            for (const d of deliveries) yield* naturals({ id: d.id });
            // Each guid's last word, oldest first as Rust took them in: a success drops it; a
            // failure after a success in this listing starts its tries over.
            const last = new Map<string, { id: number; delivered: boolean; restart: boolean }>();
            for (const d of [...deliveries].reverse()) {
              const before = last.get(d.guid);
              last.set(d.guid, {
                id: d.id,
                delivered: d.delivered,
                restart: !d.delivered && (before?.delivered ?? false),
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
                FROM redeliveries WHERE given_up = 0 ORDER BY delivery_id`,
            ]);
            return {
              redeliver: pending.map((r) => ({ guid: r.guid, id: r.delivery_id })),
              gaveUp: gaveUp.map((r) => r.guid).sort(),
            };
          }).pipe(wrap("take failed deliveries")),
        sent: (guid, now) =>
          sql`UPDATE redeliveries SET tries = tries + 1, updated_at = ${now}
            WHERE guid = ${guid} AND given_up = 0`.pipe(Effect.asVoid, wrap("count redelivery")),
        prune: (before) =>
          sql<{ guid: string }>`DELETE FROM redeliveries WHERE updated_at < ${before}
            RETURNING guid`.pipe(
            Effect.map((rows) => rows.length),
            wrap("prune redeliveries"),
          ),
      });
    }),
  );
}
