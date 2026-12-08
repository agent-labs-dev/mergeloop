import type { D1Database, D1DatabaseSession } from "@cloudflare/workers-types";
import * as D1Client from "@effect/sql-d1/D1Client";
import * as Layer from "effect/Layer";
import { Batch } from "./Batch.ts";
import { Billing } from "./Billing.ts";
import { History } from "./History.ts";
import { migrate } from "./Migrations.ts";
import { Projection } from "./Projection.ts";
import { Redeliveries } from "./Redeliveries.ts";
import { Secrets } from "./Secrets.ts";
import { Sessions } from "./Sessions.ts";
import { Settings } from "./Settings.ts";
import { Workspaces } from "./Workspaces.ts";

export * from "./Batch.ts";
export * from "./Billing.ts";
export * from "./History.ts";
export * as Migrations from "./Migrations.ts";
export * from "./Projection.ts";
export * from "./Redeliveries.ts";
export * from "./Secrets.ts";
export * from "./Sessions.ts";
export * from "./Settings.ts";
export * from "./Workspaces.ts";

/** Every service, over the `SqlClient` and `Batch` given. */
export const services = Layer.mergeAll(
  Workspaces.layer,
  Settings.layer,
  Sessions.layer,
  Secrets.layer,
  Billing.layer,
  Redeliveries.layer,
  History.layer,
  Projection.layer,
);

/** The services, built once the database is migrated. */
export const layer = services.pipe(Layer.provideMerge(Layer.effectDiscard(migrate)));

/**
 * The services on a D1 binding. Reads go wherever D1 sends them, a replica too: for reads that
 * must see a request's own writes, use `layerD1Session`.
 */
export const layerD1 = (db: D1Database) =>
  layer.pipe(Layer.provideMerge(Batch.d1), Layer.provideMerge(D1Client.layer({ db })));

/**
 * The services on one D1 session (`db.withSession(...)`): its queries are sequentially
 * consistent. `@effect/sql-d1` types its binding as `D1Database`, but calls only `prepare` and
 * `batch`, which a session has: the cast goes when the driver takes a session.
 */
export const layerD1Session = (session: D1DatabaseSession) =>
  layerD1(session as unknown as D1Database);
