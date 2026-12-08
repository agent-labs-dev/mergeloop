export * from "./Api.ts";
export * as V1 from "./v1.ts";
export { PullStateView } from "./v1.ts";

import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { MergeLoopApi } from "./Api.ts";

/** A typed client of the API at `baseUrl`. Needs an `HttpClient` in context. */
export const client = (baseUrl: string) => HttpApiClient.make(MergeLoopApi, { baseUrl });
export { HttpApiClient };
