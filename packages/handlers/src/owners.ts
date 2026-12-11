// Who may change a workspace: the owner rule of every write that applies across it (`WRITES`,
// below). Not in the Rust, where any signed-in member writes.
//
// GitHub decides, at each write, with nothing kept between requests:
//
// 1. `caller.workspace(id)`, as every call across a workspace: no session 401, a GitHub token
//    403, a user of other workspaces 404. Nothing is asked of GitHub before it, so one who cannot
//    see the workspace gets what they got before, byte for byte, and makes GitHub hear nothing.
// 2. The installation, as the App reads it now (`GET /app/installations/{id}`): whether its
//    account is a user or an organization, its id and login, and whether its owners approved the
//    App reading its members.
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
//
// GitHub failing to say (down, slow past 30s, rate-limited in any shape GitHub sends one, an
// answer that does not read, one from elsewhere than its API) is 502 in MergeLoop's words
// (`upstream.ts`), and nothing is written: never read as "approved", "not approved", "owner" or
// "not". So is a 403 to the membership question that is neither a rate limit nor SAML: GitHub
// documents one only for an App the organization blocks, where no one can be shown an owner. The
// safer mistake is 502: told "GitHub failed", an owner looks for why; told "not an owner", they
// are misled, and a member learns nothing either way. A 401 for the caller's token is their
// session over: 401 `Sign in again first.`, as every call as the user.
//
// So a write asks GitHub one question about the installation and, on a personal account or an
// organization that approved, one about the caller: 2 requests at most, each sent once, never
// redirected, before anything else the route does. A refused caller makes this server send no
// more than those 2 a write.
//
// The window: what GitHub says holds from its answer to the route's write, the rest of one request
// (at worst the route's own budget, 25 seconds for a checkout, counted from after the rule). An
// owner demoted, or an approval taken back, within it lands one write. GitHub offers nothing to
// hold across a write, and the next request asks again.
import type { OutOfRange } from "@mergeloop/api";
import { type ApiError, Forbidden, Unauthorized } from "@mergeloop/api/errors";
import { CurrentCaller } from "@mergeloop/auth";
import { User } from "@mergeloop/github";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import { authError, workspace } from "./common.ts";
import { GitHubAccess, type Installation } from "./repoGitHub.ts";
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

/** Every route that changes a workspace as a whole, by `group.endpoint`: each runs `Owners.write`. */
export const WRITES = [
  "settings.setRepoDefaults",
  "settings.setApiKey",
  "settings.deleteApiKey",
  "settings.startChatgptLogin",
  "settings.pollChatgptLogin",
  "settings.deleteChatgptLogin",
  "reviewSettings.setReviewSettings",
  "billing.checkout",
  "billing.portal",
  "billing.freeSeat",
] as const;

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

/**
 * The owner rule's decision in installation `i`, for the caller whose token `token` opens: void
 * where they may write, else its refusal. Exported for the fixtures' wrong versions of it.
 */
export const decide = (i: Installation, token: CallerToken): Effect.Effect<void, ApiError> =>
  Effect.gen(function* () {
    const access = yield* User.installationAccess(i.http, i.jwt, i.id).pipe(
      Effect.catch((e) =>
        unknown(
          e._tag === "GitHubFailed"
            ? e.reason
            : e._tag === "GitHubNotFound"
              ? `not found: ${e.what}`
              : "rate limited",
        ),
      ),
    );
    if (access.accountType === "User") {
      const me = yield* User.userId(i.http, yield* token).pipe(
        asCaller(() => unknown("GET /user: forbidden")),
      );
      if (me !== access.accountId) return yield* new Forbidden({ message: ACCOUNT_ONLY });
      return;
    }
    if (!access.members) return;
    const said = yield* User.orgMembership(i.http, yield* token, {
      login: access.accountLogin,
      id: access.accountId,
    }).pipe(asCaller(() => unknown("the membership question: forbidden")));
    if (said._tag === "SsoRequired") return yield* new Forbidden({ message: SSO_REQUIRED });
    if (!(said._tag === "Member" && said.state === "active" && said.role === "admin")) {
      return yield* new Forbidden({ message: OWNER_ONLY });
    }
  });

export interface OwnersShape {
  /**
   * `caller.workspace(id)`, then the owner rule: the workspace, for a write across it. Every route
   * of `WRITES` calls it first.
   */
  readonly write: (id: number | OutOfRange) => Effect.Effect<number, ApiError, CurrentCaller>;
}

export class Owners extends Context.Service<Owners, OwnersShape>()("@mergeloop/handlers/Owners") {
  /** The rule as GitHub decides it, through `decide`. */
  static readonly layer: Layer.Layer<Owners, never, GitHubAccess> = Layer.effect(
    Owners,
    Effect.map(GitHubAccess, (access) => Owners.with(access, decide)),
  );

  /** The rule with `rule` deciding, in place of `decide`: the fixtures' wrong ones. */
  static with(
    access: Context.Service.Shape<typeof GitHubAccess>,
    rule: (i: Installation, token: CallerToken) => Effect.Effect<void, ApiError>,
  ): OwnersShape {
    return {
      write: (raw) =>
        Effect.gen(function* () {
          const id = yield* workspace(raw);
          const caller = yield* CurrentCaller;
          const token = Effect.catch(caller.githubToken, authError);
          yield* access.withInstallation(id, (i) => rule(i, token));
          return id;
        }),
    };
  }
}
