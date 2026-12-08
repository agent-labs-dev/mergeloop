// Routes only a dev stack serves, apart from `MergeLoopApi` so no production client or Worker
// carries them.
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import { InstallationId, MergeLoopApi, RepoParams } from "./Api.ts";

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
  ) {}

/**
 * `MergeLoopApi` plus the dev routes. Same id, so the production groups' handlers serve it as
 * they are.
 */
export const MergeLoopDevApi = MergeLoopApi.add(DevGroup);
