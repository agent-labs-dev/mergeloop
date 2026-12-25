// Who is signed in, the GitHub App's creation, and GitHub's sign-in: `crates/web/src/auth.rs`.
// Only the session is an agent's: the rest are browser flows, which answer with redirects and
// cookies as `@mergeloop/auth`'s `Reply` writes them.
import { SessionView } from "@mergeloop/auth";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";
import { exempt, group, tool } from "../Agent.ts";
import { Body } from "../Errors.ts";
import { U64Param } from "../Wire.ts";

const SIGN_IN =
  "Signing in is GitHub's OAuth, in a browser. An MCP client signs in through `/oauth`.";
const SETUP = "Creating the GitHub App is GitHub's manifest flow, in a browser.";

/** `Redirect::to`: a 303 to its `Location`. */
export const Redirect = HttpApiSchema.Empty(303);

export interface ManifestForm {
  readonly action: string;
  readonly manifest: string;
}
export const ManifestForm: Schema.Codec<ManifestForm> = Schema.Struct({
  action: Schema.String,
  manifest: Schema.String,
});

/** `Unlock`. */
export const Unlock = Schema.Struct({ token: Schema.String });

/** `ManifestRequest`. */
export const ManifestRequest = Schema.Struct({
  owner: Schema.String,
  organization: Schema.Boolean,
});

/** `CodeQuery`: GitHub's answer to a redirect. */
const CodeQuery = {
  code: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
};

const InstallQuery = { installation_id: Schema.optionalKey(U64Param) };

export class AuthGroup extends group(
  "auth",
  tool(HttpApiEndpoint.get("session", "/api/session", { success: SessionView }), {
    name: "get_session",
    effect: "reads",
    description:
      "Who you are signed in to MergeLoop as, and your workspaces: the installations of its GitHub App you can reach. A GitHub token is signed in as no one, and has no workspaces: it reaches single repos.",
  }),
  exempt(
    HttpApiEndpoint.post("unlock", "/api/setup/unlock", {
      payload: Unlock,
      success: HttpApiSchema.NoContent,
    }).middleware(Body),
    SETUP,
  ),
  exempt(
    HttpApiEndpoint.post("startManifest", "/api/setup/manifest", {
      payload: ManifestRequest,
      success: ManifestForm,
    }).middleware(Body),
    SETUP,
  ),
  exempt(
    HttpApiEndpoint.get("manifestCallback", "/setup/callback", {
      query: CodeQuery,
      success: Redirect,
    }),
    SETUP,
  ),
  exempt(
    HttpApiEndpoint.get("installed", "/setup/installed", {
      query: InstallQuery,
      success: Redirect,
    }),
    SETUP,
  ),
  exempt(
    HttpApiEndpoint.get("login", "/auth/login", { query: InstallQuery, success: Redirect }),
    SIGN_IN,
  ),
  exempt(
    HttpApiEndpoint.get("loginCallback", "/auth/callback", { query: CodeQuery, success: Redirect }),
    SIGN_IN,
  ),
  exempt(
    HttpApiEndpoint.post("logout", "/auth/logout", { success: HttpApiSchema.NoContent }),
    SIGN_IN,
  ),
) {}
