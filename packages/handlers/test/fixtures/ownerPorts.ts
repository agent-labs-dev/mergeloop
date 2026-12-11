// The owner rule done subtly wrong, each a way it could be got wrong: the owner walk must reject
// every one (`ownerFixtures.test.ts`).
import { type ApiError, Forbidden, Unauthorized } from "@mergeloop/api/errors";
import { SettingsHandlers } from "@mergeloop/api/handlers";
import { AuthConfig, CurrentCaller } from "@mergeloop/auth";
import { User } from "@mergeloop/github";
import type { Vault } from "@mergeloop/vault";
import { Settings } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { authError, workspace } from "../../src/common.ts";
import {
  ACCOUNT_ONLY,
  type CallerToken,
  countWrites,
  decide,
  GitHubAccess,
  Limiter,
  OWNER_ONLY,
  Owners,
  SettingsLive,
  SSO_REQUIRED,
  type Target,
} from "../../src/index.ts";
import { upstreamFailed } from "../../src/upstream.ts";

type Rule = (i: Target, token: CallerToken) => Effect.Effect<void, ApiError, CurrentCaller>;

/** The count as `Owners.layer` takes it. */
const realCount = Effect.gen(function* () {
  return countWrites(yield* Limiter, (yield* AuthConfig).publicUrl);
});

/** `Owners` with `rule` deciding, each write counted as the real one counts it. */
const ruled = (
  rule: Rule,
): Layer.Layer<Owners, never, GitHubAccess | Limiter | AuthConfig | Vault> =>
  Layer.effect(
    Owners,
    Effect.gen(function* () {
      const access = yield* GitHubAccess;
      return Owners.with(access.http, rule, yield* realCount);
    }),
  );

/** The installation as the caller's own token lists it: GitHub failing, or not listed, failing. */
const listed = (i: Target, token: CallerToken) =>
  Effect.flatMap(token, (t) => User.installationOfUser(i.http, t, i.id)).pipe(
    Effect.flatMap((o) =>
      o._tag === "Found"
        ? Effect.succeed(o.access)
        : Effect.fail(new User.GitHubForbidden({ status: 404, body: "" })),
    ),
  );

const failed = (detail: string) =>
  upstreamFailed({ upstream: "GitHub", step: "checked who may change this workspace", detail });

/** The rule as `decide` has it, but each failure of GitHub's answered by `onFailure`. */
const onFailures =
  (onFailure: () => Effect.Effect<void, ApiError>, installationToo = true): Rule =>
  (i, token) =>
    Effect.gen(function* () {
      const access = yield* Effect.result(listed(i, token));
      if (access._tag === "Failure") {
        return yield* installationToo ? onFailure() : failed("installation");
      }
      if (access.success.accountType === "User") {
        const me = yield* Effect.result(User.userId(i.http, yield* token));
        if (me._tag === "Failure") return yield* onFailure();
        if (me.success !== access.success.accountId) {
          return yield* new Forbidden({ message: ACCOUNT_ONLY });
        }
        return;
      }
      if (!access.success.members) return;
      const m = yield* Effect.result(
        User.orgMembership(i.http, yield* token, {
          login: access.success.accountLogin,
          id: access.success.accountId,
        }),
      );
      if (m._tag === "Failure") {
        if (m.failure._tag === "GitHubRevoked") {
          return yield* new Unauthorized({ message: "Sign in again first." });
        }
        return yield* onFailure();
      }
      if (m.success._tag === "SsoRequired") return yield* new Forbidden({ message: SSO_REQUIRED });
      if (
        !(m.success._tag === "Member" && m.success.state === "active" && m.success.role === "admin")
      ) {
        return yield* new Forbidden({ message: OWNER_ONLY });
      }
    });

/** The installation, or the rule's 502. */
const installation = (i: Target, token: CallerToken) =>
  listed(i, token).pipe(Effect.catch(() => failed("installation")));

/** Whoever the session lets see the workspace writes: the rule read from the session. */
export const fromTheSession: Layer.Layer<Owners, never, GitHubAccess> = Layer.succeed(
  Owners,
  Owners.of({ write: (raw) => workspace(raw) }),
);

/** On a personal account, the caller's login compared with the account's, not their ids. */
export const loginNotId = ruled((i, token) =>
  Effect.gen(function* () {
    const access = yield* installation(i, token);
    if (access.accountType !== "User") return yield* decide(i, token);
    const me = yield* User.user(i.http, yield* token).pipe(Effect.catch(() => failed("user")));
    if (me.login !== access.accountLogin) return yield* new Forbidden({ message: ACCOUNT_ONLY });
  }),
);

/** An admin's membership taken whether it is active or still an invitation. */
export const pendingAccepted = ruled((i, token) =>
  Effect.gen(function* () {
    const access = yield* installation(i, token);
    if (access.accountType === "User" || !access.members) return yield* decide(i, token);
    const m = yield* User.orgMembership(i.http, yield* token, {
      login: access.accountLogin,
      id: access.accountId,
    }).pipe(Effect.catch(() => failed("membership")));
    if (!(m._tag === "Member" && m.role === "admin")) {
      return yield* new Forbidden({ message: OWNER_ONLY });
    }
  }),
);

/** A personal account's rule waiting on the organization permission it can never get (F1). */
export const personalWaitsOnApproval = ruled((i, token) =>
  Effect.gen(function* () {
    const access = yield* installation(i, token);
    if (!access.members) return;
    return yield* decide(i, token);
  }),
);

/** The organization asked about always `o`, not the login GitHub gives now. */
export const orgByAnOldName = ruled((i, token) =>
  Effect.gen(function* () {
    const access = yield* installation(i, token);
    if (access.accountType === "User" || !access.members) return yield* decide(i, token);
    const m = yield* User.orgMembership(i.http, yield* token, {
      login: "o",
      id: access.accountId,
    }).pipe(Effect.catch(() => failed("membership")));
    if (!(m._tag === "Member" && m.state === "active" && m.role === "admin")) {
      return yield* new Forbidden({ message: OWNER_ONLY });
    }
  }),
);

/** A SAML refusal read as "not an owner": an owner is told they are not one. */
export const ssoAsNotOwner = ruled((i, token) =>
  Effect.catch(decide(i, token), (e) =>
    e._tag === "Forbidden" && e.message === SSO_REQUIRED
      ? Effect.fail(new Forbidden({ message: OWNER_ONLY }))
      : Effect.fail(e),
  ),
);

/** The caller's id kept per token across writes, in the isolate: not GitHub's answer now. */
export const cachesTheUserId = (() => {
  const ids = new Map<string, number>();
  return ruled((i, token) =>
    Effect.gen(function* () {
      const access = yield* installation(i, token);
      if (access.accountType !== "User") return yield* decide(i, token);
      const t = yield* token;
      let me = ids.get(Redacted.value(t));
      if (me === undefined) {
        me = yield* User.userId(i.http, t).pipe(
          Effect.catch(
            (e): Effect.Effect<never, ApiError> =>
              e._tag === "GitHubRevoked"
                ? Effect.fail(new Unauthorized({ message: "Sign in again first." }))
                : failed("user"),
          ),
        );
        ids.set(Redacted.value(t), me);
      }
      if (me !== access.accountId) return yield* new Forbidden({ message: ACCOUNT_ONLY });
    }),
  );
})();

/** The caller's token opened before the installation is read, and `/user`'s 403 a refusal. */
export const opensTheTokenFirst = ruled((i, token) =>
  Effect.gen(function* () {
    const t = yield* token;
    const access = yield* installation(i, token);
    if (access.accountType !== "User") return yield* decide(i, Effect.succeed(t));
    const me = yield* User.userId(i.http, t).pipe(
      Effect.catch(
        (e): Effect.Effect<never, ApiError> =>
          e._tag === "GitHubForbidden"
            ? Effect.fail(new Forbidden({ message: ACCOUNT_ONLY }))
            : e._tag === "GitHubRevoked"
              ? Effect.fail(new Unauthorized({ message: "Sign in again first." }))
              : failed("user"),
      ),
    );
    if (me !== access.accountId) return yield* new Forbidden({ message: ACCOUNT_ONLY });
  }),
);

/** The rule always asked of installation 1, whichever workspace the request names. */
export const alwaysInstallationOne: Layer.Layer<Owners, never, GitHubAccess> = Layer.effect(
  Owners,
  Effect.map(GitHubAccess, (access) =>
    Owners.of({
      write: (raw) =>
        Effect.gen(function* () {
          const id = yield* workspace(raw);
          const caller = yield* CurrentCaller;
          const token = Effect.catch(caller.githubToken, authError);
          yield* decide({ id: 1, http: access.http }, token);
          return id;
        }),
    }),
  ),
);

/** GitHub failing read as "not an owner": 403 where it should be 502. */
export const failureIsNotOwner = ruled(
  onFailures(() => Effect.fail(new Forbidden({ message: OWNER_ONLY })), false),
);

/** GitHub failing read as "owner": the write goes on. */
export const failureIsOwner = ruled(onFailures(() => Effect.void));

/** The installation's read failing taken as "not approved": the rule before. */
export const failureIsUnapproved = ruled((i, token) =>
  Effect.gen(function* () {
    const ok = yield* Effect.result(listed(i, token));
    if (ok._tag === "Failure") return;
    return yield* decide(i, token);
  }),
);

/** Approval read from a stored row (a setting a past request kept), not from GitHub now. */
export const approvalFromARow: Layer.Layer<
  Owners,
  never,
  GitHubAccess | Settings | Limiter | AuthConfig | Vault
> = Layer.effect(
  Owners,
  Effect.gen(function* () {
    const access = yield* GitHubAccess;
    const settings = yield* Settings;
    const count = yield* realCount;
    return Owners.with(
      access.http,
      (i, token) =>
        Effect.gen(function* () {
          // The row a past request kept its answer in: here the build settings' row, which the
          // walk's workspace has none of, so it reads "not approved" whatever GitHub says now.
          const kept = yield* settings
            .get(i.id, "build")
            .pipe(Effect.catch(() => Effect.succeed(Option.none())));
          if (Option.isNone(kept)) return;
          return yield* decide(i, token);
        }),
      count,
    );
  }),
);

type Handler = (request: {
  readonly params: { readonly id: number };
}) => Effect.Effect<unknown, unknown, unknown>;

/**
 * The settings port, each write made first and the owner rule asked after: a refusal that comes
 * too late. Its writes run under the rule before.
 */
export const ruleAfterTheWrite = Layer.effect(
  SettingsHandlers,
  Effect.gen(function* () {
    const owners = yield* Owners;
    const lenient = (yield* SettingsHandlers.pipe(
      Effect.provide(
        SettingsLive.pipe(
          Layer.provide(Layer.succeed(Owners, Owners.of({ write: (raw) => workspace(raw) }))),
        ) as unknown as Layer.Layer<SettingsHandlers>,
      ),
    )) as unknown as Record<string, Handler>;
    const after =
      (h: Handler): Handler =>
      (r) =>
        Effect.tap(h(r), () => owners.write(r.params.id, "settings.setApiKey"));
    return {
      ...lenient,
      setApiKey: after(lenient.setApiKey as Handler),
      deleteApiKey: after(lenient.deleteApiKey as Handler),
      setRepoDefaults: after(lenient.setRepoDefaults as Handler),
      startChatgptLogin: after(lenient.startChatgptLogin as Handler),
      pollChatgptLogin: after(lenient.pollChatgptLogin as Handler),
      deleteChatgptLogin: after(lenient.deleteChatgptLogin as Handler),
    } as never;
  }),
) as unknown as Layer.Layer<never, never, never>;
