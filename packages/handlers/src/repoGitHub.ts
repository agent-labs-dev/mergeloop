// GitHub as the repo routes reach it: as the App's installation (`installation` and `github_app`
// of `crates/web/src/api.rs`), and as the caller, with the caller's own token (`as_user`). And
// how a failure of either answers, as the Rust's `ApiError` does.
//
// Which token each call carries is the Rust's: a read of the repo, and a branch, a commit or a PR
// MergeLoop makes, as the installation; a PR's labels as the caller, so GitHub checks they may.
// One check is added: before the first write the installation makes for a caller, GitHub is
// asked, with the caller's token and never from a cache, whether the caller may push to the repo
// (`mayPushNow`). The Rust makes none, so anyone who reads a repo could have MergeLoop push a
// branch and open a PR in it; `require_push_now` of `builds.rs` asks the same before the build
// lane opens a PR.
import {
  type ApiError,
  Conflict,
  Forbidden,
  Internal,
  Unauthorized,
  Unavailable,
} from "@mergeloop/api/errors";
import { AuthConfig, type Caller, CurrentCaller, Limiter, spendApp } from "@mergeloop/auth";
import type { RepoName } from "@mergeloop/core";
import {
  App,
  Client,
  describeRateLimited,
  GitHub,
  type GitHubError,
  INSTALLATIONS_DEFAULTS,
  Installations,
  InstallationTokens,
  type LedgerFailed,
  type NotMergeLoops,
  type PushRefused,
  RepoFiles,
  remaining,
  Tokens,
  User,
} from "@mergeloop/github";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { authError } from "./common.ts";
import { upstreamFailed } from "./upstream.ts";

/**
 * What a call to GitHub failed with, as the Rust's `From<anyhow::Error> for ApiError` answers it:
 * a used up rate limit is 503 with `Retry-After`, saying when it resets; a branch or PR that is
 * not MergeLoop's 409, saying so, and a push GitHub refuses 409, its word logged; anything else
 * 500, `internal error`, its reason only logged.
 */
export const githubError = (
  e: GitHubError | NotMergeLoops | PushRefused | LedgerFailed,
): Effect.Effect<ApiError> => {
  switch (e._tag) {
    case "GitHubRateLimited":
      return Effect.map(Clock.currentTimeMillis, (now) => {
        const at = DateTime.makeUnsafe(now);
        return new Unavailable({
          message: `${describeRateLimited(e, at)}.`,
          retryAfterSecs: Math.floor(remaining(e, at) / 1000),
        });
      });
    case "NotMergeLoops":
      return Effect.succeed(new Conflict({ message: e.why }));
    case "PushRefused":
      // A ruleset or a branch's protection. GitHub's own word, which the Rust shows, is logged.
      return Effect.as(
        Effect.logWarning("GitHub refused a push").pipe(Effect.annotateLogs({ why: e.why })),
        new Conflict({
          message:
            "GitHub refused MergeLoop's push: a ruleset or the branch's protection stops it.",
        }),
      );
    case "LedgerFailed":
      return Effect.succeed(
        new Internal({ message: `MergeLoop's record of its pushes: ${e.reason}` }),
      );
    case "GitHubNotFound":
      return Effect.succeed(new Internal({ message: `GitHub: not found: ${e.what}` }));
    case "GitHubFailed":
      return Effect.succeed(new Internal({ message: `GitHub: ${e.reason}` }));
  }
};

/** `self`, its GitHub failure answered as `githubError` says. */
export const onGitHub = <A, R>(
  self: Effect.Effect<A, GitHubError | NotMergeLoops | PushRefused | LedgerFailed | ApiError, R>,
): Effect.Effect<A, ApiError, R> =>
  Effect.catch(self, (e) =>
    "_tag" in e &&
    (e._tag === "GitHubRateLimited" ||
      e._tag === "GitHubNotFound" ||
      e._tag === "GitHubFailed" ||
      e._tag === "NotMergeLoops" ||
      e._tag === "PushRefused" ||
      e._tag === "LedgerFailed")
      ? Effect.flatMap(
          githubError(e as GitHubError | NotMergeLoops | PushRefused | LedgerFailed),
          Effect.fail,
        )
      : Effect.fail(e as ApiError),
  );

/**
 * `github_failed`, where an update runs across repos and each can fail its own way: what would be
 * 500 is 502, saying which step failed for which repo, in MergeLoop's words (`upstreamFailed`).
 * The Rust's `{e:#}` shows GitHub's answer too; here it goes to the log only.
 */
export const githubFailed =
  (step: string, repo: RepoName) =>
  (e: ApiError): Effect.Effect<never, ApiError> =>
    e._tag === "Internal"
      ? upstreamFailed({ upstream: "GitHub", step, where: repo.toString(), detail: e.message })
      : Effect.fail(e);

const decodeCredentials = Schema.decodeUnknownEffect(Schema.fromJsonString(User.AppCredentials));

/** The installation's clients, and what they act for. */
export interface Installation {
  readonly id: number;
  readonly files: RepoFiles["Service"];
  readonly github: GitHub["Service"];
  /** The App's reads of its installations: its own token, minted on its first call. */
  readonly installations: Installations["Service"];
  /** The App's JWT, fresh each time: for a read only the App makes, sent as the caller asks. */
  readonly jwt: Effect.Effect<Redacted.Redacted<string>>;
  readonly http: HttpClient.HttpClient;
}

/**
 * The name the App's tokens are kept under: SHA-256 of its id and its private key, in hex. Two
 * Apps, or one App's two keys, are two names; the key is never one.
 */
export const appKeyOf = (appId: number, pem: Redacted.Redacted<string>): Effect.Effect<string> =>
  Effect.promise(async () => {
    const bytes = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(`${appId}\n${Redacted.value(pem)}`),
      ),
    );
    return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  });

/** What `GitHubAccess` needs, gathered once. */
export interface GitHubAccessShape {
  /**
   * `f` with installation `id`'s clients: 409 `No GitHub App yet.` before the App exists, the
   * hosted one or the vault's. Then one of the caller's `app` allowance (`spendApp`), before the
   * App is asked anything: past it 429, the limiter down 503. The installation's token is kept
   * across requests (`InstallationTokens`): minted on its first call, then again near its expiry.
   */
  readonly withInstallation: <A, R>(
    id: number,
    f: (i: Installation) => Effect.Effect<A, ApiError, R>,
  ) => Effect.Effect<A, ApiError, R | CurrentCaller>;
  /** The client a call as the caller goes through. */
  readonly http: HttpClient.HttpClient;
}

/** The caller's spend of `app`, and the run it guards: the spend first, in `GitHubAccess.layer`. */
export type SpendThenRun = <A, R>(
  spend: Effect.Effect<void, ApiError, CurrentCaller>,
  run: Effect.Effect<A, ApiError, R>,
) => Effect.Effect<A, ApiError, R | CurrentCaller>;

export class GitHubAccess extends Context.Service<GitHubAccess, GitHubAccessShape>()(
  "@mergeloop/handlers/GitHubAccess",
) {
  static readonly layer: Layer.Layer<
    GitHubAccess,
    never,
    AuthConfig | Vault | HttpClient.HttpClient | Limiter | InstallationTokens
  > = Layer.suspend(() => GitHubAccess.layerSpending((spend, run) => Effect.andThen(spend, run)));

  /** As `layer`, the spend placed by `order`: the fixtures' wrong one. */
  static layerSpending(
    order: SpendThenRun,
  ): Layer.Layer<
    GitHubAccess,
    never,
    AuthConfig | Vault | HttpClient.HttpClient | Limiter | InstallationTokens
  > {
    return Layer.effect(
      GitHubAccess,
      Effect.gen(function* () {
        const config = yield* AuthConfig;
        const vault = yield* Vault;
        const http = yield* HttpClient.HttpClient;
        const limiter = yield* Limiter;
        const kept = yield* InstallationTokens;
        const budget = { limiter, publicUrl: config.publicUrl, keyedDigest: vault.keyedDigest };
        const spend = Effect.flatMap(CurrentCaller, (caller) =>
          Effect.catch(spendApp(budget, caller, "app"), authError),
        );
        /** `app_credentials`: the hosted App, or the one the vault keeps. */
        const credentials = Option.match(config.hostedApp, {
          onSome: (app) => Effect.succeed(Option.some(app)),
          onNone: () =>
            vault.get(Scope.instance, GITHUB_APP).pipe(
              Effect.mapError((e) => new Internal({ message: `the vault: ${e._tag}` })),
              Effect.flatMap((read) =>
                Option.match(read, {
                  onNone: () => Effect.succeed(Option.none<User.AppCredentials>()),
                  onSome: (r) =>
                    decodeCredentials(Redacted.value(r.value)).pipe(
                      Effect.map(Option.some),
                      // The parse error would quote the JSON, which holds the App's secrets.
                      Effect.mapError(
                        () => new Internal({ message: "the stored GitHub App does not parse" }),
                      ),
                    ),
                }),
              ),
            ),
        });
        const withInstallation = <A, R>(
          id: number,
          f: (i: Installation) => Effect.Effect<A, ApiError, R>,
        ): Effect.Effect<A, ApiError, R | CurrentCaller> =>
          Effect.gen(function* () {
            const creds = yield* credentials;
            if (Option.isNone(creds)) return yield* new Conflict({ message: "No GitHub App yet." });
            const { id: appId, pem } = creds.value;
            const run = Effect.gen(function* () {
              // The App's id and key name it, as a digest: a key replaced is a new App, its tokens
              // apart, and the key itself is never a name.
              const appKey = yield* appKeyOf(appId, pem);
              const app = yield* kept.app(
                appKey,
                Effect.provide(
                  App,
                  App.layer({ appId, privateKey: pem }).pipe(
                    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
                  ),
                  { local: true },
                ),
              );
              const tokens = yield* kept.of(app, appKey, id);
              const clients = Layer.mergeAll(
                Layer.mergeAll(Client.layer, RepoFiles.layer).pipe(
                  Layer.provide(Layer.succeed(Tokens, Tokens.of(tokens))),
                ),
                // The App's reads of its installations take the kept tokens too.
                Installations.layerWith({
                  ...INSTALLATIONS_DEFAULTS,
                  tokens: (other) => Effect.map(kept.of(app, appKey, other), Tokens.of),
                }),
              ).pipe(
                Layer.provideMerge(Layer.succeed(App, app)),
                Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
              );
              return yield* Effect.provide(
                Effect.gen(function* () {
                  const files = yield* RepoFiles;
                  const github = yield* GitHub;
                  const installations = yield* Installations;
                  return yield* f({ id, files, github, installations, jwt: app.jwt, http });
                }),
                clients,
                // Built for installation `id` alone: `local`, so clients an enclosing scope built
                // for another installation (a `withInstallation` inside another's `f`) are never
                // taken for these, and none of these outlive this call.
                { local: true },
              );
            }).pipe(
              Effect.catchTag("GitHubFailed", (e) =>
                Effect.fail(new Internal({ message: `the GitHub App: ${e.reason}` })),
              ),
            );
            return yield* order(spend, run);
          });
        return GitHubAccess.of({ withInstallation, http });
      }),
    );
  }
}

/** A call as the caller: a refusal is theirs to read, as `as_user` of the Rust says it. */
export const asUser =
  (repo: RepoName) =>
  <A, R>(self: Effect.Effect<A, User.UserError, R>): Effect.Effect<A, ApiError, R> =>
    Effect.catch(self, (e) => {
      switch (e._tag) {
        case "GitHubForbidden":
          return Effect.fail(
            new Forbidden({ message: `You need triage access to ${repo.toString()} for that.` }),
          );
        case "GitHubRevoked":
          return Effect.fail(new Unauthorized({ message: "Sign in again first." }));
        default:
          return Effect.flatMap(githubError(e), Effect.fail);
      }
    });

/**
 * Whether GitHub says the caller may push to `repo`, asked now with their own token, never from a
 * cache: what a write the installation makes for them needs. 403 if not.
 *
 * Requests: 1.
 */
export const mayPushNow = (
  http: HttpClient.HttpClient,
  caller: Caller,
  repo: RepoName,
): Effect.Effect<void, ApiError> =>
  Effect.gen(function* () {
    const token = yield* Effect.catch(caller.githubToken, authError);
    const may = yield* User.canWrite(http, token, repo).pipe(
      Effect.catch((e) =>
        e._tag === "GitHubRevoked"
          ? Effect.fail(new Unauthorized({ message: "Sign in again first." }))
          : e._tag === "GitHubForbidden"
            ? Effect.succeed(false)
            : Effect.flatMap(githubError(e), Effect.fail),
      ),
    );
    if (!may) {
      return yield* new Forbidden({
        message: `GitHub says you may not push to ${repo.toString()}, so MergeLoop opens no PR in it for you.`,
      });
    }
  });

/**
 * The queue of a repo, told that PRs' labels changed from the dashboard: `relabeled` of the Rust,
 * which marks each PR changed and wakes the repo's queue, so it reads them before their webhooks
 * come. Best effort, as there: it never fails the request.
 */
export class QueueWake extends Context.Service<
  QueueWake,
  {
    readonly relabeled: (
      installationId: number,
      repo: RepoName,
      prs: ReadonlyArray<number>,
    ) => Effect.Effect<void>;
  }
>()("@mergeloop/handlers/QueueWake") {
  /**
   * The queue is not ported: nothing is woken, and the PRs wait for their webhooks, which the
   * Rust's wake only runs ahead of. Logged, so the gap shows.
   */
  static readonly notPorted: Layer.Layer<QueueWake> = Layer.succeed(
    QueueWake,
    QueueWake.of({
      relabeled: (installationId, repo, prs) =>
        Effect.logInfo("relabeled PRs wait for their webhooks: the queue is not ported").pipe(
          Effect.annotateLogs({ installation: installationId, repo: repo.toString(), prs }),
        ),
    }),
  );
}
