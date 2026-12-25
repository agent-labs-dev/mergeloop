// Hosted billing: each workspace's Stripe subscription, its seats, and the fair-use counts of
// public repos. Ported from `BillingStore` in `crates/store/src/billing.rs`. Times are unix
// milliseconds here, seconds in Postgres.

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
import type { SeatSyncHold } from "./StripeLedger.ts";
import { type Page, pageSize } from "./Workspaces.ts";

/** A workspace's Stripe subscription, as Stripe last told. */
export interface Subscription {
  readonly customer: string;
  readonly id: string;
  /** The subscription's one item: the seats. */
  readonly item: string;
  readonly status: string;
  readonly quantity: number;
  readonly trialEnd: Option.Option<number>;
}

/** The longest key a fair-use count may name. */
export const MAX_KEY = 200;

/** A key as a count names it: visible ASCII, at most `MAX_KEY` characters. */
const plainKey = (key: string) =>
  /^[\x21-\x7e]{1,200}$/.test(key)
    ? Effect.void
    : Effect.fail(
        new StoreError({ message: "a fair-use key is visible ASCII, at most 200 characters" }),
      );

/** `pr` for a PR that joined a queue, `job` for a job. */
export type FairUse = "pr" | "job";

/** A subscription whose quantity is not its workspace's seats. */
export interface Unsynced {
  readonly installationId: number;
  readonly subscription: Subscription;
  readonly seats: number;
}

type Row = {
  installation_id: number;
  stripe_customer: string;
  stripe_subscription: string;
  stripe_item: string;
  status: string;
  quantity: number;
  trial_end: number | null;
};

const subscription = (r: Row): Subscription => ({
  customer: r.stripe_customer,
  id: r.stripe_subscription,
  item: r.stripe_item,
  status: r.status,
  quantity: r.quantity,
  trialEnd: option(r.trial_end),
});

export class Billing extends Context.Service<
  Billing,
  {
    readonly subscription: (
      installationId: number,
    ) => Effect.Effect<Option.Option<Subscription>, StoreError>;
    readonly setSubscription: (
      installationId: number,
      s: Subscription,
    ) => Effect.Effect<void, StoreError>;
    readonly setQuantity: (
      installationId: number,
      quantity: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Saves `s` as the workspace's subscription only in place of the one read, `expected` (its
     * Stripe id; `None`: none stored), and only while `hold`, if given, still holds the seat
     * sync: one statement. Whether it was written.
     */
    readonly replaceSubscription: (
      installationId: number,
      s: Subscription,
      expected: Option.Option<string>,
      hold?: SeatSyncHold,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Sets the quantity of the workspace's subscription `subscription`, only while it is still the
     * one stored and `hold` holds the seat sync: one statement. Whether it was written.
     */
    readonly setQuantityOf: (
      installationId: number,
      subscription: string,
      quantity: number,
      hold: SeatSyncHold,
    ) => Effect.Effect<boolean, StoreError>;
    /** Gives `login` a seat: whether they had none. */
    readonly addSeat: (
      installationId: number,
      login: string,
      at: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** Frees `login`'s seat: whether they had one. */
    readonly removeSeat: (
      installationId: number,
      login: string,
    ) => Effect.Effect<boolean, StoreError>;
    /** The seats' logins, ignoring ASCII case, up to `limit` (at most `MAX_PAGE`) after `after`. */
    readonly seats: (
      installationId: number,
      limit: number,
      after: Option.Option<string>,
    ) => Effect.Effect<Page<string, string>, StoreError>;
    /** How many seats the workspace has: one statement. */
    readonly seatCount: (installationId: number) => Effect.Effect<number, StoreError>;
    /**
     * The live subscriptions whose quantity is not their seats, at least one, by installation,
     * up to `limit` after the installation `after`.
     */
    readonly unsynced: (
      limit: number,
      after: Option.Option<number>,
    ) => Effect.Effect<Page<Unsynced, number>, StoreError>;
    /** How many live subscriptions' quantity is not their seats: one statement. */
    readonly unsyncedCount: Effect.Effect<number, StoreError>;
    readonly recordFairUse: (
      installationId: number,
      kind: FairUse,
      at: number,
    ) => Effect.Effect<void, StoreError>;
    /** Takes back one of `kind` the workspace recorded at `at`: one statement, one row. */
    readonly unrecordFairUse: (
      installationId: number,
      kind: FairUse,
      at: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Counts one use of `kind` named `key` at `at`, unless that key is counted already: one
     * statement. Whether it counted now.
     */
    readonly countOnce: (
      installationId: number,
      kind: FairUse,
      key: string,
      at: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** Takes back the use of `kind` named `key`: one statement. Whether there was one. */
    readonly uncount: (
      installationId: number,
      kind: FairUse,
      key: string,
    ) => Effect.Effect<boolean, StoreError>;
    /** How many of `kind` the workspace recorded since `since`, inclusive. */
    readonly fairUseSince: (
      installationId: number,
      kind: FairUse,
      since: number,
    ) => Effect.Effect<number, StoreError>;
    /** Deletes up to `limit` uses recorded before `before`. Call again while `remaining` is not 0. */
    readonly pruneFairUse: (before: number, limit: number) => Effect.Effect<Swept, StoreError>;
  }
>()("@mergeloop/workspace/Billing") {
  static readonly layer = Layer.effect(
    Billing,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;
      return Billing.of({
        subscription: (installationId) =>
          sql<Row>`SELECT * FROM billing WHERE installation_id = ${installationId}`.pipe(
            Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), subscription)),
            wrap("read subscription"),
          ),
        setSubscription: (installationId, s) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, quantity: s.quantity });
            if (Option.isSome(s.trialEnd)) yield* naturals({ trialEnd: s.trialEnd.value });
            yield* recordFits("billing", {
              stripe_customer: s.customer,
              stripe_subscription: s.id,
              stripe_item: s.item,
              status: s.status,
            });
            yield* sql`INSERT INTO billing (installation_id, stripe_customer, stripe_subscription,
                stripe_item, status, quantity, trial_end)
              VALUES (${installationId}, ${s.customer}, ${s.id}, ${s.item}, ${s.status},
                ${s.quantity}, ${Option.getOrNull(s.trialEnd)})
              ON CONFLICT (installation_id) DO UPDATE SET stripe_customer = excluded.stripe_customer,
                stripe_subscription = excluded.stripe_subscription,
                stripe_item = excluded.stripe_item, status = excluded.status,
                quantity = excluded.quantity, trial_end = excluded.trial_end`;
          }).pipe(wrap("save subscription")),
        setQuantity: (installationId, quantity) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, quantity });
            yield* sql`UPDATE billing SET quantity = ${quantity}
              WHERE installation_id = ${installationId}`;
          }).pipe(wrap("save quantity")),
        replaceSubscription: (installationId, s, expected, hold) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, quantity: s.quantity });
            if (Option.isSome(s.trialEnd)) yield* naturals({ trialEnd: s.trialEnd.value });
            yield* recordFits("billing", {
              stripe_customer: s.customer,
              stripe_subscription: s.id,
              stripe_item: s.item,
              status: s.status,
            });
            const held =
              hold === undefined
                ? sql`1 = 1`
                : sql`EXISTS (SELECT 1 FROM seat_sync_runs WHERE id = 1
                    AND holder = ${hold.holder} AND held_until > ${hold.now})`;
            const over = Option.match(expected, {
              onNone: () => sql`0`,
              onSome: (id) => sql`billing.stripe_subscription = ${id}`,
            });
            const rows = yield* sql<{ installation_id: number }>`INSERT INTO billing
                (installation_id, stripe_customer, stripe_subscription, stripe_item, status,
                 quantity, trial_end)
              SELECT ${installationId}, ${s.customer}, ${s.id}, ${s.item}, ${s.status},
                ${s.quantity}, ${Option.getOrNull(s.trialEnd)}
              WHERE ${held}
              ON CONFLICT (installation_id) DO UPDATE SET stripe_customer = excluded.stripe_customer,
                stripe_subscription = excluded.stripe_subscription,
                stripe_item = excluded.stripe_item, status = excluded.status,
                quantity = excluded.quantity, trial_end = excluded.trial_end
              WHERE ${over}
              RETURNING installation_id`;
            return rows.length === 1;
          }).pipe(wrap("replace subscription")),
        setQuantityOf: (installationId, subscription, quantity, hold) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, quantity });
            const rows = yield* sql<{ installation_id: number }>`UPDATE billing
              SET quantity = ${quantity}
              WHERE installation_id = ${installationId} AND stripe_subscription = ${subscription}
                AND EXISTS (SELECT 1 FROM seat_sync_runs WHERE id = 1
                  AND holder = ${hold.holder} AND held_until > ${hold.now})
              RETURNING installation_id`;
            return rows.length === 1;
          }).pipe(wrap("save quantity")),
        addSeat: (installationId, login, at) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, at });
            yield* recordFits("seats", { login });
            const rows = yield* sql<{ login: string }>`INSERT INTO seats
                (installation_id, login, added_at)
              VALUES (${installationId}, ${login}, ${at})
              ON CONFLICT DO NOTHING RETURNING login`;
            return rows.length === 1;
          }).pipe(wrap("add seat")),
        removeSeat: (installationId, login) =>
          sql<{ login: string }>`DELETE FROM seats
            WHERE installation_id = ${installationId} AND login = ${login} RETURNING login`.pipe(
            Effect.map((rows) => rows.length === 1),
            wrap("remove seat"),
          ),
        seatCount: (installationId) =>
          sql<{ n: number }>`SELECT count(*) AS n FROM seats
            WHERE installation_id = ${installationId}`.pipe(
            Effect.map((rows) => rows[0]?.n ?? 0),
            wrap("count seats"),
          ),
        // GitHub logins are ASCII, where SQLite's `lower` and Postgres's agree.
        seats: (installationId, limit, after) =>
          Effect.gen(function* () {
            yield* pageSize(limit);
            const past = Option.match(after, {
              onNone: () => sql`1 = 1`,
              onSome: (login) => sql`(lower(login), login) > (lower(${login}), ${login})`,
            });
            const rows = yield* sql<{ login: string }>`SELECT login FROM seats
              WHERE installation_id = ${installationId} AND ${past}
              ORDER BY lower(login), login LIMIT ${limit + 1}`;
            const logins = rows.map((r) => r.login);
            return {
              rows: logins.slice(0, limit),
              next: logins.length > limit ? Option.fromNullishOr(logins[limit - 1]) : Option.none(),
            };
          }).pipe(wrap("read seats")),
        unsynced: (limit, after) =>
          Effect.gen(function* () {
            yield* pageSize(limit);
            const rows = yield* sql<Row & { seats: number }>`SELECT b.*,
                max(count(s.login), 1) AS seats
              FROM billing b LEFT JOIN seats s USING (installation_id)
              WHERE b.status IN ('trialing', 'active', 'past_due')
                AND b.installation_id > ${Option.getOrElse(after, () => -1)}
              GROUP BY b.installation_id
              HAVING max(count(s.login), 1) <> b.quantity
              ORDER BY b.installation_id LIMIT ${limit + 1}`;
            const all = rows.map((r) => ({
              installationId: r.installation_id,
              subscription: subscription(r),
              seats: r.seats,
            }));
            return {
              rows: all.slice(0, limit),
              next:
                all.length > limit
                  ? Option.fromNullishOr(all[limit - 1]?.installationId)
                  : Option.none(),
            };
          }).pipe(wrap("read unsynced subscriptions")),
        unsyncedCount: sql<{ n: number }>`SELECT count(*) AS n FROM (SELECT b.installation_id
            FROM billing b LEFT JOIN seats s USING (installation_id)
            WHERE b.status IN ('trialing', 'active', 'past_due')
            GROUP BY b.installation_id
            HAVING max(count(s.login), 1) <> b.quantity)`.pipe(
          Effect.map((rows) => rows[0]?.n ?? 0),
          wrap("count unsynced subscriptions"),
        ),
        recordFairUse: (installationId, kind, at) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, at });
            yield* sql`INSERT INTO fair_use (installation_id, kind, at)
              VALUES (${installationId}, ${kind}, ${at})`;
          }).pipe(wrap("record fair use")),
        // One statement: D1 runs one at a time, so no other refund takes the same row between.
        unrecordFairUse: (installationId, kind, at) =>
          sql`DELETE FROM fair_use WHERE rowid = (
              SELECT rowid FROM fair_use
              WHERE installation_id = ${installationId} AND kind = ${kind} AND at = ${at} LIMIT 1)`.pipe(
            Effect.asVoid,
            wrap("unrecord fair use"),
          ),
        countOnce: (installationId, kind, key, at) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, at });
            yield* plainKey(key);
            const rows = yield* sql<{ one: number }>`INSERT OR IGNORE INTO fair_use
              (installation_id, kind, at, key) VALUES (${installationId}, ${kind}, ${at}, ${key})
              RETURNING 1 AS one`;
            return rows.length === 1;
          }).pipe(wrap("count fair use once")),
        uncount: (installationId, kind, key) =>
          Effect.gen(function* () {
            yield* naturals({ installationId });
            yield* plainKey(key);
            const rows = yield* sql<{ one: number }>`DELETE FROM fair_use
              WHERE installation_id = ${installationId} AND kind = ${kind} AND key = ${key}
              RETURNING 1 AS one`;
            return rows.length === 1;
          }).pipe(wrap("uncount fair use")),
        fairUseSince: (installationId, kind, since) =>
          sql<{ n: number }>`SELECT count(*) AS n FROM fair_use
            WHERE installation_id = ${installationId} AND kind = ${kind} AND at >= ${since}`.pipe(
            Effect.map((rows) => rows[0]?.n ?? 0),
            wrap("count fair use"),
          ),
        pruneFairUse: (before, limit) =>
          Effect.gen(function* () {
            yield* naturals({ before });
            yield* sweepSize(limit);
            const [gone, left] = yield* batch.run([
              sql<{ at: number }>`DELETE FROM fair_use WHERE rowid IN
                (SELECT rowid FROM fair_use WHERE at < ${before} LIMIT ${limit}) RETURNING at`,
              sql<{ n: number }>`SELECT count(*) AS n FROM (SELECT 1 FROM fair_use
                WHERE at < ${before} LIMIT ${REMAINING_CAP})`,
            ]);
            return { deleted: gone.length, remaining: left[0]?.n ?? 0 };
          }).pipe(wrap("prune fair use")),
      });
    }),
  );
}
