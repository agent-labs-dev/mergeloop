// Which client each service may run on. A D1 binding used as it is always reaches the primary;
// only a session (`db.withSession(...)`) may be served by a read replica
// (developers.cloudflare.com/d1/best-practices/read-replication: without the Sessions API "all
// queries will continue to be executed only by the primary database").
//
// - Primary only (`layerPrimary`): everything that authorises a request or holds a secret:
//   `Sessions`, `SecretRows`; and every writer: `Workspaces`, `Settings`, `Billing`,
//   `Redeliveries`, `Projection`, `Retention`, `Discovered`, `Pushes`, `StripeLedger`. A revoked session or a deleted key read from a
//   lagging replica would still let its holder in, and an attacker replaying a stolen cookie
//   presents no bookmark.
// - A session may serve (`layerDashboard`): `History` alone, read-only, where a page a moment
//   old is harmless. Start it from the bookmark of the request's last write to read that write.
//
// No layer migrates: `migrate` is the one entry point, run once before the services.
import type { D1Database, D1DatabaseSession, D1SessionBookmark } from "@cloudflare/workers-types";
import * as D1Client from "@effect/sql-d1/D1Client";
import * as Layer from "effect/Layer";
import { Batch } from "./Batch.ts";
import { Billing } from "./Billing.ts";
import { Discovered } from "./Discovered.ts";
import { History } from "./History.ts";
import { Projection } from "./Projection.ts";
import { Pushes } from "./Pushes.ts";
import { Redeliveries } from "./Redeliveries.ts";
import { Retention } from "./Retention.ts";
import * as SecretRowsD1 from "./Secrets.ts";
import { Sessions } from "./Sessions.ts";
import { Settings } from "./Settings.ts";
import { StripeLedger } from "./StripeLedger.ts";
import { Workspaces } from "./Workspaces.ts";

export * from "./Batch.ts";
export * from "./Billing.ts";
export * from "./Discovered.ts";
export * from "./History.ts";
export * as Migrations from "./Migrations.ts";
export { migrate } from "./Migrations.ts";
export * from "./Projection.ts";
export * from "./Pushes.ts";
export * from "./Redeliveries.ts";
export * from "./Retention.ts";
export * from "./Sessions.ts";
export * from "./Settings.ts";
export * from "./StripeLedger.ts";
export * from "./Workspaces.ts";

/** `SecretRows`, `@mergeloop/vault`'s port, on the workspace database. */
export const secretRows = SecretRowsD1.layer;

/** The services that need the primary, over the `SqlClient` and `Batch` given. */
export const primaryServices = Layer.mergeAll(
  Workspaces.layer,
  Settings.layer,
  Sessions.layer,
  SecretRowsD1.layer,
  Billing.layer,
  Redeliveries.layer,
  Projection.layer,
  Retention.layer,
  History.layer,
  Discovered.layer,
  Pushes.layer,
  StripeLedger.layer,
);

/** What a dashboard read may run on a replica. */
export const dashboardServices = History.layer;

const d1 = (db: D1Database) => Batch.d1.pipe(Layer.provideMerge(D1Client.layer({ db })));

/** Every service on the binding as it is: the primary. */
export const layerPrimary = (db: D1Database) => primaryServices.pipe(Layer.provideMerge(d1(db)));

/**
 * A session for dashboard reads: from `bookmark` when the request wrote and must read its write,
 * else from any replica. `bookmark` is what the write's session's `getBookmark()` returned.
 */
export const dashboardSession = (db: D1Database, bookmark?: D1SessionBookmark): D1DatabaseSession =>
  db.withSession(bookmark ?? "first-unconstrained");

/**
 * `History` on a session. `@effect/sql-d1` types its binding as `D1Database` but calls only
 * `prepare` and `batch`, which a session has: the cast goes when the driver takes a session.
 */
export const layerDashboard = (session: D1DatabaseSession) =>
  dashboardServices.pipe(Layer.provideMerge(d1(session as unknown as D1Database)));
