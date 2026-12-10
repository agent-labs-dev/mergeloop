// The versioned API under `/api/v1`, for other apps: `crates/web/src/v1.rs`. Its views are in
// `../v1.ts`, which the dashboard's routes share.
import { CallerMiddleware } from "@mergeloop/auth";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Schema from "effect/Schema";
import { exempt, group } from "../Agent.ts";
import { Body } from "../Errors.ts";
import { PullStateView, PullsView } from "../v1.ts";
import { PullNumber, RepoParams } from "../Wire.ts";

const FOR_OTHER_APPS =
  "For other apps, by repo and with an ETag. An agent calls `pull_status`, which says the same where MergeLoop is installed.";

export class V1Group extends group(
  "v1",
  /**
   * 200 with `queue`, `merged` and `ejected` null for a PR that was never queued; 404 only when
   * MergeLoop is not on the repo for the caller; 304 when `If-None-Match` holds its ETag.
   */
  exempt(
    HttpApiEndpoint.get("pull", "/api/v1/repos/:owner/:name/pulls/:number", {
      params: { ...RepoParams, number: PullNumber },
      success: PullStateView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    FOR_OTHER_APPS,
  ),
  /** `numbers`: the PRs' numbers, comma-separated, up to 100. */
  exempt(
    HttpApiEndpoint.get("pulls", "/api/v1/repos/:owner/:name/pulls", {
      params: RepoParams,
      query: { numbers: Schema.String },
      success: PullsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    FOR_OTHER_APPS,
  ),
) {}
