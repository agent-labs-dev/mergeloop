// What the Worker mounts today. The one table of every route is `RoutesApi`, in `Routes.ts`.
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { SystemGroup } from "./System.ts";
import { PullStateView } from "./v1.ts";
import { PullNumber, RepoParams } from "./Wire.ts";

export * from "./System.ts";

/**
 * What the Worker mounts today: the probe, and `v1`'s `pull` as the Worker's first slice declared
 * it. `apps/server` still builds its handlers on this; it goes once it mounts `RoutesApi`.
 *
 * @deprecated mount `RoutesApi`.
 */
export class MergeLoopApi extends HttpApi.make("MergeLoopApi")
  .add(SystemGroup)
  .add(
    HttpApiGroup.make("v1").add(
      HttpApiEndpoint.get("pull", "/api/v1/repos/:owner/:name/pulls/:number", {
        params: { ...RepoParams, number: PullNumber },
        success: PullStateView,
        error: [HttpApiError.NotFound, HttpApiError.ServiceUnavailable],
      }),
    ),
  ) {}
