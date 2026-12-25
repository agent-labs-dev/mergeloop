// Creating the GitHub App from the dashboard (the manifest flow), and the URL a user signs in at:
// `crates/github/src/setup.rs`, its App half.
import * as Effect from "effect/Effect";
import { HttpBody, type HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import { part } from "../http/paths.ts";
import { API, isSuccess, sendText, USER_AGENT } from "../http/transport.ts";
import * as J from "../wire/json.ts";
import { withUserTimeout } from "./timeout.ts";

/** GitHub's site, where a user signs in and an App is created. */
export const WEB = "https://github.com";

/** What GitHub returns when it creates the App, as the vault keeps it under `github-app`. */
export interface AppCredentials {
  readonly id: number;
  readonly slug: string;
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted<string>;
  readonly webhookSecret: Option.Option<Redacted.Redacted<string>>;
  readonly pem: Redacted.Redacted<string>;
  /** The account that owns the App. */
  readonly owner: string;
  readonly htmlUrl: string;
}

/** Its JSON: serde's, field for field and in the Rust's order. */
export interface AppCredentialsEncoded {
  readonly id: number;
  readonly slug: string;
  readonly client_id: string;
  readonly client_secret: string;
  readonly webhook_secret: string | null;
  readonly pem: string;
  readonly owner: string;
  readonly html_url: string;
}

const secret = Schema.RedactedFromValue(Schema.String);

export const AppCredentials: Schema.Codec<AppCredentials, AppCredentialsEncoded> = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  slug: Schema.String,
  clientId: Schema.String,
  clientSecret: secret,
  // serde's `Option` reads a missing key as `None` too.
  webhookSecret: Schema.OptionFromNullOr(secret).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  pem: secret,
  owner: Schema.String,
  htmlUrl: Schema.String,
}).pipe(
  Schema.encodeKeys({
    clientId: "client_id",
    clientSecret: "client_secret",
    webhookSecret: "webhook_secret",
    htmlUrl: "html_url",
  }),
) as unknown as Schema.Codec<AppCredentials, AppCredentialsEncoded>;

/** Where a user installs the App on another account. */
export const installUrl = (app: AppCredentials): string => `${app.htmlUrl}/installations/new`;

/**
 * The webhook events that wake a repo's queue: `WEBHOOK_EVENTS`, in its order, which the
 * manifest keeps, and `label`.
 */
export const WEBHOOK_EVENTS = [
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "issue_comment",
  "push",
  "check_suite",
  "check_run",
  "status",
  "workflow_run",
  "branch_protection_rule",
  "repository_ruleset",
  "repository",
  "issues",
  // Not the Rust's: a label renamed or deleted, which leaves no pin of its names standing.
  "label",
] as const;

/**
 * The App that MergeLoop needs. GitHub delivers webhooks only to a public URL: on http the
 * webhook is off. App names are unique across GitHub, and at most 34 characters.
 */
export const manifest = (publicUrl: string, owner: string): { readonly [k: string]: J.Json } => ({
  name: truncateUtf8(`mergeloop-${owner}`, 34),
  url: publicUrl,
  description: "Merge queue that rebases PRs and resolves conflicts with an agent.",
  redirect_url: `${publicUrl}/setup/callback`,
  callback_urls: [`${publicUrl}/auth/callback`],
  setup_url: `${publicUrl}/setup/installed`,
  hook_attributes: {
    url: `${publicUrl}/webhooks/github`,
    active: publicUrl.startsWith("https://"),
  },
  default_events: [...WEBHOOK_EVENTS],
  public: false,
  default_permissions: {
    contents: "write",
    administration: "read",
    pull_requests: "write",
    issues: "write",
    checks: "read",
    statuses: "read",
    actions: "write",
    metadata: "read",
    workflows: "write",
    // Differs on purpose from the Rust's: whether a member of the account's organization owns
    // it, which a write across a workspace asks (`@mergeloop/handlers`' `owners.ts`). An
    // installation made before it keeps the rule before until its owners approve it.
    members: "read",
  },
});

/** The hosted App: the same App, public, so any account can install it. */
export const hostedManifest = (publicUrl: string): { readonly [k: string]: J.Json } => ({
  ...manifest(publicUrl, ""),
  name: "Merge Loop",
  public: true,
});

/** Rust's `String::truncate` on a char boundary: at most `bytes` bytes of UTF-8. */
const truncateUtf8 = (s: string, bytes: number): string => {
  const enc = new TextEncoder();
  let out = "";
  for (const c of s) {
    if (enc.encode(out + c).length > bytes) break;
    out += c;
  }
  return out;
};

/**
 * serde_json's text of a `json!` value: its objects are `BTreeMap`s, so their keys come out
 * sorted, by bytes, at every depth.
 */
export const sortedJson = (v: J.Json): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(sortedJson).join(",")}]`;
  const o = v as { readonly [k: string]: J.Json };
  const keys = Object.keys(o).sort(compareUtf8);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${sortedJson(o[k] ?? null)}`).join(",")}}`;
};

const compareUtf8 = (a: string, b: string): number => {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  }
  return x.length - y.length;
};

/** `Url::parse_with_params`: `base`, `?`, the pairs form-urlencoded. */
const withParams = (base: string, params: ReadonlyArray<readonly [string, string]>): string =>
  `${base}?${new URLSearchParams(params.map(([k, v]): [string, string] => [k, v])).toString()}`;

/** Where the browser posts the manifest form. `owner` is an account name the caller checked. */
export const manifestFormUrl = (owner: string, organization: boolean, state: string): string =>
  withParams(
    organization ? `${WEB}/organizations/${owner}/settings/apps/new` : `${WEB}/settings/apps/new`,
    [["state", state]],
  );

/** Where a user signs in with the App, OAuth's code flow with an S256 PKCE challenge. */
export const authorizeUrl = (
  app: AppCredentials,
  redirectUri: string,
  state: string,
  challenge: string,
): string =>
  withParams(`${WEB}/login/oauth/authorize`, [
    ["client_id", app.clientId],
    ["redirect_uri", redirectUri],
    ["state", state],
    ["code_challenge", challenge],
    ["code_challenge_method", "S256"],
  ]);

/**
 * Trades the code of the manifest flow for the App's credentials. Sent once: GitHub takes a code
 * once. Its answer holds the App's secrets: no failure quotes it.
 */
export const convertManifest = (
  client: HttpClient.HttpClient,
  code: string,
): Effect.Effect<AppCredentials, GitHubError> =>
  Effect.gen(function* () {
    const what = "POST /app-manifests/{code}/conversions";
    // The code goes in the path: one segment of it, whatever the callback carried.
    const url = `${API}/app-manifests/${yield* part(code, "the manifest's code")}/conversions`;
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({
        accept: "application/vnd.github+json",
        "user-agent": USER_AGENT,
      }),
      HttpClientRequest.setBody(HttpBody.empty),
    );
    const sent = yield* sendText(client, what, Effect.succeed(request), { retries: false }).pipe(
      withUserTimeout(what),
    );
    if (!isSuccess(sent.status)) {
      return yield* new GitHubFailed({
        reason: `GitHub did not convert the manifest code: ${sent.status}`,
      });
    }
    const res = J.obj(parseQuietly(sent.body));
    const s = (k: string) => J.str(res?.[k]);
    const missing = (k: string) => new GitHubFailed({ reason: `manifest conversion: no ${k}` });
    const id = J.u64(res?.id);
    if (id === undefined) return yield* missing("id");
    const field = (k: string) => {
      const v = s(k);
      return v === undefined ? Effect.fail(missing(k)) : Effect.succeed(v);
    };
    const slug = yield* field("slug");
    const clientId = yield* field("client_id");
    const clientSecret = yield* field("client_secret");
    const pem = yield* field("pem");
    const owner = J.str(J.at(res ?? null, "owner", "login"));
    if (owner === undefined) return yield* missing("owner");
    const htmlUrl = yield* field("html_url");
    const webhook = s("webhook_secret");
    return {
      id,
      slug,
      clientId,
      clientSecret: Redacted.make(clientSecret),
      webhookSecret: webhook === undefined ? Option.none() : Option.some(Redacted.make(webhook)),
      pem: Redacted.make(pem),
      owner,
      htmlUrl,
    };
  });

/** JSON, or `null` for a body that is none: a failure that quotes nothing of it. */
export const parseQuietly = (text: string): J.Json => {
  try {
    return J.parseJson(text);
  } catch {
    return null;
  }
};
