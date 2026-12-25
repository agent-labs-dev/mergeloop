// Routes only a dev stack serves, apart from `RoutesApi` so no production client or Worker
// carries them.
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { exempt, group } from "./Agent.ts";
import { RoutesApi } from "./Routes.ts";
import { RepoParams } from "./Wire.ts";

/** The skeleton of one repo's queue actor. */
export class QueueStatus extends Schema.Class<QueueStatus>("QueueStatus")({
  /** `<installation_id>/<owner>/<name>`. */
  key: Schema.String,
  /** Epoch millis of the last wake, null before the first. */
  woke_at: Schema.NullOr(Schema.Int),
  /** Epoch millis the alarm fires at, null when none is set. */
  alarm_at: Schema.NullOr(Schema.Int),
  /** How many times the alarm has fired. */
  ticks: Schema.Int,
}) {}

/** One check of the store probe. */
export class ProbeCheck extends Schema.Class<ProbeCheck>("ProbeCheck")({
  name: Schema.String,
  ok: Schema.Boolean,
  detail: Schema.String,
}) {}

/** A limit the probe found: the largest size that worked, and why the next did not. */
export const ProbeMeasured = Schema.Struct({
  max: Schema.Int,
  /** The search reached its ceiling: the limit is `max` or more. */
  capped: Schema.Boolean,
  refusal: Schema.String,
});

/** What `@mergeloop/store/probe` found in the queue's Durable Object. */
export class StoreProbe extends Schema.Class<StoreProbe>("StoreProbe")({
  checks: Schema.Array(ProbeCheck),
  limits: Schema.Struct({
    value: ProbeMeasured,
    row: ProbeMeasured,
    bound_parameters: ProbeMeasured,
    statement: ProbeMeasured,
    statement_100kib: Schema.Boolean,
    store_row_limit: Schema.Int,
  }),
}) {}

/**
 * An installation in a dev route: from 1, in decimal digits only, as the queue's key is built
 * from it. Not a Rust route's, so not the Rust's `u64`.
 */
const DevInstallation: Schema.Codec<number, string> = Schema.String.check(
  Schema.isPattern(/^[0-9]+$/),
).pipe(
  Schema.decodeTo(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    SchemaTransformation.numberFromString,
  ),
);

const QueueParams = { installation: DevInstallation, ...RepoParams };

const DEV = "Only a dev stack serves it: it drives the queue's actor by hand, with no auth.";

/** Drives a repo's queue actor by hand. No auth: only a dev stack serves it. */
export class DevGroup extends group(
  "dev",
  exempt(
    HttpApiEndpoint.post("wake", "/api/dev/installations/:installation/repos/:owner/:name/wake", {
      params: QueueParams,
      success: QueueStatus,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.get("queue", "/api/dev/installations/:installation/repos/:owner/:name/queue", {
      params: QueueParams,
      success: QueueStatus,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.post("storeProbe", "/api/dev/store-probe", {
      success: StoreProbe,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
) {}

/** `RoutesApi` plus the dev routes. Same id, so the production groups' handlers serve it as they are. */
export const MergeLoopDevApi = RoutesApi.add(DevGroup);
