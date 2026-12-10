import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { PullStateView } from "./v1.ts";

/** An integer from 1 to `max` in decimal digits only: `Number` would also take `1e2` or `0x10`. */
const decimal = (max: number) =>
  Schema.String.check(Schema.isPattern(/^[0-9]+$/)).pipe(
    Schema.decodeTo(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: max })),
      SchemaTransformation.numberFromString,
    ),
  );

/** A PR number: `PullStateView.number` is a u32. */
export const PullNumber = decimal(4_294_967_295);

/** A GitHub App installation id. */
export const InstallationId = decimal(Number.MAX_SAFE_INTEGER);

/**
 * An owner or repo name as one path segment: non-empty and slash-free, as `RepoName::parse`
 * requires. The router decodes `%2F` first, so `a%2Fb` is refused too and no two paths name
 * the same repo.
 */
export const RepoSegment = Schema.String.check(Schema.isPattern(/^[^/]+$/));

export const RepoParams = { owner: RepoSegment, name: RepoSegment };

export class Health extends Schema.Class<Health>("Health")({
  version: Schema.String,
  /** Rows in D1's `workspaces`: proves the database answers. */
  workspaces: Schema.Int,
}) {}

export class SystemGroup extends HttpApiGroup.make("system").add(
  HttpApiEndpoint.get("health", "/api/health", {
    success: Health,
    error: HttpApiError.ServiceUnavailable,
  }),
) {}

export class V1Group extends HttpApiGroup.make("v1").add(
  /**
   * 200 with `queue`, `merged` and `ejected` null for a PR that was never queued, as
   * `crates/web/src/v1.rs` answers; 404 only when MergeLoop is not on the repo for the caller.
   */
  HttpApiEndpoint.get("pull", "/api/v1/repos/:owner/:name/pulls/:number", {
    params: { ...RepoParams, number: PullNumber },
    success: PullStateView,
    error: [HttpApiError.NotFound, HttpApiError.ServiceUnavailable],
  }),
) {}

/**
 * Every route MergeLoop serves in production. The Worker, the typed client and the tests share
 * it; `@mergeloop/api/dev` adds the routes only a dev stack serves.
 */
export class MergeLoopApi extends HttpApi.make("MergeLoopApi").add(SystemGroup).add(V1Group) {}
