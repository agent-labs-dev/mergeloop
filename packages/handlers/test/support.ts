// The whole API in process, mounted as the Worker mounts it: `RoutesApi`, its middlewares, the
// MCP server, the callers from `Auth`, one clock a request, this package's ports for its groups
// and 501 for the rest. Over auth's test world: the stores on SQLite in memory, the vault with a
// test key, GitHub faked, the clock at `T0`, every log line kept.
import { type GroupName, notImplemented, PORTS } from "@mergeloop/api/handlers";
import { RoutesApi, type V1Budget } from "@mergeloop/api/routes";
import { type AuthConfig, type Caller, CurrentCaller } from "@mergeloop/auth";
import { RepoName, ReviewStatus } from "@mergeloop/core";
import { InstallationTokens } from "@mergeloop/github";
import type { ReviewRecord } from "@mergeloop/store";
import type { Vault } from "@mergeloop/vault";
import { Billing, Pushes, Settings, StripeLedger, Workspaces } from "@mergeloop/workspace";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { type Call, type Options, type Scripted, world } from "../../auth/test/support.ts";
import {
  AgentReviewLive,
  AuthLive,
  BillingLive,
  ChangelogLive,
  type ChatGptLogin,
  type DeviceLogin,
  GitHubAccess,
  GROUPS,
  Guards,
  gateLive,
  InstanceDefaults,
  type KeyCheck,
  Limiter,
  ModelProviders,
  mounted,
  NeedLive,
  type NeedRead,
  OAuthLive,
  Owners,
  type Polled,
  type PostRetry,
  ProviderFailed,
  PullStatus,
  PullsLive,
  type QueueEvent,
  QueueLanes,
  QueueLanesFailed,
  QueueLive,
  type QueueRead,
  QueueWake,
  queueOf,
  ReposLive,
  ReviewSettingsLive,
  ReviewStatsLive,
  reviewRead,
  SettingsLive,
  type Stripe,
  V1Live,
  WebhooksLive,
} from "../src/index.ts";
import { FakeGitHub, type RepoSeed } from "./fakeGitHub.ts";
import { FakeProviders } from "./fakeProviders.ts";
import { FakeStripe } from "./fakeStripe.ts";
import { REFUSED_KEY, TOKENS } from "./routes.ts";

export {
  appJson,
  bearer,
  HOUR,
  MIN,
  session,
  setupSession,
  T0,
  T0_SECS,
  userToken,
} from "../../auth/test/support.ts";
export type { Call, Scripted };

const platform = Layer.mergeAll(
  Etag.layer,
  Path.layer,
  HttpPlatform.layer,
  FileSystem.layerNoop({}),
).pipe(Layer.provideMerge(FileSystem.layerNoop({})));

import { INSTANCE } from "./instance.ts";

export { INSTANCE };

// Every secret a route of these groups can store or read, each distinct and long enough that
// finding it anywhere means it leaked.
export const SECRETS = {
  anthropicKey: "sk-ant-PLANTED0anthropic0key0w4",
  openaiKey: "sk-PLANTED0openai0key0r8",
  deviceId: "dev_PLANTED0device0auth0id0m2",
  chatgptAccess: "eyPLANTED0chatgpt0access0token0k5",
  chatgptRefresh: "rt_PLANTED0chatgpt0refresh0token0j1",
} as const;

/** The device sign-in the fake provider starts. */
export const DEVICE: DeviceLogin = {
  device_auth_id: SECRETS.deviceId,
  user_code: "ABCD-1234",
  verification_url: "https://auth.openai.com/codex/device",
  interval_secs: 5,
  expires_at: 1_900_000_000,
};

/** The login it gives once the code is entered: its JSON holds the tokens. */
export const LOGIN: ChatGptLogin = {
  json: Redacted.make(
    JSON.stringify({
      access_token: SECRETS.chatgptAccess,
      refresh_token: SECRETS.chatgptRefresh,
      account_id: "acct_1",
      email: "ada@example.com",
      expires_at: 1_900_000_000,
    }),
  ),
  hint: "ada@example.com",
};

/** The grant the fake's sign-in gives once its code is entered. */
export const GRANT = {
  code: Redacted.make("ac_PLANTED0service0code0z4"),
  verifier: Redacted.make("cv_PLANTED0service0verifier0z5"),
};

/** What the fake provider says, and what it was asked. */
export interface ProviderScript {
  /** Each key's answer: `valid`, `invalid: why`, or a failure. Default: valid. */
  key?: (key: string) => "valid" | { invalid: string } | { failed: string };
  /** Runs while the key is checked, before the provider answers. */
  whileChecking?: () => Effect.Effect<void>;
  start?: () => DeviceLogin | { failed: string };
  poll?: () => "pending" | "done" | { failed: string };
  exchange?: () => "done" | { failed: string };
}

export const fakeProviders = (script: ProviderScript, asked: Array<string>) =>
  Layer.succeed(
    ModelProviders,
    ModelProviders.of({
      checkApiKey: (provider, key) =>
        Effect.andThen(
          script.whileChecking?.() ?? Effect.void,
          (): Effect.Effect<KeyCheck, ProviderFailed> => {
            asked.push(`check ${provider}`);
            const k = Redacted.value(key);
            const said =
              script.key?.(k) ?? (k === REFUSED_KEY ? { invalid: "invalid x-api-key" } : "valid");
            if (said === "valid") return Effect.succeed({ _tag: "Valid" as const });
            if ("invalid" in said)
              return Effect.succeed({ _tag: "Invalid" as const, why: said.invalid });
            return Effect.fail(new ProviderFailed({ message: said.failed }));
          },
        ),
      startChatGpt: Effect.suspend(() => {
        asked.push("start");
        const said = script.start?.() ?? DEVICE;
        return "failed" in said
          ? Effect.fail(new ProviderFailed({ message: said.failed }))
          : Effect.succeed(said);
      }),
      pollChatGpt: () =>
        Effect.suspend((): Effect.Effect<Polled, ProviderFailed> => {
          asked.push("poll");
          const said = script.poll?.() ?? "done";
          if (said === "pending")
            return Effect.succeed({ _tag: "Pending" as const, limited: false });
          if (said === "done") return Effect.succeed({ _tag: "Entered" as const, grant: GRANT });
          return Effect.fail(new ProviderFailed({ message: said.failed }));
        }),
      exchangeChatGpt: () =>
        Effect.suspend((): Effect.Effect<ChatGptLogin, ProviderFailed> => {
          asked.push("exchange");
          const said = script.exchange?.() ?? "done";
          return said === "done"
            ? Effect.succeed(LOGIN)
            : Effect.fail(new ProviderFailed({ message: said.failed }));
        }),
      // No route renews a login: only a job's credential does.
      refreshChatGpt: () => Effect.die(new Error("a route renewed a ChatGPT login")),
    }),
  );

/** The client `realProviders` calls the providers through: for a fixture that calls them itself. */
export class ProviderHttp extends Context.Service<ProviderHttp, HttpClient.HttpClient>()(
  "test/ProviderHttp",
) {}

/** The ids of installation `id`'s account, and of the walk's users, as GitHub numbers them. */
export const ACCOUNT_IDS = { 1: 7001, 2: 7002 } as const;

/**
 * Installation `id` as the App reads it (`GET /app/installations/{id}`): on organization `o` (or
 * `o2`), its permissions the manifest's, `members` only where `members` says. By default not
 * approved: the rule before the owner rule.
 */
export const installationJson = (
  id: number,
  options: {
    readonly members?: "read" | "write";
    readonly type?: "Organization" | "User";
    readonly login?: string;
    readonly accountId?: number;
  } = {},
) => ({
  id,
  account: {
    login: options.login ?? (id === 1 ? "o" : `o${id}`),
    id: options.accountId ?? (ACCOUNT_IDS as Record<number, number>)[id] ?? 7000 + id,
    type: options.type ?? "Organization",
    avatar_url: "",
  },
  permissions: {
    contents: "write",
    administration: "read",
    pull_requests: "write",
    issues: "write",
    checks: "read",
    statuses: "read",
    actions: "write",
    metadata: "read",
    workflows: "write",
    ...(options.members === undefined ? {} : { members: options.members }),
  },
  suspended_at: null,
});

/**
 * GitHub, as the Rust tests assume it: `ghp_y`, the walk's token and every session's `ghu_` token
 * work; nothing is
 * installed; a sign-in exchanges any code for `ghu_ana` of `ana`, who reaches installation 1.
 */
export const github = (call: Call): Scripted => {
  const live =
    call.token === "ghp_y" || call.token === TOKENS.token || call.token.startsWith("ghu_");
  const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];
  // The installation's repos the user can read, and the repo a token reads: `o/r`, in 1.
  if (call.path.startsWith("/user/installations/1/repositories")) {
    return live
      ? ok({ total_count: 1, repositories: [{ id: 501, full_name: "o/r", private: false }] })
      : [401, "", "{}"];
  }
  if (call.path === "/repos/o/r/installation") return ok({ id: 1 });
  const installation = /^\/app\/installations\/(\d+)$/.exec(call.path);
  if (call.method === "GET" && installation !== null) {
    return ok(installationJson(Number(installation[1])));
  }
  if (call.path === "/repos/o/r") {
    return live
      ? ok({
          id: 501,
          full_name: "o/r",
          private: false,
          permissions: { pull: true, push: true, admin: false },
        })
      : [404, "", "{}"];
  }
  switch (`${call.method} ${call.path}`) {
    case "GET /rate_limit":
      return live ? ok({}) : [401, "", "{}"];
    case "POST /login/oauth/access_token":
      return ok({ access_token: "ghu_ana", token_type: "bearer" });
    case "GET /user":
      return live ? ok({ login: call.token.slice(4), avatar_url: "" }) : [401, "", "{}"];
    case "GET /user/installations?per_page=100&page=1":
      // As GitHub lists them to a user: each with its account and its permissions, no `members`
      // granted, so the rule before the owner rule.
      return ok({ total_count: 2, installations: [installationJson(1), installationJson(2)] });
    default:
      return [404, "", "{}"];
  }
};

/** Each group's real port. */
const LIVE = {
  auth: AuthLive,
  oauth: OAuthLive,
  settings: SettingsLive,
  repos: ReposLive,
  reviewSettings: ReviewSettingsLive,
  queue: QueueLive,
  reviewStats: ReviewStatsLive,
  billing: BillingLive,
  webhooks: WebhooksLive,
  changelog: ChangelogLive,
  v1: V1Live,
  pulls: PullsLive,
  agentReview: AgentReviewLive,
  need: NeedLive,
} as const;

export interface AppOptions extends Options {
  /** A port for a group of `GROUPS` instead of this package's: the fixtures. */
  readonly ports?: Partial<Record<(typeof GROUPS)[number], Layer.Layer<never, never, never>>>;
  readonly providers?: ProviderScript;
  /** Wraps the settings store the handlers see: to count its writes, or fail one. */
  readonly settings?: (
    settings: Context.Service.Shape<typeof Settings>,
  ) => Context.Service.Shape<typeof Settings>;
  /** The providers, instead of the scripted fake: `ModelProviders.notPorted`, say. */
  readonly modelProviders?: Layer.Layer<ModelProviders>;
  /**
   * The real providers, `ModelProviders.layer`, over `FakeProviders` set up so: what the walk
   * runs. Unset, the scripted fake of the service, as the tests before the port had it.
   */
  readonly realProviders?: ConstructorParameters<typeof FakeProviders>[0];
  /** Stripe: by default the Worker's layer over `stripeApi`; `Stripe.off`, or another. */
  readonly stripe?: Layer.Layer<Stripe>;
  /** Wraps the ledger the handlers see: to cut the Worker at one of its writes. */
  readonly ledger?: (
    ledger: Context.Service.Shape<typeof StripeLedger>,
  ) => Context.Service.Shape<typeof StripeLedger>;
  /** Stripe, as a fixture builds it over this world's fake: in place of the Worker's layer. */
  readonly stripeWith?: (fake: FakeStripe) => Layer.Layer<Stripe>;
  /** Stripe's API, faked, that the default layer calls. */
  readonly stripeApi?: FakeStripe;
  /** The repo `o/r` on GitHub, as it starts: by default, no config file, no skill, no PR. */
  readonly seed?: RepoSeed;
  /** GitHub's repo, made by the test, to read back or cut. */
  readonly repo?: FakeGitHub;
  /** The owner rule: by default `Owners.layer`, GitHub deciding; a fixture's wrong one. */
  readonly owners?: Layer.Layer<
    Owners,
    never,
    GitHubAccess | Settings | Limiter | AuthConfig | Vault
  >;
  /** `/api/v1`'s allowance: by default `V1BudgetLive`; a fixture's wrong one. */
  readonly v1Budget?: Layer.Layer<V1Budget, never, Limiter | AuthConfig | Vault>;
  /** The limiter: by default exact windows in memory on the world's clock. */
  readonly limiter?: Layer.Layer<Limiter>;
  /** How the handlers reach GitHub: by default `GitHubAccess.layer` over the fake. */
  readonly access?: Layer.Layer<
    GitHubAccess,
    never,
    AuthConfig | Vault | HttpClient.HttpClient | Limiter | InstallationTokens
  >;
  /** The repos whose objects cannot answer for their lanes, by id. */
  readonly lanesDown?: ReadonlyArray<number>;
  /** The repos whose objects fail only their events (`QueueLanes.events`), their lanes read. */
  readonly eventsDown?: ReadonlyArray<number>;
  /** What each repo's object answers of some PRs (`QueueLanes.read`): by default nothing. */
  readonly queueRead?: (repoId: number, prs: ReadonlyArray<number>) => QueueRead;
  /**
   * The reviews each repo's object keeps (`QueueLanes.review`), newest last: by default none. A
   * retry the object takes sets the review's status to `pending` and counts it in `attempts`.
   */
  readonly reviews?: Array<ReviewRecord>;
  /** The repo, by GitHub's id, whose object keeps `reviews`: 501 by default. */
  readonly reviewsOf?: number;
  /**
   * The PRs a lane of that object holds, for an author's retry of a given-up post: all by
   * default. A retry that owes the post again marks it owed, moves its round on and counts it in
   * `attempts`, the review as it was.
   */
  readonly queued?: ReadonlyArray<number>;
  /** What the object answers an author's retry of a post instead, writing nothing. */
  readonly postRetried?: PostRetry;
  /** What each repo's object answers of a PR for its need (`QueueLanes.need`): by default nothing. */
  readonly needRead?: (repoId: number, pr: number, eventsOf: number) => Omit<NeedRead, "read">;
  /** What each repo's object answers of its events (`QueueLanes.events`): by default none. */
  readonly queueEvents?: (
    repoId: number,
    pr: Option.Option<number>,
    limit: number,
  ) => ReadonlyArray<QueueEvent>;
}

/** Where the world's users reach MergeLoop, as its auth's world has it. */
export const PUBLIC_URL = "http://localhost:8080";

/** The store calls a request's handlers made, by service and method. */
export interface StoreCalls {
  readonly calls: Array<string>;
}

/** `service`, each method's call recorded in `into` before it runs. */
const counted = <S extends object>(service: S, name: string, into: Array<string>): S =>
  Object.fromEntries(
    Object.entries(service).map(([k, v]) => [
      k,
      typeof v === "function"
        ? (...args: Array<unknown>) =>
            Effect.suspend(() => {
              into.push(`${name}.${k}`);
              return (v as (...a: Array<unknown>) => Effect.Effect<unknown>)(...args);
            })
        : v,
    ]),
  ) as S;

/** What a request got back: status, every header (each `Set-Cookie` apart), and the body. */
export interface Answer {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly cookies: ReadonlyArray<string>;
  readonly text: string;
}

/** The app, and the world it runs in. */
export const app = (options: AppOptions = {}) => {
  const repo = options.repo ?? new FakeGitHub(options.seed);
  const stripeApi = options.stripeApi ?? new FakeStripe();
  const otherwise = options.github ?? github;
  /** Every call to the vault, by method and secret, in order. */
  const vaultCalls: Array<string> = [];
  /** The vault call, counted in `vaultCalls`, at which the Worker stops before making it. */
  const cut: { vaultAt: number | undefined } = { vaultAt: undefined };
  // One limiter for the world: the caller's checks and the routes count on the same.
  const limiter = options.limiter ?? Limiter.memory();
  // One isolate's installation tokens, kept across the world's requests.
  const installationTokens = InstallationTokens.memory();
  const w = world({
    ...options,
    limiter,
    github: (call) => repo.serve(call, otherwise),
    vault: (v) => {
      const inner = options.vault?.(v) ?? v;
      return Object.fromEntries(
        Object.entries(inner).map(([k, f]) => [
          k,
          typeof f === "function"
            ? (...args: Array<unknown>) =>
                Effect.suspend(() => {
                  if (cut.vaultAt === vaultCalls.length) {
                    return Effect.die(new Error("the Worker stopped"));
                  }
                  vaultCalls.push(`${k} ${typeof args[1] === "string" ? args[1] : ""}`.trim());
                  return (f as (...a: Array<unknown>) => Effect.Effect<unknown>)(...args);
                })
            : f,
        ]),
      ) as typeof inner;
    },
  });
  const asked: Array<string> = [];
  /** The PRs the handlers told the queue were relabeled, as `installation repo (repoId) #n`. */
  const woken: Array<string> = [];
  /** The handlers' calls to the stores, in order. */
  const store: Array<string> = [];
  /** The repos whose objects were asked for their lanes, by id. */
  const lanes: Array<number> = [];
  /** The reviews the routes asked the objects to run again, as `repoId #pr head`. */
  const retried: Array<string> = [];
  const own = GROUPS.map(
    (g) => options.ports?.[g] ?? (LIVE[g] as unknown as Layer.Layer<never, never, never>),
  ).reduce((a: Layer.Layer<never>, b) => Layer.merge(a, b), Layer.empty);
  const others = (Object.keys(PORTS) as Array<GroupName>)
    .filter((n) => n !== "mcp" && !(GROUPS as ReadonlyArray<string>).includes(n))
    .map((n) => notImplemented(n) as Layer.Layer<never>)
    .reduce((a: Layer.Layer<never>, b) => Layer.merge(a, b), Layer.empty);
  const wrapSettings = options.settings ?? ((s) => s);
  const providers =
    options.realProviders === undefined ? undefined : new FakeProviders(options.realProviders);
  const modelProviders =
    options.modelProviders ??
    (providers === undefined
      ? fakeProviders(options.providers ?? {}, asked)
      : ModelProviders.layer.pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, providers.client)),
        ));
  const stripe = options.stripe ?? options.stripeWith?.(stripeApi) ?? stripeApi.layer();
  const queueLanes = Layer.succeed(
    QueueLanes,
    QueueLanes.of({
      ofRepo: (repoId, name) =>
        Effect.suspend(() => {
          lanes.push(repoId);
          if (options.lanesDown?.includes(repoId)) {
            return Effect.fail(new QueueLanesFailed({ repoId, cause: "down" }));
          }
          // Out of order, as no store would answer them: the route orders them.
          return Effect.succeed(
            ["release", "main"].map((trunk) => ({
              repo: name.toString(),
              trunk,
              entries: [],
              batch: null,
            })),
          );
        }),
      read: (repoId, _name, prs) =>
        Effect.suspend(() => {
          lanes.push(repoId);
          if (options.lanesDown?.includes(repoId)) {
            return Effect.fail(new QueueLanesFailed({ repoId, cause: "down" }));
          }
          return Effect.succeed(options.queueRead?.(repoId, prs) ?? { lanes: [], exits: [] });
        }),
      events: (repoId, pr, limit) =>
        Effect.suspend(() => {
          lanes.push(repoId);
          if (options.lanesDown?.includes(repoId)) {
            return Effect.fail(new QueueLanesFailed({ repoId, cause: "down" }));
          }
          if (options.eventsDown?.includes(repoId)) {
            return Effect.fail(new QueueLanesFailed({ repoId, cause: "events down" }));
          }
          return Effect.succeed(options.queueEvents?.(repoId, pr, limit) ?? []);
        }),
      need: (repoId, _name, pr) =>
        Effect.sync((): NeedRead => {
          lanes.push(repoId);
          // As the object's: the PR's place, and the events of the layer that holds it.
          const read = options.queueRead?.(repoId, [pr]) ?? { lanes: [], exits: [] };
          const eventsOf = queueOf(read.lanes, pr)?.hold?.layer ?? pr;
          const facts = options.needRead?.(repoId, pr, eventsOf) ?? {
            exit: null,
            events: [],
            enqueued: null,
          };
          return { read, ...facts };
        }),
      review: (repoId, name, pr, head) =>
        Effect.sync(() => {
          lanes.push(repoId);
          const found = (repoId === (options.reviewsOf ?? 501) ? (options.reviews ?? []) : [])
            .filter(
              (r) =>
                r.number === pr &&
                Option.match(head, { onNone: () => true, onSome: (h) => r.headSha === h }),
            )
            .at(-1);
          return Option.map(Option.fromNullishOr(found), (r) => reviewRead(r, name));
        }),
      retryForAuthor: (repoId, pr, head, trunk, max) =>
        Effect.sync(() => {
          retried.push(`${repoId} #${pr} ${head}`);
          const all = repoId === (options.reviewsOf ?? 501) ? (options.reviews ?? []) : [];
          const k = all.findLastIndex((r) => r.number === pr && r.headSha === head);
          const r = all[k];
          if (
            r === undefined ||
            !ReviewStatus.answersFor(r, trunk) ||
            r.status !== "failed" ||
            r.attempts >= max
          )
            return false;
          all[k] = { ...r, status: "pending", attempts: r.attempts + 1 };
          return true;
        }),
      retryPostForAuthor: (repoId, pr, head, trunk, max) =>
        Effect.sync(() => {
          retried.push(`post ${repoId} #${pr} ${head}`);
          if (options.postRetried !== undefined) return options.postRetried;
          if (options.queued !== undefined && !options.queued.includes(pr))
            return "not queued" as const;
          const all = repoId === (options.reviewsOf ?? 501) ? (options.reviews ?? []) : [];
          const k = all.findLastIndex((r) => r.number === pr && r.headSha === head);
          const r = all[k];
          if (
            r === undefined ||
            !ReviewStatus.answersFor(r, trunk) ||
            r.postEnded !== "given_up" ||
            r.postDue === true ||
            Option.isSome(r.answeredBy)
          )
            return "changed" as const;
          if (r.attempts >= max) return "limit" as const;
          const { postEnded: _, ...owed } = r;
          all[k] = {
            ...owed,
            postDue: true,
            postRound: (r.postRound ?? 0) + 1,
            attempts: r.attempts + 1,
          };
          return "done" as const;
        }),
    }),
  );
  /** The read of a PR's status, over this world's stores, its objects and its billing. */
  const pullStatus = PullStatus.layer({ publicUrl: PUBLIC_URL }).pipe(
    Layer.provide(
      Layer.merge(queueLanes, gateLive({ publicUrl: PUBLIC_URL }).pipe(Layer.provide(stripe))),
    ),
  );
  const services = Layer.mergeAll(
    InstanceDefaults.layer(INSTANCE),
    modelProviders,
    Layer.succeed(
      ProviderHttp,
      providers?.client ?? HttpClient.make(() => Effect.die("no client")),
    ),
    stripe,
    Layer.effect(
      Billing,
      Effect.map(Billing, (s) => counted(s, "billing", store)),
    ),
    Layer.effect(
      StripeLedger,
      Effect.map(StripeLedger, (s) => counted((options.ledger ?? ((l) => l))(s), "ledger", store)),
    ),
    Layer.effect(
      Settings,
      Effect.map(Settings, (s) => counted(wrapSettings(s), "settings", store)),
    ),
    Layer.effect(
      Workspaces,
      Effect.map(Workspaces, (s) => counted(s, "workspaces", store)),
    ),
    (options.owners ?? Owners.layer).pipe(
      Layer.provideMerge(options.access ?? GitHubAccess.layer),
      // A port that builds its own `GitHubAccess` finds the world's kept tokens too.
      Layer.provideMerge(installationTokens),
    ),
    queueLanes,
    pullStatus,
    Layer.succeed(
      QueueWake,
      QueueWake.of({
        relabeled: (id, r, prs) =>
          Effect.sync(() => {
            for (const n of prs) woken.push(`${id} ${r.name.toString()} (${r.repoId}) #${n}`);
          }),
      }),
    ),
  );
  const routes = Layer.mergeAll(HttpApiBuilder.layer(RoutesApi), Guards).pipe(
    Layer.provide(mounted("0.1.0", Layer.mergeAll(own, others), options.v1Budget)),
    Layer.provide(services),
    Layer.provide(platform),
  );
  /** Answers `request` as the Worker would. */
  const fetch = (request: Request) =>
    Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(routes as Layer.Layer<never, never, never>);
      const response = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(request),
        ),
        Effect.scoped,
      );
      const web = HttpServerResponse.toWeb(response);
      const answer: Answer = {
        status: web.status,
        headers: Object.fromEntries(
          [...web.headers.entries()].filter(([k]) => k.toLowerCase() !== "set-cookie"),
        ),
        cookies: web.headers.getSetCookie(),
        text: yield* Effect.promise(() => web.text()),
      };
      return answer;
    }).pipe(Effect.scoped);
  /** As the world's `run`, the seeded branches MergeLoop made recorded in its ledger first. */
  const run: typeof w.run = (self) =>
    w.run(
      Effect.andThen(
        Effect.flatMap(Pushes, (pushes) =>
          Effect.forEach(repo.made, ([branch, sha]) =>
            pushes.record(1, Option.getOrThrow(RepoName.parse("o/r")), branch, sha, 0),
          ),
        ).pipe(Effect.orDie),
        self,
      ),
    );
  return {
    ...w,
    run,
    asked,
    fetch,
    repo,
    stripe: stripeApi,
    woken,
    store,
    retried,
    providers,
    vaultCalls,
    cut,
    lanes,
    pullStatus,
  };
};

/** A request to the app at `path`. */
export const req = (
  method: string,
  path: string,
  init: { readonly headers?: Record<string, string>; readonly body?: string } = {},
) =>
  new Request(`http://localhost:8080${path}`, {
    method,
    headers: init.headers ?? {},
    ...(init.body === undefined ? {} : { body: init.body }),
  });

let ids = 0;

/** A `tools/call` of `name` with `args`, as `Authorization: Bearer <token>`. */
export const toolCall = (name: string, args: unknown, token: string) =>
  req("POST", "/mcp", {
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++ids,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });

/** A caller, for a port's own tests. */
export const asCaller = <A, E, R>(caller: Caller, self: Effect.Effect<A, E, R>) =>
  Effect.provideService(self, CurrentCaller, caller);
