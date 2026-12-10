// Routes only a dev stack serves, apart from `MergeLoopApi` so no production client or Worker
// carries them.
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import { MergeLoopApi } from "./Api.ts";
import { InstallationId, RepoParams } from "./Wire.ts";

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

const QueueParams = { installation: InstallationId, ...RepoParams };

/** Drives a repo's queue actor by hand. No auth: only a dev stack serves it. */
export class DevGroup extends HttpApiGroup.make("dev")
  .add(
    HttpApiEndpoint.post("wake", "/api/dev/installations/:installation/repos/:owner/:name/wake", {
      params: QueueParams,
      success: QueueStatus,
      error: HttpApiError.ServiceUnavailable,
    }),
  )
  .add(
    HttpApiEndpoint.get("queue", "/api/dev/installations/:installation/repos/:owner/:name/queue", {
      params: QueueParams,
      success: QueueStatus,
      error: HttpApiError.ServiceUnavailable,
    }),
  )
  .add(
    HttpApiEndpoint.post("storeProbe", "/api/dev/store-probe", {
      success: StoreProbe,
      error: HttpApiError.ServiceUnavailable,
    }),
  ) {}

/**
 * `MergeLoopApi` plus the dev routes. Same id, so the production groups' handlers serve it as
 * they are.
 */
export const MergeLoopDevApi = MergeLoopApi.add(DevGroup);
