// The liveness probe, inline in `ROUTES`.
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Schema from "effect/Schema";
import { exempt, group } from "./Agent.ts";

/**
 * Differs on purpose, since the Worker's first slice: the Rust answers `ok` as text; this proves
 * the database answers too.
 */
export class Health extends Schema.Class<Health>("Health")({
  version: Schema.String,
  /** Rows in D1's `workspaces`: proves the database answers. */
  workspaces: Schema.Int,
}) {}

export class SystemGroup extends group(
  "system",
  exempt(
    HttpApiEndpoint.get("health", "/api/health", {
      success: Health,
      error: HttpApiError.ServiceUnavailable,
    }),
    "A liveness probe.",
  ),
) {}
