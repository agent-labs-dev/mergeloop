// Who calls the API: a signed-in user, or anyone with a GitHub token, as a CI job or a coding
// agent. `SignedIn`, `Caller`, `bearer_caller` and `token_works` of `crates/web/src/auth.rs`.
//
// MergeLoop cannot tell which installations a GitHub token reaches: it reaches only the repos
// GitHub lets it read, and a call across a workspace needs a sign-in. A method reads the clock
// once, when it is called.
import type { RepoName } from "@mergeloop/core";
import { App, User } from "@mergeloop/github";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { spendApp } from "./appBudget.ts";
import { hash } from "./crypto.ts";
import { appCredentials, type Deps } from "./deps.ts";
import { type AuthError, type AuthRefused, internal, refused } from "./errors.ts";
import { type Headers, sessionToken } from "./http.ts";
import type { Who } from "./Limiter.ts";
import { repoKey } from "./names.ts";
import { type Readable, readable, readableContains, readableId } from "./Seen.ts";
import {
  currentSession,
  openUserToken,
  type SignedInSession,
  sessionOf,
  signedInOf,
} from "./sessions.ts";

const SIGN_IN_FIRST = "sign in first";
const SIGN_IN_AGAIN = "Sign in again first.";

const signInAgain = () => refused(401, SIGN_IN_AGAIN);
const noRepo = (repo: RepoName) => refused(404, `No repo ${repo}.`);
const tokenRefused = () => refused(401, "GitHub does not take this token.");

/**
 * The key of `repo`, or its refusal as the unknown repository it is: a name GitHub cannot have
 * reaches no cache, no comparison and no call.
 */
const known = (repo: RepoName): Effect.Effect<string, AuthRefused> =>
  Option.match(repoKey(repo), {
    onNone: () => Effect.fail(noRepo(repo)),
    onSome: Effect.succeed,
  });

/** A user call's failure, with a 401 from GitHub as `onRevoked` says. */
const userCall =
  (onRevoked: () => AuthRefused) =>
  <A, R>(self: Effect.Effect<A, User.UserError, R>): Effect.Effect<A, AuthError, R> =>
    Effect.mapError(self, (e) => (e._tag === "GitHubRevoked" ? onRevoked() : internal(e)));

/** A signed-in user, and the installations they could access when the session was last checked. */
export interface SignedIn {
  /** Their GitHub login. */
  readonly login: string;
  /** Their GitHub user id, from sign-in; none for a session made before sessions kept it. */
  readonly userId: number | undefined;
  readonly installations: ReadonlyArray<number>;
  /** The workspace, if the user can access it: 404 `no such workspace` if not. */
  readonly workspace: (installationId: number) => Effect.Effect<number, AuthRefused>;
  /** The user's GitHub token, to act as them, so GitHub checks what they may do. */
  readonly githubToken: Effect.Effect<Redacted.Redacted<string>, AuthError>;
  /** The repos of workspace `id` the user can read, as GitHub said within `SEEN_FOR`. */
  readonly readable: (installationId: number) => Effect.Effect<Readable, AuthError>;
  /** Whether GitHub says the user may push to `repo`, as it said within `SEEN_FOR`. */
  readonly mayPush: (repo: RepoName) => Effect.Effect<boolean, AuthError>;
}

export const makeSignedIn = (d: Deps, s: SignedInSession): SignedIn => {
  const workspace = (id: number) =>
    s.installations.includes(id)
      ? Effect.succeed(id)
      : Effect.fail(refused(404, "no such workspace"));
  const githubToken = Effect.gen(function* () {
    if (Option.isNone(s.github)) return yield* signInAgain();
    const opened = yield* Effect.result(openUserToken(d, s.tokenHash, s.github.value));
    if (Result.isFailure(opened)) {
      return yield* opened.failure === "unopenable" ? signInAgain() : internal(opened.failure);
    }
    const now = yield* Clock.currentTimeMillis;
    // `recheck` refreshes it before it can expire, unless GitHub was down.
    if (User.expired(opened.success, Math.floor(now / 1000))) return yield* signInAgain();
    return opened.success.accessToken;
  });
  return {
    login: s.login,
    userId: s.userId,
    installations: s.installations,
    workspace,
    githubToken,
    readable: (installationId) =>
      Effect.gen(function* () {
        const id = yield* workspace(installationId);
        const token = yield* githubToken;
        const key = `${yield* hash(Redacted.value(token))} ${id}`;
        const seen = yield* d.seen.repos.get(key);
        if (Option.isSome(seen)) return seen.value;
        const names = yield* User.installationRepos(d.http, token, id).pipe(userCall(signInAgain));
        const repos = readable(names);
        yield* d.seen.repos.put(key, repos);
        return repos;
      }),
    mayPush: (repo) =>
      Effect.gen(function* () {
        const name = yield* known(repo);
        const token = yield* githubToken;
        const key = `${yield* hash(Redacted.value(token))} ${name}`;
        if (Option.isSome(yield* d.seen.writers.get(key))) return true;
        const may = yield* User.canWrite(d.http, token, repo).pipe(userCall(signInAgain));
        // Only a yes is kept: one just given push access need not wait.
        if (may) yield* d.seen.writers.put(key, true);
        return may;
      }),
  };
};

/** What a caller may do, whoever it is. */
/** A repo a caller administers, as GitHub says now: which repository, and which installation holds it. */
export interface AdminRepo {
  readonly installationId: number;
  readonly repoId: number;
  readonly name: RepoName;
}

export interface CallerOps {
  /** The signed-in user. Refuses a GitHub token: 403. */
  readonly user: Effect.Effect<SignedIn, AuthRefused>;
  /** The workspace, for a call across it that shows no repo's data: a signed-in user's only. */
  readonly workspace: (installationId: number) => Effect.Effect<number, AuthRefused>;
  /** The workspace and the repos in it the user can read, for a call across its repos. */
  readonly workspaceRepos: (
    installationId: number,
  ) => Effect.Effect<readonly [number, Readable], AuthError>;
  /**
   * The workspace, for a call on one of its repos that the caller can read: a user's, or one a
   * GitHub token can read the repo of.
   */
  readonly repo: (installationId: number, repo: RepoName) => Effect.Effect<number, AuthError>;
  /** As `repo`, for a call that changes how the repo is run: a token's user must administer it. */
  readonly repoAdmin: (installationId: number, repo: RepoName) => Effect.Effect<number, AuthError>;
  /**
   * As `repo`, then GitHub asked now, with the caller's own token and never from a cache,
   * whether they administer the repo: a signed-in user as much as a token. Then the App's
   * installation on the repository GitHub named, asked now: another than `installationId` is
   * 404. Its answer is that one repository, by GitHub's id, for the write to go to. For a write that
   * depends on it. Differs on purpose from the Rust's `repo_admin`, which asks nothing of a user
   * and keeps a token's yes for 5 minutes.
   */
  readonly repoAdminNow: (
    installationId: number,
    repo: RepoName,
  ) => Effect.Effect<AdminRepo, AuthError>;
  /** The workspace of a repo the caller can read: 404 when MergeLoop is not installed there. */
  readonly workspaceOf: (repo: RepoName) => Effect.Effect<number, AuthError>;
  /**
   * The App's installation on a repo the caller can read: `None` without one. It reads it
   * first: that MergeLoop is on a repo is the business of those who can read it.
   */
  readonly installationOn: (repo: RepoName) => Effect.Effect<Option.Option<number>, AuthError>;
  /**
   * `installationOn`, with which repo it is: the repo GitHub names to the caller at `repo` now, by
   * its id and its name today, as GitHub answered the caller's own read of it. A status read is of
   * that repo, whatever name a store keeps.
   */
  readonly repoOn: (repo: RepoName) => Effect.Effect<RepoOn, AuthError>;
  /**
   * The repo GitHub names to the caller at `repo`, by its id: after `repo` in the same call, the
   * very one its rule judged (a user's from GitHub's listing to them, a token's from GitHub's read
   * of it), so a route reads the repo it was let at; else GitHub's answer to the caller's own read,
   * `repoOn` without the installation, and nothing asked of the App.
   */
  readonly repoSeen: (
    repo: RepoName,
  ) => Effect.Effect<{ readonly repoId: number; readonly name: RepoName }, AuthError>;
  /**
   * After `repo`, the id of the repo GitHub names to the caller at `repo`: a signed-in user's from
   * the installation's repos GitHub listed to them, which `repo` read, so no call more; a token's,
   * or a repo listed without one, as `repoSeen`.
   */
  readonly repoIdIn: (installationId: number, repo: RepoName) => Effect.Effect<number, AuthError>;
  /** The GitHub token to act with, so GitHub checks what the caller may do. */
  readonly githubToken: Effect.Effect<Redacted.Redacted<string>, AuthError>;
  /** The caller's GitHub login. A token of no user, as an installation token, is refused. */
  readonly login: Effect.Effect<string, AuthError>;
}

/** A repo as GitHub names it to the caller, and the App's installation on it, if any. */
export interface RepoOn {
  readonly repoId: number;
  readonly name: RepoName;
  readonly installation: Option.Option<number>;
}

export type Caller =
  | ({ readonly _tag: "User"; readonly signedIn: SignedIn } & CallerOps)
  | ({ readonly _tag: "Token"; readonly token: Redacted.Redacted<string> } & CallerOps);

/** The App's installation on `repo`, as GitHub says now: no cache. */
const installationNow = (d: Deps, creds: User.AppCredentials, repo: RepoName) =>
  User.installationFor(repo).pipe(
    Effect.provide(
      App.layer({ appId: creds.id, privateKey: creds.pem }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, d.http)),
      ),
      // The App these credentials name, never one an enclosing scope built.
      { local: true },
    ),
    Effect.mapError(internal),
  );

/**
 * What every caller shares of the App on repo `repoId`, kept by the repo's id: its installation
 * (`SEEN_FOR`), or that it has none (`NOT_INSTALLED_FOR`). `None` when nothing is kept.
 */
const keptInstallation = (d: Deps, repoId: number) =>
  Effect.gen(function* () {
    const key = String(repoId);
    const kept = yield* d.seen.installations.get(key);
    if (Option.isSome(kept)) return Option.some(kept);
    if (Option.isSome(yield* d.seen.uninstalled.get(key)))
      return Option.some(Option.none<number>());
    return Option.none<Option.Option<number>>();
  });

/**
 * The App's installation on the repo GitHub just named to the caller (`seen`, from GitHub's answer
 * in this same call, never from memory): asked of the App under that name, and kept for every
 * caller by the repo's id. Asking the App takes one of `who`'s `lookups` first (`appBudget.ts`),
 * so a caller polling one repo asks the App, and spends a lookup, at most once a minute.
 */
const installationNowOf = (
  d: Deps,
  who: Who,
  creds: User.AppCredentials,
  seen: { readonly repoId: number; readonly name: RepoName },
) =>
  Effect.gen(function* () {
    const key = String(seen.repoId);
    yield* spendApp(d.budget, who, "lookups");
    const id = yield* installationNow(d, creds, seen.name);
    // Differs on purpose: the Rust keeps "not installed" as long as an installation, 5 minutes,
    // so a repo whose App was just installed is refused that long. Here, a minute.
    if (Option.isSome(id)) yield* d.seen.installations.put(key, id.value);
    else yield* d.seen.uninstalled.put(key, true);
    return id;
  });

const makeCaller = (
  d: Deps,
  who:
    | { readonly _tag: "User"; readonly signedIn: SignedIn }
    | { readonly _tag: "Token"; readonly token: Redacted.Redacted<string> },
): Caller => {
  const user: Effect.Effect<SignedIn, AuthRefused> =
    who._tag === "User"
      ? Effect.succeed(who.signedIn)
      : Effect.fail(
          refused(
            403,
            "This call spans a workspace, so it needs a MergeLoop sign-in, on the dashboard or through MCP: a GitHub token covers calls on one repo.",
          ),
        );
  const githubToken = who._tag === "User" ? who.signedIn.githubToken : Effect.succeed(who.token);

  /**
   * The repo GitHub names to the caller at `repo`, by its id and its name today: GitHub's answer
   * to the caller's own read, kept per token and name asked (`seen.reads`). It asks nothing of
   * the App. A signed-in user whose token GitHub refuses signs in again; a bare token is refused.
   */
  const readKey = (repo: RepoName) =>
    Effect.gen(function* () {
      const name = yield* known(repo);
      const token = yield* githubToken;
      return { token, key: `${yield* hash(Redacted.value(token))} ${name}` };
    });

  /**
   * GitHub's answer to the caller's read of `repo` now, remembered under `key`. GitHub forbidding
   * the read (an organization that wants SSO) is `forbidden`'s: no repo where the Rust reads none
   * and says so (a user's rule), an internal error where the Rust's `can_read` fails.
   */
  const readNow = (
    repo: RepoName,
    token: Redacted.Redacted<string>,
    key: string,
    forbidden: "noRepo" | "internal" = "internal",
  ) =>
    Effect.gen(function* () {
      const asSeen = yield* User.seenAs(d.http, token, repo).pipe(
        Effect.catchTag("GitHubForbidden", (e) =>
          forbidden === "noRepo" ? Effect.succeed(Option.none()) : Effect.fail(e),
        ),
        userCall(who._tag === "User" ? signInAgain : tokenRefused),
      );
      if (Option.isNone(asSeen)) return yield* noRepo(repo);
      const it = { repoId: asSeen.value.repoId, name: asSeen.value.name };
      yield* d.seen.reads.put(key, it);
      return it;
    });

  /** GitHub's answer to the caller's read of `repo`, and whether it came in this call (`fresh`). */
  const seenWith = (repo: RepoName, forbidden: "noRepo" | "internal" = "internal") =>
    Effect.gen(function* () {
      const { token, key } = yield* readKey(repo);
      const kept = yield* d.seen.reads.get(key);
      if (Option.isSome(kept)) return { seen: kept.value, fresh: false };
      return { seen: yield* readNow(repo, token, key, forbidden), fresh: true };
    });

  /**
   * The App is asked under a name only when GitHub gave this caller that name for that id in the
   * same call: a remembered read whose id has no shared answer is read again first, and the
   * answer GitHub gives now (its id too, should it have moved) is what the App is asked of and
   * what is kept. So a name since given to another repo never fills the first repo's shared
   * answer. A remembered read with a shared answer asks GitHub nothing. What remains: a rename
   * between the read and the App's answer, the two calls in a row.
   */
  const seenAs = (repo: RepoName, forbidden: "noRepo" | "internal" = "internal") =>
    Effect.map(seenWith(repo, forbidden), (w) => w.seen);

  /** The repo each `repo` call of this caller judged, by the name asked: what `repoSeen` reads. */
  const judged = new Map<string, { readonly repoId: number; readonly name: RepoName }>();

  const repoOn = (repo: RepoName) =>
    Effect.gen(function* () {
      yield* known(repo);
      // Without the App, before GitHub hears of the token.
      const creds = yield* appCredentials(d);
      if (Option.isNone(creds)) return yield* refused(409, "No GitHub App yet.");
      const first = yield* seenWith(repo);
      const shared = yield* keptInstallation(d, first.seen.repoId);
      if (Option.isSome(shared))
        return { ...first.seen, installation: shared.value } satisfies RepoOn;
      const seen = first.fresh
        ? first.seen
        : yield* Effect.flatMap(readKey(repo), ({ token, key }) => readNow(repo, token, key));
      const now =
        seen.repoId === first.seen.repoId ? Option.none() : yield* keptInstallation(d, seen.repoId);
      const installation = Option.isSome(now)
        ? now.value
        : yield* installationNowOf(d, who, creds.value, seen);
      return { repoId: seen.repoId, name: seen.name, installation } satisfies RepoOn;
    });

  const installationOn = (repo: RepoName) => Effect.map(repoOn(repo), (on) => on.installation);

  const workspaceOf = (repo: RepoName) =>
    Effect.flatMap(installationOn(repo), (id) =>
      Option.isSome(id)
        ? Effect.succeed(id.value)
        : Effect.fail(refused(404, `MergeLoop is not installed on ${repo}.`)),
    );

  /**
   * The workspace rule, judged for the repo by id, and that id kept for the call (`judged`), which
   * `repoIdIn` gives every route behind the rule to read our rows by: a user's, when the
   * installation's repos GitHub lists to them hold the name asked (its listed id), or else the id
   * GitHub names there to them (a renamed repo asked by its old name); a token's, when the App's
   * installation on the repo GitHub names to it is this one. A user's read GitHub forbids (an SSO
   * organization) is no repo, 404, as the Rust's, which reads no repo for a user.
   */
  const repoCall = (installationId: number, repo: RepoName): Effect.Effect<number, AuthError> =>
    Effect.gen(function* () {
      const name = yield* known(repo);
      if (who._tag === "User") {
        const r = yield* who.signedIn.readable(installationId);
        if (readableContains(r, name)) {
          const listed = readableId(r, name);
          if (Option.isSome(listed)) judged.set(name, { repoId: listed.value, name: repo });
          return installationId;
        }
        const seen = yield* seenAs(repo, "noRepo");
        if (![...r.ids.values()].includes(seen.repoId)) return yield* noRepo(repo);
        judged.set(name, { repoId: seen.repoId, name: seen.name });
        return installationId;
      }
      const on = yield* repoOn(repo);
      if (Option.isNone(on.installation)) {
        return yield* refused(404, `MergeLoop is not installed on ${repo}.`);
      }
      if (on.installation.value !== installationId) return yield* noRepo(repo);
      judged.set(name, { repoId: on.repoId, name: on.name });
      return installationId;
    });

  const ops: CallerOps = {
    user,
    workspace: (id) => Effect.flatMap(user, (u) => u.workspace(id)),
    workspaceRepos: (installationId) =>
      Effect.gen(function* () {
        const u = yield* user;
        const id = yield* u.workspace(installationId);
        return [id, yield* u.readable(id)] as const;
      }),
    repo: repoCall,
    repoAdmin: (installationId, repo) =>
      Effect.gen(function* () {
        const id = yield* repoCall(installationId, repo);
        if (who._tag === "User") return id;
        const key = `${yield* hash(Redacted.value(who.token))} ${yield* known(repo)}`;
        // A hit writes nothing: what GitHub said holds 5 minutes from when it said it.
        if (Option.isSome(yield* d.seen.admins.get(key))) return id;
        const admin = yield* User.canAdmin(d.http, who.token, repo).pipe(userCall(tokenRefused));
        if (!admin) return yield* refused(403, `You need admin access to ${repo} for this.`);
        // Only a yes is kept: one just made admin need not wait.
        yield* d.seen.admins.put(key, true);
        return id;
      }),
    repoAdminNow: (installationId, repo) =>
      Effect.gen(function* () {
        const id = yield* repoCall(installationId, repo);
        const creds = yield* appCredentials(d);
        if (Option.isNone(creds)) return yield* refused(409, "No GitHub App yet.");
        const token = yield* githubToken;
        const seen = yield* User.seenAs(d.http, token, repo).pipe(
          // GitHub forbidding the question, as SSO or a token's scope does, is no admin: 403.
          Effect.catchTag("GitHubForbidden", () => Effect.succeed(Option.none())),
          userCall(who._tag === "User" ? signInAgain : tokenRefused),
        );
        if (Option.isNone(seen) || !seen.value.admin) {
          return yield* refused(403, `You need admin access to ${repo} for this.`);
        }
        // The repository GitHub just named, in the installation GitHub says holds it now: one
        // whose name moved to another installation is not this workspace's. The App asked, so
        // one of the caller's `app` allowance first.
        yield* spendApp(d.budget, who, "app");
        const holder = yield* installationNow(d, creds.value, seen.value.name);
        if (!Option.contains(holder, id)) return yield* noRepo(repo);
        return { installationId: id, repoId: seen.value.repoId, name: seen.value.name };
      }),
    workspaceOf,
    installationOn,
    repoOn,
    repoSeen: (repo) =>
      Effect.flatMap(known(repo), (name) => {
        const it = judged.get(name);
        return it === undefined ? seenAs(repo) : Effect.succeed(it);
      }),
    repoIdIn: (installationId, repo) =>
      Effect.gen(function* () {
        const it = judged.get(yield* known(repo));
        if (it !== undefined) return it.repoId;
        if (who._tag === "User") {
          const listed = readableId(yield* who.signedIn.readable(installationId), repo.toString());
          if (Option.isSome(listed)) return listed.value;
        }
        return (yield* seenAs(repo)).repoId;
      }),
    githubToken,
    login:
      who._tag === "User"
        ? Effect.succeed(who.signedIn.login)
        : User.user(d.http, who.token).pipe(
            Effect.map((u) => u.login),
            Effect.mapError((e) =>
              e._tag === "GitHubRevoked"
                ? tokenRefused()
                : e._tag === "GitHubForbidden"
                  ? refused(
                      403,
                      "This token names no GitHub user, as an App's installation token does: call with your own token (`gh auth token`) or sign in with `mergeloop login`.",
                    )
                  : internal(e),
            ),
          ),
  };
  return who._tag === "User"
    ? { _tag: "User", signedIn: who.signedIn, ...ops }
    : { _tag: "Token", token: who.token, ...ops };
};

/**
 * GitHub's token formats: a personal access token, an OAuth or App user token, or an App
 * installation token, as a workflow's `GITHUB_TOKEN` is. Or 40 hex digits, from before GitHub
 * prefixed them.
 */
export const isGitHubToken = (token: string): boolean =>
  ["ghp_", "gho_", "ghu_", "ghs_", "github_pat_"].some((p) => token.startsWith(p)) ||
  /^[0-9A-Fa-f]{40}$/.test(token);

/** Whether GitHub takes the token, as it said within `SEEN_FOR`. Only a yes is kept. */
export const tokenWorks = (
  d: Deps,
  token: Redacted.Redacted<string>,
): Effect.Effect<boolean, AuthError> =>
  Effect.gen(function* () {
    const key = yield* hash(Redacted.value(token));
    if (Option.isSome(yield* d.seen.tokens.get(key))) return true;
    const works = yield* User.tokenWorks(d.http, token).pipe(Effect.mapError(internal));
    if (works) yield* d.seen.tokens.put(key, true);
    return works;
  });

/** The signed-in user of the request's session: 401 `sign in first` without one. */
export const signedIn = (
  d: Deps,
  headers: Headers,
  now: number,
): Effect.Effect<SignedIn, AuthError> =>
  Effect.gen(function* () {
    const session = yield* currentSession(d, headers, now);
    // `currentSession` found one only with a token.
    const token = sessionToken(headers);
    const tokenHash = Option.isSome(token) ? yield* hash(Redacted.value(token.value)) : "";
    const user = Option.flatMap(session, (s) => signedInOf(s, tokenHash));
    if (Option.isNone(user)) return yield* refused(401, SIGN_IN_FIRST);
    return makeSignedIn(d, user.value);
  });

/**
 * The caller of a request: its session's user, or else a GitHub token GitHub takes, by bearer or
 * cookie. A GitHub token GitHub refuses is 401 `GitHub does not take this token.`; without one,
 * the session's refusal stands.
 */
export const resolveCaller = (
  d: Deps,
  headers: Headers,
  now: number,
): Effect.Effect<Caller, AuthError> =>
  Effect.gen(function* () {
    const session = yield* Effect.result(signedIn(d, headers, now));
    if (Result.isSuccess(session))
      return makeCaller(d, { _tag: "User", signedIn: session.success });
    const token = Option.filter(sessionToken(headers), (t) => isGitHubToken(Redacted.value(t)));
    if (Option.isNone(token)) return yield* session.failure;
    if (!(yield* tokenWorks(d, token.value))) return yield* tokenRefused();
    return makeCaller(d, { _tag: "Token", token: token.value });
  });

/**
 * Who an MCP client's bearer token is: a session that holds a GitHub token, or a GitHub token
 * GitHub takes. `None` when it is neither, and the client signs in again.
 */
export const bearerCaller = (
  d: Deps,
  bearer: Redacted.Redacted<string>,
  now: number,
): Effect.Effect<Option.Option<Caller>, AuthError> =>
  Effect.gen(function* () {
    const session = yield* sessionOf(d, bearer, now);
    if (Option.isSome(session)) {
      const s = signedInOf(session.value, yield* hash(Redacted.value(bearer)));
      if (Option.isNone(s)) return Option.none();
      const user = makeSignedIn(d, s.value);
      const token = yield* Effect.result(user.githubToken);
      if (Result.isSuccess(token))
        return Option.some(makeCaller(d, { _tag: "User", signedIn: user }));
      // A session whose GitHub token is gone.
      if (token.failure._tag === "AuthRefused" && token.failure.status === 401)
        return Option.none();
      return yield* token.failure;
    }
    if (isGitHubToken(Redacted.value(bearer)) && (yield* tokenWorks(d, bearer))) {
      return Option.some(makeCaller(d, { _tag: "Token", token: bearer }));
    }
    return Option.none();
  });
