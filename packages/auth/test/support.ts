// The stores on an in-memory SQLite, as `packages/workspace/test/support.ts` builds them; the
// vault with a test key; GitHub faked at the HTTP layer with `packages/github`'s `answeredBy`;
// and every log line kept, so a test can sweep them for secrets.
import { generateKeyPairSync } from "node:crypto";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { User } from "@mergeloop/github";
import { Vault, type VaultShape } from "@mergeloop/vault";
import { Batch, migrate, primaryServices, type Session, Sessions } from "@mergeloop/workspace";
import * as ConfigProvider from "effect/ConfigProvider";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { answeredBy, type Call, type Scripted } from "../../github/test/support/fake.ts";
import { Auth } from "../src/Auth.ts";
import { AuthConfig, type PricingView, SetupToken } from "../src/config.ts";
import { hash } from "../src/crypto.ts";
import type { Reply } from "../src/http.ts";
import { Limiter } from "../src/Limiter.ts";
import { Seen } from "../src/Seen.ts";

export type { Call, Scripted };

export const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
export const SECOND = 1000;
export const MIN = 60 * SECOND;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** A fixed now: 2026-12-08T12:00:00Z. */
export const T0 = Date.UTC(2026, 11, 8, 12);
export const T0_SECS = T0 / 1000;

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

export const CLIENT_SECRET = "cs_PLANTED0client0secret0q9";

/** The App `app(None)` of the Rust tests, with a key GitHub's fake can be signed with. */
export const app: User.AppCredentials = {
  id: 1,
  slug: "mp",
  clientId: "c",
  clientSecret: Redacted.make(CLIENT_SECRET),
  webhookSecret: Option.none(),
  pem: Redacted.make(pem),
  owner: "o",
  htmlUrl: "https://github.com/apps/mp",
};

export const appJson = (creds: User.AppCredentials = app) =>
  Schema.encodeSync(Schema.fromJsonString(User.AppCredentials))(creds);

export interface Options {
  /** The hosted App; `false` for none, self-hosted. Default: the App above. */
  readonly hostedApp?: User.AppCredentials | false;
  readonly publicUrl?: string;
  /** `MERGELOOP_SETUP_TOKEN`, as the deploy sets it. Unset by default: setup is off. */
  readonly setupToken?: string;
  /** Runs before GitHub answers each request: a `gate` holds it until the test releases it. */
  readonly before?: (method: string, url: string) => Effect.Effect<void>;
  /** Wraps the session store the flows see: to show them a read as another request left it. */
  readonly sessions?: (
    sessions: Context.Service.Shape<typeof Sessions>,
  ) => Context.Service.Shape<typeof Sessions>;
  /** Wraps the vault the flows see: to show them a store as another isolate left it. */
  readonly vault?: (vault: VaultShape) => VaultShape;
  readonly pricing?: PricingView;
  /** GitHub's answer to each request. Default: 404. */
  readonly github?: (call: Call) => Scripted;
  /** The limiter: by default exact windows in memory, one for the world. */
  readonly limiter?: Layer.Layer<Limiter>;
}

/** A world for one test: its layer, what GitHub was asked, and what was logged. */
export const world = (options: Options = {}) => {
  const fake = answeredBy((call) => (options.github ?? (() => [404, "", "{}"] as const))(call));
  const logs: Array<string> = [];
  const collect = Logger.make((o) => {
    logs.push(Logger.formatLogFmt.log(o));
  });
  // Fresh, every layer a world builds: static layers are shared by a world nested in another,
  // which would then write to the outer world's database.
  const sqlite = Layer.fresh(Batch.sqlite).pipe(
    Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  );
  const db = Layer.effectDiscard(migrate).pipe(Layer.provideMerge(sqlite));
  const realStores = Layer.fresh(primaryServices).pipe(Layer.provideMerge(db));
  const wrapSessions = options.sessions;
  const stores =
    wrapSessions === undefined
      ? realStores
      : Layer.effect(Sessions, Effect.map(Sessions, wrapSessions)).pipe(
          Layer.provideMerge(realStores),
        );
  const before = options.before;
  const http =
    before === undefined
      ? fake.http
      : Layer.effect(
          HttpClient.HttpClient,
          Effect.map(HttpClient.HttpClient, (inner) =>
            HttpClient.make((request) =>
              Effect.andThen(before(request.method, request.url), inner.execute(request)),
            ),
          ),
        ).pipe(Layer.provide(fake.http));
  const real = Vault.layerFromKeys(Redacted.make(KEY)).pipe(Layer.provideMerge(stores));
  const wrap = options.vault;
  const vault =
    wrap === undefined
      ? real
      : Layer.effect(Vault, Effect.map(Vault, wrap)).pipe(Layer.provideMerge(real));
  const env = ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: options.setupToken === undefined ? {} : { MERGELOOP_SETUP_TOKEN: options.setupToken },
    }),
  );
  const hosted = options.hostedApp === undefined ? app : options.hostedApp;
  const base = Layer.mergeAll(
    Layer.fresh(Seen.layerMemory),
    options.limiter ?? Limiter.memory(),
    Layer.fresh(SetupToken.layerConfig),
    AuthConfig.make({
      publicUrl: options.publicUrl ?? "http://localhost:8080",
      ...(hosted === false ? {} : { hostedApp: hosted }),
      ...(options.pricing === undefined ? {} : { pricing: options.pricing }),
    }),
    http,
  ).pipe(Layer.provideMerge(vault));
  // Fresh: a world nested in another builds its own `Auth` and `Seen`, not the outer's.
  const layer = Layer.fresh(Auth.layer).pipe(
    Layer.provideMerge(base),
    Layer.provideMerge(Logger.layer([collect])),
    Layer.provideMerge(env),
  );
  /** Runs `self` in this world at `T0`. */
  const run = <A, E>(self: Effect.Effect<A, E, Layer.Success<typeof layer>>) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      return yield* self;
    }).pipe(Effect.provide(layer));
  return { layer, run, calls: fake.calls, logs };
};

/** A user's token as the Rust tests' `UserToken` makes it. */
export const userToken = (
  access: string,
  expiresAtSecs: number | null,
  refresh: string | null = null,
): User.UserToken => ({
  accessToken: Redacted.make(access),
  expiresAt: Option.fromNullishOr(expiresAtSecs),
  refreshToken: Option.map(Option.fromNullishOr(refresh), (r) => Redacted.make(r)),
});

/**
 * The session `token` of `login` for installations `[1]`, as of `checkedAt`, keeping `github`:
 * `sign_in` and `old_session` of the Rust tests.
 */
export const session = (
  token: string,
  options: {
    readonly login?: string;
    /** The user's GitHub id, as sign-in keeps it; none, as a session made before it was kept. */
    readonly userId?: number;
    readonly installations?: ReadonlyArray<number>;
    readonly github?: User.UserToken | null;
    readonly checkedAt?: number;
    readonly expiresAt?: number;
  } = {},
) =>
  Effect.gen(function* () {
    const vault = yield* Vault;
    const sessions = yield* Sessions;
    const tokenHash = yield* hash(token);
    const github =
      options.github === undefined ? userToken(`ghu_${token}`, T0_SECS + 3600) : options.github;
    const sealed =
      github === null
        ? Option.none()
        : Option.some(
            yield* vault.seal(
              `session/${tokenHash}`,
              Schema.encodeSync(Schema.fromJsonString(User.UserToken))(github),
            ),
          );
    const s: Session = {
      kind: {
        _tag: "User",
        login: options.login ?? "ada",
        avatarUrl: "",
        installations: options.installations ?? [1],
        ...(options.userId === undefined ? {} : { userId: options.userId }),
      },
      expiresAt: options.expiresAt ?? T0 + 10 * MIN,
      checkedAt: options.checkedAt ?? T0,
      github: sealed,
    };
    yield* sessions.create(tokenHash, s);
  });

/** A setup session `token`. */
export const setupSession = (token: string) =>
  Effect.gen(function* () {
    const sessions = yield* Sessions;
    yield* sessions.create(yield* hash(token), {
      kind: { _tag: "Setup" },
      expiresAt: T0 + 10 * MIN,
      checkedAt: 0,
      github: Option.none(),
    });
  });

/** The stored session of `token`, as of `now`. */
export const stored = (token: string, now = T0) =>
  Effect.gen(function* () {
    const sessions = yield* Sessions;
    return yield* sessions.session(yield* hash(token), now);
  });

/** Where a redirect goes, and the `name=value` of each cookie it sets: `redirect` of the Rust tests. */
export const redirectOf = (
  reply: Reply,
): { readonly location: string; readonly cookies: Array<string> } => {
  if (reply._tag !== "Redirect") throw new Error(`not a redirect: ${JSON.stringify(reply)}`);
  return { location: reply.location, cookies: reply.cookies.map((c) => c.split(";")[0] ?? "") };
};

/** A query parameter's raw value: `query_param` of the Rust tests. */
export const queryParam = (url: string, name: string): string => {
  const found = url.split(/[?&]/).find((p) => p.startsWith(`${name}=`));
  if (found === undefined) throw new Error(`no ${name} in ${url}`);
  return found.slice(name.length + 1);
};

/** A request's headers with these cookies. */
export const withCookies = (...cookies: ReadonlyArray<string>) => ({ cookie: cookies.join("; ") });

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export const params = (s: string) => new URLSearchParams(s);

/** GitHub, as far as a sign-in reaches it: Ana signs in, and can access installation 1. */
export const github = (call: Call): Scripted => {
  switch (`${call.method} ${call.path}`) {
    case "POST /login/oauth/access_token":
      return [200, "", '{"access_token":"ghu_ana","token_type":"bearer"}'];
    case "GET /user":
      return [200, "", '{"login":"ana","avatar_url":""}'];
    case "GET /user/installations?per_page=100&page=1":
      return [
        200,
        "",
        '{"installations":[{"id":1,"account":{"login":"o","type":"Organization","avatar_url":""}}]}',
      ];
    default:
      return [404, "", "{}"];
  }
};

export const bodyOf = (reply: Reply): string => {
  if (reply._tag === "Redirect" || reply._tag === "NoContent") throw new Error(reply._tag);
  return reply.body;
};

export const statusOf = (reply: Reply): number =>
  reply._tag === "Redirect" ? 303 : reply._tag === "NoContent" ? 204 : reply.status;

/**
 * Holds the first request `match` takes until the test releases it, and says when it began: a
 * test moves the clock only after `begun`, when every timer around the call is set, never by a
 * sleep in the fake. A request the code gives up on is interrupted where it waits.
 */
export const gate = (match: (method: string, url: string) => boolean) => {
  const begun = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  let used = false;
  return {
    begun: Deferred.await(begun),
    release: Deferred.succeed(release, undefined),
    before: (method: string, url: string): Effect.Effect<void> => {
      if (used || !match(method, url)) return Effect.void;
      used = true;
      return Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(release));
    },
  };
};

/** Holds a store's call as `gate` holds GitHub's. */
export const storeGate = () => {
  const begun = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  return {
    begun: Deferred.await(begun),
    release: Deferred.succeed(release, undefined),
    hold: Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(release)),
  };
};

/**
 * A repo as `GET /repos/{owner}/{name}` answers it: its full name from the path, and an id of its
 * own, the same for the same name whatever its case, as GitHub's names are.
 */
export const asRepo = (path: string): { readonly id: number; readonly full_name: string } => {
  const full_name = path.replace(/^\/repos\//, "");
  let id = 7;
  for (const c of full_name.toLowerCase()) id = (id * 31 + c.charCodeAt(0)) % 1_000_000_007;
  return { id, full_name };
};
