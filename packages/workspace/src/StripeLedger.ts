// What billing keeps of Stripe, and only what Stripe cannot be asked for at the moment it is
// needed: each workspace's Stripe customer (Stripe's search finds a customer by its metadata only
// eventually), and the one seat sync's hold and where its last run stopped. Whether a session is
// open, whether a subscription bills, which is newest: those are asked of Stripe, never kept.
// Times are unix milliseconds. The Rust keeps neither: its checkout leaves the customer to
// Checkout, and its one process syncs seats in one loop.
import { type StoreError, wrap } from "@mergeloop/store/errors";
import { naturals } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { recordFits } from "./internal.ts";

/** A seat sync's hold, as a write it guards carries it: whose, and the time of the write. */
export interface SeatSyncHold {
  readonly holder: string;
  readonly now: number;
}

export class StripeLedger extends Context.Service<
  StripeLedger,
  {
    /** The workspace's Stripe customer, once made: one statement. */
    readonly customer: (installationId: number) => Effect.Effect<Option.Option<string>, StoreError>;
    /**
     * Records `customer` as the workspace's, unless it has one: the one that stands, in one
     * statement. Two requests that each made one keep the first.
     */
    readonly recordCustomer: (
      installationId: number,
      customer: string,
    ) => Effect.Effect<string, StoreError>;
    /** Takes the one seat sync for `holder` until `until`, unless another holds it at `now`. */
    readonly holdSeatSync: (
      holder: string,
      now: number,
      until: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** Whether `holder` holds the seat sync until `until` at least. */
    readonly holdsSeatSync: (holder: string, until: number) => Effect.Effect<boolean, StoreError>;
    /** The installation the last sync got past: the next starts after it. */
    readonly seatSyncAfter: Effect.Effect<number, StoreError>;
    /** Records that the sync of `hold` got past `after`, while it holds. */
    readonly advanceSeatSync: (
      hold: SeatSyncHold,
      after: number,
    ) => Effect.Effect<void, StoreError>;
    readonly releaseSeatSync: (holder: string) => Effect.Effect<void, StoreError>;
  }
>()("@mergeloop/workspace/StripeLedger") {
  static readonly layer = Layer.effect(
    StripeLedger,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return StripeLedger.of({
        customer: (installationId) =>
          sql<{ customer: string }>`SELECT customer FROM stripe_customers
            WHERE installation_id = ${installationId}`.pipe(
            Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), (r) => r.customer)),
            wrap("read customer"),
          ),
        recordCustomer: (installationId, customer) =>
          Effect.gen(function* () {
            yield* naturals({ installationId });
            yield* recordFits("stripe_customers", { customer });
            // A no-op update on conflict, so the row that stands is returned either way.
            const rows = yield* sql<{ customer: string }>`INSERT INTO stripe_customers
                (installation_id, customer) VALUES (${installationId}, ${customer})
              ON CONFLICT (installation_id) DO UPDATE SET customer = stripe_customers.customer
              RETURNING customer`;
            const stands = rows[0];
            if (stands === undefined) {
              return yield* Effect.die(new Error("an upsert that returned no row"));
            }
            return stands.customer;
          }).pipe(wrap("record customer")),
        holdSeatSync: (holder, now, until) =>
          Effect.gen(function* () {
            yield* naturals({ now, until });
            yield* recordFits("seat_sync_runs", { holder });
            const held = yield* sql<{ holder: string }>`INSERT INTO seat_sync_runs
                (id, holder, held_until) VALUES (1, ${holder}, ${until})
              ON CONFLICT (id) DO UPDATE SET holder = excluded.holder,
                held_until = excluded.held_until
              WHERE seat_sync_runs.held_until <= ${now}
              RETURNING holder`;
            return held.length === 1;
          }).pipe(wrap("hold the seat sync")),
        holdsSeatSync: (holder, until) =>
          sql<{ n: number }>`SELECT count(*) AS n FROM seat_sync_runs
            WHERE id = 1 AND holder = ${holder} AND held_until >= ${until}`.pipe(
            Effect.map((rows) => (rows[0]?.n ?? 0) === 1),
            wrap("check the seat sync's hold"),
          ),
        seatSyncAfter: sql<{ after: number }>`SELECT after FROM seat_sync_runs WHERE id = 1`.pipe(
          Effect.map((rows) => rows[0]?.after ?? 0),
          wrap("read the seat sync's place"),
        ),
        advanceSeatSync: (hold, after) =>
          Effect.gen(function* () {
            yield* naturals({ after });
            yield* sql`UPDATE seat_sync_runs SET after = ${after}
              WHERE id = 1 AND holder = ${hold.holder} AND held_until > ${hold.now}`;
          }).pipe(wrap("advance the seat sync")),
        releaseSeatSync: (holder) =>
          sql`UPDATE seat_sync_runs SET held_until = 0, holder = '' WHERE holder = ${holder}`.pipe(
            Effect.asVoid,
            wrap("release the seat sync"),
          ),
      });
    }),
  );
}
