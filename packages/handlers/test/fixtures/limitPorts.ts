// The limiter used subtly wrong, each a way it could be: `limits.test.ts` must reject every one.
import { type ApiError, Internal, TooManyRequests } from "@mergeloop/api/errors";
import { V1Budget } from "@mergeloop/api/routes";
import { AuthConfig, CurrentCaller } from "@mergeloop/auth";
import { User } from "@mergeloop/github";
import type { Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { authError, workspace } from "../../src/common.ts";
import {
  type CallerToken,
  type Count,
  countWrites,
  decide,
  GitHubAccess,
  Limiter,
  Owners,
  scoped,
  type Target,
  V1_LIMITED,
  WRITES,
  type Write,
} from "../../src/index.ts";

type Rule = (t: Target, token: CallerToken) => Effect.Effect<void, ApiError, CurrentCaller>;

/** `Owners` as the real one, its count, or its rule, made by `make` from the real pieces. */
const owners = (
  make: (parts: {
    readonly count: Count;
    readonly limiter: Limiter["Service"];
    readonly publicUrl: string;
    readonly access: GitHubAccess["Service"];
  }) => { readonly count?: Count; readonly rule?: Rule },
): Layer.Layer<Owners, never, GitHubAccess | Limiter | AuthConfig | Vault> =>
  Layer.effect(
    Owners,
    Effect.gen(function* () {
      const access = yield* GitHubAccess;
      const limiter = yield* Limiter;
      const { publicUrl } = yield* AuthConfig;
      const count = countWrites(limiter, publicUrl);
      const parts = make({ count, limiter, publicUrl, access });
      return Owners.with(access.http, parts.rule ?? decide, parts.count ?? count);
    }),
  );

/** Every counted write under `writes`, a poll too: a sign-in polled every 5s is refused at 50s. */
export const pollsCountedAsWrites = Layer.effect(
  Owners,
  Effect.gen(function* () {
    const access = yield* GitHubAccess;
    const limiter = yield* Limiter;
    const { publicUrl } = yield* AuthConfig;
    const count = countWrites(limiter, publicUrl);
    return Owners.of({
      write: (raw, route: Write) =>
        Effect.gen(function* () {
          const id = yield* workspace(raw);
          const caller = yield* CurrentCaller;
          yield* decide({ id, http: access.http }, Effect.catch(caller.githubToken, authError));
          if (WRITES[route] !== "free") yield* count("writes");
          return id;
        }),
    });
  }),
);

/** A user keyed by their login as each session spells it: two spellings, two allowances. */
export const keyedByLogin = owners(({ limiter, publicUrl }) => ({
  count: (policy) =>
    Effect.gen(function* () {
      const caller = yield* CurrentCaller;
      const login = caller._tag === "User" ? caller.signedIn.login : "token";
      const ok = yield* Effect.orElseSucceed(
        limiter.take(policy, scoped(publicUrl, `login:${login}`)),
        () => false,
      );
      if (!ok) return yield* new TooManyRequests({ message: "limited", retryAfterSecs: 60 });
    }),
}));

/** The approval asked with the App's own credential, the one every workspace shares. */
export const approvalOnTheAppsCredential = owners(({ access }) => ({
  rule: (t, token) =>
    Effect.gen(function* () {
      // The App's read of the installation, as the rule once made it: spent, then the rule.
      yield* Effect.ignore(
        access.withInstallation(t.id, (i) =>
          Effect.ignore(User.installationAccess(i.http, i.jwt, i.id)),
        ),
      );
      return yield* decide(t, token);
    }),
}));

/** The limiter failing read as an internal error: 500, where it is 503. */
export const limiterFaultAs500 = owners(({ limiter, publicUrl }) => ({
  count: (policy) =>
    Effect.gen(function* () {
      const ok = yield* limiter
        .take(policy, scoped(publicUrl, "user:any"))
        .pipe(Effect.mapError(() => new Internal({ message: "the limiter is down" })));
      if (!ok) return yield* new TooManyRequests({ message: "limited" });
    }),
}));

/** `/api/v1` as the real one, its key made by `keyOf` from what the request carries. */
const v1Keyed = (
  keyOf: (parts: {
    readonly token: string | undefined;
    readonly login: string | undefined;
    readonly agent: string | undefined;
    readonly publicUrl: string;
  }) => string,
): Layer.Layer<V1Budget, never, Limiter | AuthConfig | Vault> =>
  Layer.effect(
    V1Budget,
    Effect.gen(function* () {
      const limiter = yield* Limiter;
      const { publicUrl } = yield* AuthConfig;
      return V1Budget.of((httpEffect) =>
        Effect.gen(function* () {
          const caller = yield* CurrentCaller;
          const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
          const key = keyOf({
            token: caller._tag === "Token" ? Redacted.value(caller.token) : undefined,
            login: caller._tag === "User" ? caller.signedIn.login : undefined,
            agent: request._tag === "Some" ? request.value.headers["user-agent"] : undefined,
            publicUrl,
          });
          const ok = yield* Effect.orElseSucceed(limiter.take("v1", key), () => true);
          if (!ok) return HttpServerResponse.text(V1_LIMITED, { status: 429 });
          return yield* httpEffect;
        }),
      );
    }),
  ) as unknown as Layer.Layer<V1Budget, never, Limiter | AuthConfig | Vault>;

/** `/api/v1` keyed by the `User-Agent`, not who the caller is. */
export const v1KeyedByAHeader = v1Keyed(({ agent, publicUrl }) =>
  scoped(publicUrl, `ua:${agent ?? ""}`),
);

/** `/api/v1` keyed without the deployment's scope: two deployments on one account share counts. */
export const v1Unscoped = v1Keyed(({ token, login }) => `user:${login ?? token ?? ""}`);

/** `/api/v1` keyed by the token itself: a counter's name that holds the token. */
export const v1KeyedByTheToken = v1Keyed(({ token, login, publicUrl }) =>
  scoped(publicUrl, `token:${token ?? login ?? ""}`),
);

/** `/api/v1` with the limiter's failure a 500. */
export const v1FaultAs500: Layer.Layer<V1Budget, never, Limiter | AuthConfig | Vault> =
  Layer.effect(
    V1Budget,
    Effect.gen(function* () {
      const limiter = yield* Limiter;
      const { publicUrl } = yield* AuthConfig;
      return V1Budget.of((httpEffect) =>
        Effect.gen(function* () {
          const took = yield* Effect.result(limiter.take("v1", scoped(publicUrl, "any")));
          if (took._tag === "Failure") {
            return HttpServerResponse.text("internal error", { status: 500 });
          }
          if (!took.success) return HttpServerResponse.text(V1_LIMITED, { status: 429 });
          return yield* httpEffect;
        }),
      );
    }),
  ) as unknown as Layer.Layer<V1Budget, never, Limiter | AuthConfig | Vault>;
