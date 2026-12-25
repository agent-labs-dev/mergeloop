// What `/api/session` shows the dashboard: `SessionView` and its parts, and `session`, of
// `crates/web/src/auth.rs`. The JSON is serde's: field order kept, `None` as `null`.
import { User } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { AnalyticsView, PricingView } from "./config.ts";
import { appCredentials, type Deps } from "./deps.ts";
import { type AuthError, AuthInternal, internal } from "./errors.ts";
import { type Headers, json, type Reply } from "./http.ts";
import { currentSession } from "./sessions.ts";

export type SessionStatus = "needs_setup" | "signed_out" | "signed_in";

export interface SessionView {
  readonly status: SessionStatus;
  /** The setup token was entered: the GitHub App can be created now. */
  readonly setupUnlocked: boolean;
  readonly user: Option.Option<{ readonly login: string; readonly avatarUrl: string }>;
  readonly app: Option.Option<{
    readonly slug: string;
    readonly htmlUrl: string;
    /** Install the App on another account: a new workspace. */
    readonly installUrl: string;
  }>;
  /** The installations the user can access, as of their sign-in. */
  readonly workspaces: ReadonlyArray<{
    readonly installationId: number;
    readonly account: string;
    readonly accountType: string;
    readonly avatarUrl: string;
  }>;
  readonly analytics: Option.Option<AnalyticsView>;
  readonly pricing: Option.Option<PricingView>;
}

export interface SessionViewEncoded {
  readonly status: SessionStatus;
  readonly setup_unlocked: boolean;
  readonly user: { readonly login: string; readonly avatar_url: string } | null;
  readonly app: {
    readonly slug: string;
    readonly html_url: string;
    readonly install_url: string;
  } | null;
  readonly workspaces: ReadonlyArray<{
    readonly installation_id: number;
    readonly account: string;
    readonly account_type: string;
    readonly avatar_url: string;
  }>;
  readonly analytics: { readonly key: string; readonly host: string } | null;
  readonly pricing: {
    readonly price_usd: number;
    readonly trial_days: number;
    readonly fair_use_prs: number;
    readonly fair_use_jobs: number;
  } | null;
}

/** Rust's `u32`. */
const U32 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_294_967_295 }));

export const SessionView: Schema.Codec<SessionView, SessionViewEncoded> = Schema.Struct({
  status: Schema.Literals(["needs_setup", "signed_out", "signed_in"]),
  setupUnlocked: Schema.Boolean,
  user: Schema.OptionFromNullOr(
    Schema.Struct({ login: Schema.String, avatarUrl: Schema.String }).pipe(
      Schema.encodeKeys({ avatarUrl: "avatar_url" }),
    ),
  ),
  app: Schema.OptionFromNullOr(
    Schema.Struct({ slug: Schema.String, htmlUrl: Schema.String, installUrl: Schema.String }).pipe(
      Schema.encodeKeys({ htmlUrl: "html_url", installUrl: "install_url" }),
    ),
  ),
  workspaces: Schema.Array(
    Schema.Struct({
      installationId: U32,
      account: Schema.String,
      accountType: Schema.String,
      avatarUrl: Schema.String,
    }).pipe(
      Schema.encodeKeys({
        installationId: "installation_id",
        accountType: "account_type",
        avatarUrl: "avatar_url",
      }),
    ),
  ),
  analytics: Schema.OptionFromNullOr(Schema.Struct({ key: Schema.String, host: Schema.String })),
  pricing: Schema.OptionFromNullOr(
    Schema.Struct({
      priceUsd: U32,
      trialDays: U32,
      fairUsePrs: U32,
      fairUseJobs: U32,
    }).pipe(
      Schema.encodeKeys({
        priceUsd: "price_usd",
        trialDays: "trial_days",
        fairUsePrs: "fair_use_prs",
        fairUseJobs: "fair_use_jobs",
      }),
    ),
  ),
}).pipe(Schema.encodeKeys({ setupUnlocked: "setup_unlocked" })) as unknown as Schema.Codec<
  SessionView,
  SessionViewEncoded
>;

const encodeView = Schema.encodeEffect(Schema.fromJsonString(SessionView));

/** The session's view: who is signed in, the App, and the workspaces they reach. */
export const sessionView = (
  d: Deps,
  headers: Headers,
  now: number,
): Effect.Effect<SessionView, AuthError> =>
  Effect.gen(function* () {
    const session = yield* currentSession(d, headers, now);
    const creds = yield* appCredentials(d);
    const kind = Option.map(session, (s) => s.kind);
    const userKind = Option.flatMap(kind, (k) =>
      k._tag === "User" ? Option.some(k) : Option.none(),
    );
    const user = Option.map(userKind, (k) => ({ login: k.login, avatarUrl: k.avatarUrl }));
    const installations = Option.match(userKind, {
      onNone: () => [],
      onSome: (k) => k.installations,
    });
    const setupUnlocked = Option.isSome(kind) && kind.value._tag === "Setup";
    const status: SessionStatus = Option.isNone(creds)
      ? "needs_setup"
      : Option.isSome(user)
        ? "signed_in"
        : "signed_out";
    const workspaces = yield* d.workspaces
      .workspaces(installations)
      .pipe(Effect.mapError(internal));
    return {
      status,
      setupUnlocked: setupUnlocked && Option.isNone(creds),
      user,
      app: Option.map(creds, (c) => ({
        slug: c.slug,
        htmlUrl: c.htmlUrl,
        installUrl: User.installUrl(c),
      })),
      workspaces: workspaces.map((w) => ({
        // `as u32`, as the Rust writes it.
        installationId: w.installationId % 4_294_967_296,
        account: w.account,
        accountType: w.accountType,
        avatarUrl: w.avatarUrl,
      })),
      analytics: d.config.analytics,
      pricing: d.config.pricing,
    };
  });

/** `GET /api/session`: the view as JSON. */
export const session = (d: Deps, headers: Headers, now: number): Effect.Effect<Reply, AuthError> =>
  Effect.flatMap(sessionView(d, headers, now), (view) =>
    encodeView(view).pipe(
      Effect.map((body) => json(200, body)),
      Effect.mapError((e) => new AuthInternal({ reason: e.message })),
    ),
  );
