import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import { PullStateView } from "./v1.ts";

const Positive = Schema.Int.check(Schema.isGreaterThan(0));

export class Health extends Schema.Class<Health>("Health")({
  version: Schema.String,
  /** Rows in D1's `workspaces`: proves the database answers. */
  workspaces: Schema.Int,
}) {}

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

export class SystemGroup extends HttpApiGroup.make("system").add(
  HttpApiEndpoint.get("health", "/api/health", { success: Health }),
) {}

export class V1Group extends HttpApiGroup.make("v1").add(
  HttpApiEndpoint.get("pull", "/api/v1/repos/:owner/:name/pulls/:number", {
    params: { owner: Schema.String, name: Schema.String, number: Positive },
    success: PullStateView,
    error: HttpApiError.NotFound,
  }),
) {}

const RepoParams = { installation: Positive, owner: Schema.String, name: Schema.String };

/** Drives a repo's queue actor by hand. Not for production: no auth yet. */
export class DevGroup extends HttpApiGroup.make("dev")
  .add(
    HttpApiEndpoint.post("wake", "/api/dev/installations/:installation/repos/:owner/:name/wake", {
      params: RepoParams,
      success: QueueStatus,
    }),
  )
  .add(
    HttpApiEndpoint.get("queue", "/api/dev/installations/:installation/repos/:owner/:name/queue", {
      params: RepoParams,
      success: QueueStatus,
    }),
  ) {}

/** Every route MergeLoop serves. The Worker, the typed client and the tests share it. */
export class MergeLoopApi extends HttpApi.make("MergeLoopApi")
  .add(SystemGroup)
  .add(V1Group)
  .add(DevGroup) {}
