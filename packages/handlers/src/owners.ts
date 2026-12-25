// Who may change a workspace: the owner rule of every write that applies across it (`WRITES`,
// below). Not in the Rust, where any signed-in member writes.
//
// GitHub decides, at each write, with nothing kept between requests, every question asked with
// the caller's own token, on their own GitHub rate limit: none with the App's own credential,
// which every workspace on the deployment shares.
//
// 1. `caller.workspace(id)`, as every call across a workspace: no session 401, a GitHub token
//    403, a user of other workspaces 404. Nothing is asked of GitHub before it, so one who cannot
//    see the workspace gets what they got before, byte for byte, and makes GitHub hear nothing.
// 2. The installation, as GitHub lists the App's installations to the caller now
//    (`GET /user/installations`, the user's own token): whether its account is a user or an
//    organization, its id and login, and whether its owners approved the App reading its members.
//    Not listed to them now: 404 `no such workspace`, as the workspace check would say.
// 3. On a personal account, always: the caller's id (`GET /user`, their own token) must be the
//    account's, by id; anyone else, as a collaborator on its repos, is refused 403 `ACCOUNT_ONLY`.
//    It needs no permission of the App's, so it waits on none.
// 4. On an organization that approved: the caller's own membership, with their own token
//    (`GET /user/memberships/orgs/{org}`, the login GitHub gave at 2, only where to ask: the
//    answer reads only if its `organization.id` is the account's id from 2, as a renamed
//    organization's old login may be another's by then). An owner is `active` and `admin`;
//    pending, a member, a billing manager or none (404) is refused, 403 `OWNER_ONLY`. SAML
//    enforced and the token not authorized for it (a 403 with `X-GitHub-SSO`): 403
//    `SSO_REQUIRED`, which tells an owner what to do. On one that has not approved: the rule
//    before this one, anyone signed in who sees the workspace writes (a member, or an outside
//    collaborator on one of the repos MergeLoop is on there), as before. Only an organization's
//    owners grant that permission, and only the App's owner takes it away (GitHub: "Approving
//    updated permissions for a GitHub App"), so no member can make one look unapproved.
// 5. The write's count, where `WRITES` gives the route one (`Limiter.ts`): one of the caller's
//    allowance, before the route calls a service every caller shares; past it, 429 with
//    `Retry-After`; the limiter down, 503, nothing done. After the rule, so a refused caller
//    spends no one's allowance, theirs included, and no caller can spend another's.
//
// GitHub failing to say (down, slow past 30s, rate-limited in any shape GitHub sends one, an
// answer that does not read, one from elsewhere than its API) is 502 in MergeLoop's words
// (`upstream.ts`), and nothing is written: never read as "approved", "not approved", "owner" or
// "not". So is a 403 to the membership question that is neither a rate limit nor SAML: GitHub
// documents one only for an App the organization blocks, where no one can be shown an owner. The
// safer mistake is 502: told "GitHub failed", an owner looks for why; told "not an owner", they
// are misled, and a member learns nothing either way. A 401 for the caller's token is their
// session over: 401 `Sign in again first.`, as every call as the user; so is a session that holds
// no GitHub token, even on an organization that has not approved, as it has none to ask with.
//
// So a write asks GitHub, on the caller's own rate limit: the installations' list (a page; more
// only for a user who reaches over 100 installations of the App, at most `MAX_INSTALLATION_PAGES`)
// and, on a personal account or an organization that approved, one question about the caller.
// Each sent once, never redirected. The App's own credential: never.
//
// The window: what GitHub says holds from its answer to the route's write, the rest of one request
// (at worst the route's own budget, 25 seconds for a checkout, counted from after the rule). An
// owner demoted, or an approval taken back, within it lands one write. GitHub offers nothing to
// hold across a write, and the next request asks again.
import type { OutOfRange } from "@mergeloop/api";
import {
  type ApiError,
  Forbidden,
  NotFound,
  TooManyRequests,
  Unauthorized,
  Unavailable,
} from "@mergeloop/api/errors";
import { AuthConfig, CurrentCaller, TOO_MANY_INSTALLATIONS } from "@mergeloop/auth";
import { User } from "@mergeloop/github";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import { authError, workspace } from "./common.ts";
import { callerKey, Limiter, type LimiterShape, POLICIES, type Policy, scoped } from "./Limiter.ts";
import { GitHubAccess, type GitHubAccessShape } from "./repoGitHub.ts";
import { upstreamFailed } from "./upstream.ts";

/** What a member who is not an owner is told, on an organization that approved. */
export const OWNER_ONLY =
  "Only an owner of the GitHub organization this workspace is on can change this.";
/** What anyone but the account is told, on a personal account. */
export const ACCOUNT_ONLY = "Only the GitHub account this workspace is on can change this.";
/** What one whose sign-in the organization's SAML single sign-on has not authorized is told. */
export const SSO_REQUIRED =
  "This workspace's GitHub organization requires single sign-on: authorize your GitHub sign-in for it on GitHub, then sign in to MergeLoop again.";
/** The step `upstreamFailed` names when GitHub fails to say. */
export const OWNER_STEP = "checked who may change this workspace";

/**
 * Every route that changes a workspace as a whole, by `group.endpoint`, each with what it costs a
 * caller's allowance (`Limiter.ts`). Each runs `Owners.write` with its own name, so a route can
 * only call it from this list, and is counted as this list says.
 *
 * - `writes`: the route calls a service every caller shares after the rule: a model provider to
 *   check a key, OpenAI to start a sign-in, Stripe for a checkout or a portal.
 * - `polls`: a ChatGPT sign-in's poll, OpenAI asked once; the dashboard polls every few seconds
 *   until the code is entered, so its allowance is its own, a poll a second.
 * - `free`: the route changes only the workspace's own rows or secrets, after the rule, and calls
 *   nothing shared: what bounds it is the caller's own GitHub rate limit, which the rule spends.
 *   Removing a key or a sign-in, and freeing a seat, are never refused for a count.
 */
export const WRITES = {
  "settings.setRepoDefaults": "free",
  "settings.setApiKey": "writes",
  "settings.deleteApiKey": "free",
  "settings.startChatgptLogin": "writes",
  "settings.pollChatgptLogin": "polls",
  "settings.deleteChatgptLogin": "free",
  "reviewSettings.setReviewSettings": "free",
  "billing.checkout": "writes",
  "billing.portal": "writes",
  "billing.freeSeat": "free",
} as const satisfies Record<string, Policy | "free">;

/** A route of `WRITES`. */
export type Write = keyof typeof WRITES;

/** GitHub failing to say who may write: 502, its words in the log. */
const unknown = (detail: string) =>
  upstreamFailed({ upstream: "GitHub", step: OWNER_STEP, detail });

/** A read as the caller: a 401 their session's end, a 403 `onForbidden`, the rest GitHub failing. */
const asCaller =
  <B>(onForbidden: () => Effect.Effect<B, ApiError>) =>
  <A>(self: Effect.Effect<A, User.UserError>): Effect.Effect<A | B, ApiError> =>
    Effect.catch(self, (e): Effect.Effect<A | B, ApiError> => {
      switch (e._tag) {
        case "GitHubRevoked":
          return Effect.fail(new Unauthorized({ message: "Sign in again first." }));
        case "GitHubForbidden":
          return onForbidden();
        case "GitHubRateLimited":
          return unknown("rate limited");
        case "GitHubNotFound":
          return unknown(`not found: ${e.what}`);
        case "GitHubFailed":
          return unknown(e.reason);
      }
    });

/** The caller's GitHub token, opened only where the rule needs it. */
export type CallerToken = Effect.Effect<Redacted.Redacted<string>, ApiError>;

/** The workspace a write is for, and the client its questions go through. */
export interface Target {
  readonly id: number;
  readonly http: HttpClient.HttpClient;
}

/**
 * Where the rule reads the installation's account and whether its owners approved `members`: the
 * one place that says which source GitHub is asked through. `theCallersListing` is the rule's;
 * `asTheApp` reads the same installation with the App's credential instead. Switching is
 * `Owners.layer`'s one argument.
 */
export type Approval = (
  t: Target,
  token: Redacted.Redacted<string>,
) => Effect.Effect<
  User.Listed,
  User.UserError | User.TooManyInstallations | ApiError,
  CurrentCaller
>;

/** The App's installations as the caller's own token lists them (`GET /user/installations`). */
export const theCallersListing: Approval = (t, token) =>
  User.installationOfUser(t.http, token, t.id);

/**
 * The installation as the App reads it (`GET /app/installations/{id}`), through `access`: the
 * App's credential, spent as `withInstallation` spends it. Found, or GitHub failing: the App
 * always finds its own installation, so nothing reads as not listed.
 */
export const asTheApp =
  (access: GitHubAccessShape): Approval =>
  (t) =>
    access.withInstallation(t.id, (i) =>
      User.installationAccess(i.http, i.jwt, t.id).pipe(
        Effect.map((found): User.Listed => ({ _tag: "Found", access: found })),
        Effect.catch((e) => unknown(`the App's read of the installation: ${e._tag}`)),
      ),
    );

/**
 * How long the rule's reads may take together: 30 seconds, one request's own limit
 * (`USER_CALL_TIMEOUT_MS`). A write waits on GitHub no longer than one slow answer, however many
 * pages the listing has; past it, GitHub failing to say.
 */
export const RULE_DEADLINE_MS = 30_000;

/**
 * The owner rule's decision for workspace `t`, the installation read through `approval`, for the
 * caller whose token `token` opens: void where they may write, else its refusal. The token is
 * opened first, before any request: a session with none usable is told to sign in again, as
 * every call as the user is. Every other question is asked with that token, on the caller's own
 * GitHub rate limit, all within `RULE_DEADLINE_MS`.
 */
export const decideWith =
  (approval: Approval) =>
  (t: Target, token: CallerToken): Effect.Effect<void, ApiError, CurrentCaller> =>
    Effect.gen(function* () {
      const mine = yield* token;
      yield* Effect.gen(function* () {
        const listed = yield* approval(t, mine).pipe(
          Effect.catchTag("TooManyInstallations", () =>
            Effect.fail(new Forbidden({ message: TOO_MANY_INSTALLATIONS })),
          ),
          Effect.catch((e) =>
            isUserError(e)
              ? asCaller(() => unknown("the installations' list: forbidden"))(Effect.fail(e))
              : Effect.fail(e),
          ),
        );
        // GitHub lists it not to them now: no workspace of theirs, as the workspace check says.
        if (listed._tag === "NotListed") {
          return yield* new NotFound({ message: "no such workspace" });
        }
        // GitHub left out organizations their sign-in is not authorized for: it may be this one.
        if (listed._tag === "SsoPartial") return yield* new Forbidden({ message: SSO_REQUIRED });
        const access = listed.access;
        if (access.accountType === "User") {
          const me = yield* User.userId(t.http, mine).pipe(
            asCaller(() => unknown("GET /user: forbidden")),
          );
          if (me !== access.accountId) return yield* new Forbidden({ message: ACCOUNT_ONLY });
          return;
        }
        if (!access.members) return;
        const said = yield* User.orgMembership(t.http, mine, {
          login: access.accountLogin,
          id: access.accountId,
        }).pipe(asCaller(() => unknown("the membership question: forbidden")));
        if (said._tag === "SsoRequired") return yield* new Forbidden({ message: SSO_REQUIRED });
        if (!(said._tag === "Member" && said.state === "active" && said.role === "admin")) {
          return yield* new Forbidden({ message: OWNER_ONLY });
        }
      }).pipe(
        Effect.timeoutOrElse({
          duration: RULE_DEADLINE_MS,
          orElse: () => unknown(`no answer within ${RULE_DEADLINE_MS / 1000} seconds`),
        }),
      );
    });

/** The rule as it is: the installation from the caller's own listing. */
export const decide = decideWith(theCallersListing);

const USER_ERRORS: ReadonlySet<string> = new Set([
  "GitHubRevoked",
  "GitHubForbidden",
  "GitHubRateLimited",
  "GitHubNotFound",
  "GitHubFailed",
]);
const isUserError = (e: { readonly _tag: string }): e is User.UserError => USER_ERRORS.has(e._tag);

/** What a caller past their minute's writes is told. */
export const WRITES_LIMITED =
  "You have made too many changes to workspaces this minute: try again in a minute.";
/** What a caller past their minute's sign-in polls is told. */
export const POLLS_LIMITED =
  "You have asked about the ChatGPT sign-in too often this minute: try again in a minute.";
/** What a caller is told when the limiter cannot count: nothing was done. */
export const LIMITER_DOWN = "MergeLoop could not count this change: try again in a moment.";

/**
 * A write's count (`Limiter.ts`): one of the caller's allowance under `policy`, 429 past it with
 * `Retry-After`, the shared call not made. The limiter failing is 503, nothing done: it fails
 * closed.
 */
export type Count = (policy: Policy) => Effect.Effect<void, ApiError, CurrentCaller>;

/** The count `Owners.layer` takes, keyed by the caller within the deployment at `publicUrl`. */
export const countWrites =
  (limiter: LimiterShape, publicUrl: string): Count =>
  (policy) =>
    Effect.gen(function* () {
      const caller = yield* CurrentCaller;
      const down = (reason: string) =>
        Effect.andThen(
          Effect.logError("the limiter could not count a write").pipe(
            Effect.annotateLogs({ reason, policy }),
          ),
          Effect.fail(new Unavailable({ message: LIMITER_DOWN, retryAfterSecs: 10 })),
        );
      // A write is a signed-in caller's (`caller.workspace`): a token alone never reaches a count.
      const key = yield* callerKey(caller, () => Effect.fail("a write needs a sign-in")).pipe(
        Effect.catchTag("LimiterDown", (e) => down(e.reason)),
      );
      const allowed = yield* limiter
        .take(policy, scoped(publicUrl, key))
        .pipe(Effect.catchTag("LimiterDown", (e) => down(e.reason)));
      if (!allowed) {
        return yield* new TooManyRequests({
          message: policy === "polls" ? POLLS_LIMITED : WRITES_LIMITED,
          retryAfterSecs: POLICIES[policy].periodSecs,
        });
      }
    });

export interface OwnersShape {
  /**
   * `caller.workspace(id)`, then the owner rule, then the count `WRITES` gives `route`: the
   * workspace, for a write across it. Every route of `WRITES` calls it first, by its name.
   */
  readonly write: (
    id: number | OutOfRange,
    route: Write,
  ) => Effect.Effect<number, ApiError, CurrentCaller>;
}

export class Owners extends Context.Service<Owners, OwnersShape>()("@mergeloop/handlers/Owners") {
  /** The rule as GitHub decides it, through `decide`, each write counted as `WRITES` says. */
  static readonly layer: Layer.Layer<Owners, never, GitHubAccess | Limiter | AuthConfig> =
    Layer.effect(
      Owners,
      Effect.gen(function* () {
        const access = yield* GitHubAccess;
        const limiter = yield* Limiter;
        const { publicUrl } = yield* AuthConfig;
        // The installation's source: the caller's listing. `asTheApp(access)` here reads it with
        // the App's credential instead.
        return Owners.with(
          access.http,
          decideWith(theCallersListing),
          countWrites(limiter, publicUrl),
        );
      }),
    );

  /**
   * The rule with `rule` deciding and `count` counting, in place of `decide` and `countWrites`:
   * the fixtures' wrong ones. The order is this one place's: the workspace, the rule, the count.
   */
  static with(
    http: HttpClient.HttpClient,
    rule: (t: Target, token: CallerToken) => Effect.Effect<void, ApiError, CurrentCaller>,
    count: Count,
  ): OwnersShape {
    return {
      write: (raw, route) =>
        Effect.gen(function* () {
          const id = yield* workspace(raw);
          const caller = yield* CurrentCaller;
          const token = Effect.catch(caller.githubToken, authError);
          yield* rule({ id, http }, token);
          const cost: Policy | "free" = WRITES[route];
          if (cost !== "free") yield* count(cost);
          return id;
        }),
    };
  }
}
