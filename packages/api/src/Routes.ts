// Every route MergeLoop serves, grouped as `crates/web/src` groups their handlers, each with its
// agent side (`Agent.ts`): `RoutesApi`, the one table. The MCP server, the typed client and the
// tests derive from it. Its own entry, `@mergeloop/api/routes`, as it reaches `@mergeloop/auth`.
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { PullsGroup, QueueGroup, ReposGroup, SettingsGroup } from "./Api/Api.ts";
import { AuthGroup } from "./Api/Auth.ts";
import { BillingGroup } from "./Api/Billing.ts";
import { BuildsGroup } from "./Api/Builds.ts";
import { ChangelogGroup } from "./Api/Changelog.ts";
import { McpGroup } from "./Api/Mcp.ts";
import { NeedGroup } from "./Api/Need.ts";
import { OAuthGroup } from "./Api/OAuth.ts";
import { AgentReviewGroup, ReviewSettingsGroup } from "./Api/Review.ts";
import { ReviewStatsGroup } from "./Api/ReviewStats.ts";
import { V1Group } from "./Api/V1.ts";

export { V1Budget } from "./Api/V1.ts";

import { WebhooksGroup } from "./Api/Webhook.ts";
import { ApiErrors, BodyLimit } from "./Errors.ts";
import { SystemGroup } from "./System.ts";

export * as ApiViews from "./Api/Api.ts";
export * as AuthViews from "./Api/Auth.ts";
export * as BillingViews from "./Api/Billing.ts";
export * as BuildsViews from "./Api/Builds.ts";
export * as ChangelogViews from "./Api/Changelog.ts";
export * as NeedViews from "./Api/Need.ts";
export * as OAuthViews from "./Api/OAuth.ts";
export * as ReviewViews from "./Api/Review.ts";
export * as ReviewStatsViews from "./Api/ReviewStats.ts";
export * as Views from "./Api/Views.ts";
export {
  AgentReviewGroup,
  AuthGroup,
  BillingGroup,
  BuildsGroup,
  ChangelogGroup,
  McpGroup,
  NeedGroup,
  OAuthGroup,
  PullsGroup,
  QueueGroup,
  ReposGroup,
  ReviewSettingsGroup,
  ReviewStatsGroup,
  SettingsGroup,
  SystemGroup,
  V1Group,
  WebhooksGroup,
};

/**
 * Every route, in the order of `ROUTES`: each group is one module's routes, split where `ROUTES`
 * puts another module's between them.
 */
export class RoutesApi extends HttpApi.make("MergeLoopApi")
  .add(SystemGroup)
  .add(ChangelogGroup)
  .add(AuthGroup)
  .add(WebhooksGroup)
  .add(McpGroup)
  .add(OAuthGroup)
  .add(V1Group)
  .add(QueueGroup)
  .add(ReviewStatsGroup)
  .add(ReposGroup)
  .add(NeedGroup)
  .add(PullsGroup)
  .add(AgentReviewGroup)
  .add(SettingsGroup)
  .add(ReviewSettingsGroup)
  .add(BuildsGroup)
  .add(BillingGroup)
  .middleware(ApiErrors)
  .middleware(BodyLimit) {}

/**
 * The typed client of `RoutesApi` at `baseUrl`, the dashboard's: each route a method, its
 * refusals read back as their classes. Needs an `HttpClient` in context.
 */
export const client = (baseUrl: string) => HttpApiClient.make(RoutesApi, { baseUrl });
