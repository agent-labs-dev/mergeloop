// The queue's world as a repository's object provides it (`QueueEnv.ts`): each seam real, an
// honest "off" where it gates nothing, or a refusal where the Rust would check before it acts and
// this deployment cannot. Never a pass. GitHub is the App's, read fresh; webhooks counted on only
// where GitHub delivers them.
import { generateKeyPairSync } from "node:crypto";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type RepoConfig, RepoName, ReviewSettings } from "@mergeloop/core";
import { GitHub, GitHubFailed, RequestCount } from "@mergeloop/github";
import { InstanceDefaults, RUST_DEFAULTS } from "@mergeloop/handlers";
import {
  Analytics,
  Billing,
  Builders,
  defaultSettings,
  Flakes,
  Prep,
  Queue,
  RepoStatus,
  ReviewGate,
  Sandbox,
  Workspace,
} from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import { Scope, SecretRowsError, Vault } from "@mergeloop/vault";
import { Settings, Workspaces } from "@mergeloop/workspace";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { devApp } from "../src/DevApi.ts";
import { failingGitHub, GITHUB_METHODS } from "../src/GitHubMethods.ts";
import { appGitHub, billingOn, queueEnv, readApp, webhooksOn } from "../src/QueueEnv.ts";

const held = {
  repo: Option.getOrThrow(RepoName.parse("o/r")),
  repoId: 42,
  installationId: 7,
};

/** What the seams were asked, in order. */
const asked: Array<ReadonlyArray<unknown>> = [];

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

interface World {
  /** The App as the vault holds it, none, or a vault that fails. */
  readonly app?: string | "fails";
  /** The workspace's saved review settings, if it saved any. */
  readonly review?: ReviewSettings.ReviewSettings;
  /** Whether the workspace holds a key for the review's model. */
  readonly modelKey?: boolean;
  /** The workspace's settings cannot be read. */
  readonly settingsDown?: boolean;
  /** The workspace's model keys cannot be read. */
  readonly keysDown?: boolean;
}

/** The world around the object: the vault, the workspace's stores. */
const around = (w: World = {}) =>
  Layer.mergeAll(
    Layer.succeed(Vault, {
      get: (scope: unknown, name: string) =>
        Effect.suspend(() => {
          asked.push(["vault.get", Scope.key(scope as never), name]);
          if (w.app === "fails") return Effect.fail(new SecretRowsError({ message: "D1 is down" }));
          return Effect.succeed(
            w.app === undefined ? Option.none() : Option.some({ value: Redacted.make(w.app) }),
          );
        }),
      hasModelKey: (scope: unknown, provider: string) =>
        w.keysDown
          ? Effect.fail(new SecretRowsError({ message: "D1 is busy" }))
          : Effect.sync(() => {
              asked.push(["hasModelKey", Scope.key(scope as never), provider]);
              return w.modelKey ?? false;
            }),
    } as unknown as Vault["Service"]),
    Layer.succeed(Settings, {
      get: (installationId: number, kind: string) =>
        w.settingsDown
          ? Effect.fail(new Store.StoreError({ message: "D1 is down" }))
          : Effect.sync(() => {
              asked.push(["settings.get", installationId, kind]);
              return Option.fromNullishOr(w.review);
            }),
      inherited: (installationId: number, instance: unknown) =>
        Effect.sync(() => {
          asked.push(["inherited", installationId, instance === RUST_DEFAULTS]);
          return RUST_DEFAULTS;
        }),
    } as unknown as Settings["Service"]),
    Layer.succeed(Workspaces, {
      setConfigError: (installationId: number, repoId: number, error: Option.Option<string>) =>
        Effect.sync(() => void asked.push(["configError", installationId, repoId, error])),
    } as unknown as Workspaces["Service"]),
    Layer.succeed(InstanceDefaults, RUST_DEFAULTS),
    FetchHttpClient.layer,
  );

const env = (w: World = {}, billing = false) =>
  queueEnv(held, {
    github: failingGitHub(held.installationId, "no call expected"),
    webhooks: false,
    billing,
  }).pipe(Layer.provide(around(w)));

/** A repo's settings, its review overrides as given. */
const repoWith = (enabled: Option.Option<boolean>): RepoConfig.RepoSettings => ({
  ...defaultSettings(),
  review: { ...ReviewSettings.NO_OVERRIDES, enabled },
});

const reviewOf = (w: World, repo: RepoConfig.RepoSettings) =>
  Effect.gen(function* () {
    return yield* Effect.result(
      (yield* ReviewGate).hold(repo, false, [[1 as never, "h", 0]], "main", NO_STEP, []),
    );
  }).pipe(Effect.provide(env(w)));

/** A step that keeps nothing the gate writes. */
const NO_STEP = {
  decide: () => true,
  record: () => {},
  writeRows: () => {},
  afterCommit: () => {},
  rowsPending: () => false,
  decided: new Map(),
};

const saved = (enabled: boolean) => ({ ...ReviewSettings.DEFAULT_SETTINGS, enabled });

describe("the queue's world in a repository's object", () => {
  it("countsWebhooksOnOnlyWhereGitHubDeliversThem", () => {
    expect(webhooksOn(true, "https://m.example", false)).toBe(true);
    expect(webhooksOn(true, "http://localhost:8080", true)).toBe(true);
    // Production on http: GitHub delivers nothing there.
    expect(webhooksOn(true, "http://m.example", false)).toBe(false);
    expect(webhooksOn(false, "https://m.example", false)).toBe(false);
    expect(webhooksOn(false, "http://localhost:8080", true)).toBe(false);
  });

  it.effect("refusesEveryJobAsNotPorted", () =>
    Effect.gen(function* () {
      const sandbox = yield* Sandbox;
      const refused = yield* Effect.flip(sandbox.start({} as never));
      expect(refused._tag).toBe("NotPorted");
      expect(refused._tag === "NotPorted" && refused.feature).toBe("sandbox");
    }).pipe(Effect.provide(env())),
  );

  it.effect("startsJobsOnTheSandboxItIsGivenOnADevStack", () => {
    const started: Array<string> = [];
    const sandbox = Sandbox.of({
      start: (job) => Effect.sync(() => void started.push(job.id)),
    });
    return Effect.gen(function* () {
      yield* (yield* Sandbox).start({ id: "j1" } as never);
      expect(started).toEqual(["j1"]);
    }).pipe(
      Effect.provide(
        queueEnv(held, {
          github: failingGitHub(7, "no call expected"),
          webhooks: false,
          billing: false,
          sandbox,
        }).pipe(Layer.provide(around())),
      ),
    );
  });

  it.effect("readsTheWorkspacesSettingsAndWritesTheReposStatusForTheRepoItHolds", () =>
    Effect.gen(function* () {
      asked.length = 0;
      yield* (yield* Workspace).inherited;
      yield* (yield* RepoStatus).setConfigError(Option.some("bad yaml"));
      expect(asked).toEqual([
        ["inherited", 7, true],
        ["configError", 7, 42, Option.some("bad yaml")],
      ]);
    }).pipe(Effect.provide(env())),
  );

  it.effect("givesTheQueueTheGitHubItIsHanded", () =>
    Effect.gen(function* () {
      const gh = yield* GitHub;
      const failed = yield* Effect.flip(gh.pullRequest(held.repo, 1 as never));
      expect(failed).toMatchObject({ _tag: "GitHubFailed", reason: "no call expected" });
    }).pipe(Effect.provide(env())),
  );
});

// The Rust's `read_repo`: the workspace's saved review settings with the repo's over them; on by
// default, but where the workspace never chose and the repo does not say, only with a key for the
// review's model. Where it is on, this deployment cannot run it: the unit leaves, said why.
describe("the review gate", () => {
  const refused = (r: Result.Result<unknown, unknown>) =>
    Result.isFailure(r) && (r.failure as { _tag: string; feature?: string }).feature === "review";

  const CASES: ReadonlyArray<[string, World, Option.Option<boolean>, "refuses" | "passes"]> = [
    ["neverChoseNoRepoSayNoModelKey", {}, Option.none(), "passes"],
    ["neverChoseNoRepoSayAModelKey", { modelKey: true }, Option.none(), "refuses"],
    ["savedOn", { review: saved(true) }, Option.none(), "refuses"],
    ["savedOff", { review: saved(false), modelKey: true }, Option.none(), "passes"],
    ["savedOnTheRepoSaysOff", { review: saved(true) }, Option.some(false), "passes"],
    ["savedOffTheRepoSaysOn", { review: saved(false) }, Option.some(true), "refuses"],
    ["neverChoseTheRepoSaysOnNoKey", {}, Option.some(true), "refuses"],
    ["neverChoseTheRepoSaysOffAKey", { modelKey: true }, Option.some(false), "passes"],
  ];
  for (const [name, w, repo, expected] of CASES) {
    it.effect(name, () =>
      Effect.gen(function* () {
        const r = yield* reviewOf(w, repoWith(repo));
        if (expected === "refuses") expect(refused(r)).toBe(true);
        else expect(r).toEqual(Result.succeed(Option.none()));
      }),
    );
  }

  // Unread settings are no refusal: the step waits, as for a plan that cannot be read.
  it.effect("aReviewWhoseSettingsCannotBeReadIsUnavailable", () =>
    Effect.gen(function* () {
      const r = yield* reviewOf({ settingsDown: true }, repoWith(Option.none()));
      expect(Result.isFailure(r) && r.failure._tag).toBe("ReviewUnavailable");
    }),
  );

  // A key that cannot be read says why: the step's failure names its cause.
  it.effect("aReviewWhoseModelKeyCannotBeReadSaysWhy", () =>
    Effect.gen(function* () {
      const r = yield* reviewOf({ keysDown: true }, repoWith(Option.none()));
      expect(Result.isFailure(r) && r.failure._tag).toBe("ReviewUnavailable");
      expect(Result.isFailure(r) && r.failure.message).toContain("D1 is busy");
    }),
  );

  it.effect("asksForTheKeyOfTheReviewsModelInTheReposWorkspace", () =>
    Effect.gen(function* () {
      asked.length = 0;
      const repo = repoWith(Option.none());
      // The review's own model, not the default's.
      const openai: RepoConfig.RepoSettings = {
        ...repo,
        agent: {
          ...repo.agent,
          provider: "anthropic",
          overrides: {
            ...repo.agent.overrides,
            review: Option.some({ provider: "openai", model: "m" }),
          },
        },
      };
      yield* reviewOf({ modelKey: true }, openai);
      expect(asked).toEqual([
        ["settings.get", 7, "review"],
        ["hasModelKey", "installation:7", "openai"],
      ]);
    }),
  );
});

describe("the billing gate", () => {
  it.effect("refusesWhereTheDeploymentBills", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip((yield* Billing).gate(true));
      expect(refused).toMatchObject({ _tag: "NotPorted", feature: "billing" });
    }).pipe(Effect.provide(env({}, true))),
  );

  const billsWith = (env: Record<string, string>) =>
    billingOn.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

  it.effect("billsWhereStripesBindingsAreSetAndWhereTheyCannotBeRead", () =>
    Effect.gen(function* () {
      const all = {
        MERGELOOP_STRIPE_SECRET_KEY: "sk",
        MERGELOOP_STRIPE_WEBHOOK_SECRET: "wh",
        MERGELOOP_STRIPE_PRICE: "p",
      };
      expect(yield* billsWith({})).toBe(false);
      expect(yield* billsWith(all)).toBe(true);
      // Some but not all: the deployment's billing is broken, so it counts as on.
      expect(yield* billsWith({ MERGELOOP_STRIPE_SECRET_KEY: "sk" })).toBe(true);
    }),
  );

  it.effect("holdsNothingWhereItDoesNot", () =>
    Effect.gen(function* () {
      expect(yield* (yield* Billing).gate(true)).toEqual(Option.none());
    }).pipe(Effect.provide(env({}, false))),
  );
});

// What gates nothing: the queue goes on as the Rust does with the feature off.
describe("the seams that gate nothing", () => {
  it.effect("areOff", () =>
    Effect.gen(function* () {
      expect(yield* (yield* Prep).hold(1 as never, "h")).toEqual(Option.none());
      expect(yield* (yield* Prep).takesAgentWork(1 as never, "h")).toBe(false);
      expect(yield* (yield* Flakes).notes(1 as never)).toEqual(Option.none());
      const summary = { title: "t" } as never;
      expect(yield* (yield* Builders).summary(1 as never, summary)).toBe(summary);
      yield* (yield* Analytics).queueEvent(1 as never, "k");
    }).pipe(Effect.provide(env())),
  );
});

// The App is read from the vault each time it is asked for: a failure is said, never taken as "no
// App", and never kept.
describe("the App's GitHub", () => {
  const read = (w: World) => Effect.result(readApp).pipe(Effect.provide(around(w)));

  it.effect("isNoneBeforeAnAppExists", () =>
    Effect.gen(function* () {
      const r = yield* read({});
      expect(r).toEqual(Result.fail(expect.objectContaining({ reason: "no GitHub App yet" })));
    }),
  );

  it.effect("saysTheVaultFailedRatherThanThatThereIsNoApp", () =>
    Effect.gen(function* () {
      const r = yield* read({ app: "fails" });
      expect(Result.isFailure(r) && r.failure.reason).toMatch(/^could not read the GitHub App/);
      expect(Result.isFailure(r) && r.failure.reason).toContain("D1 is down");
    }),
  );

  it.effect("readsTheInstancesAppFromTheVault", () =>
    Effect.gen(function* () {
      asked.length = 0;
      const app = yield* readApp.pipe(
        Effect.provide(around({ app: JSON.stringify({ ...devApp("hush"), pem }) })),
      );
      expect(asked).toEqual([["vault.get", "instance", "github-app"]]);
      expect(app.creds.id).toBe(devApp("hush").id);
      expect(app.webhookSecret).toBe(true);
    }),
  );

  it.effect("countsNoWebhookSecretWithAnAppThatHasNone", () =>
    Effect.gen(function* () {
      const app = yield* readApp.pipe(
        Effect.provide(around({ app: JSON.stringify({ ...devApp(""), pem }) })),
      );
      expect(app.webhookSecret).toBe(false);
    }),
  );

  it.effect("isUnavailableWhenTheAppsKeyDoesNotImport", () =>
    Effect.gen(function* () {
      const app = yield* readApp.pipe(
        Effect.provide(around({ app: JSON.stringify({ ...devApp("hush"), pem: "not a key" }) })),
      );
      const r = yield* Effect.result(Effect.scoped(appGitHub(app, 7)));
      expect(r).toEqual(
        Result.fail(expect.objectContaining({ reason: "the GitHub App's key does not import" })),
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("actsAsTheAppsInstallation", () => {
    // What reaches GitHub: the App's token for installation 7, signed as the App.
    const sent: Array<{ url: string; iss: unknown }> = [];
    const github = HttpClient.make((request) =>
      Effect.sync(() => {
        const jwt = (request.headers.authorization ?? "").replace(/^Bearer /, "");
        const payload = jwt.split(".")[1];
        const iss =
          payload === undefined
            ? undefined
            : JSON.parse(Buffer.from(payload, "base64url").toString()).iss;
        sent.push({ url: request.url, iss });
        return HttpClientResponse.fromWeb(request, new Response("{}", { status: 401 }));
      }),
    );
    return Effect.gen(function* () {
      const app = yield* readApp.pipe(
        Effect.provide(around({ app: JSON.stringify({ ...devApp("hush"), pem }) })),
      );
      const gh = yield* Effect.scoped(appGitHub(app, 7));
      expect(gh.installationId).toBe(7);
      yield* Effect.result(gh.pullRequest(held.repo, 1 as never));
      expect(sent[0]?.url).toBe("https://api.github.com/app/installations/7/access_tokens");
      expect(String(sent[0]?.iss)).toBe(String(app.creds.id));
    }).pipe(Effect.provide(Layer.succeed(HttpClient.HttpClient, github)));
  });
});

// A GitHub that fails every call, typed, with why: each of its methods its own property, so the
// queue's count of calls (`Queue.layer`, which copies them) keeps every one.
describe("a GitHub that fails every call", () => {
  it("hasEveryMethodAsItsOwn", () => {
    const gh = failingGitHub(7, "why");
    expect(Object.keys(gh).sort()).toEqual(["installationId", ...GITHUB_METHODS].sort());
  });

  it.effect("failsTheQueuesStepsTypedNeverWithADefect", () =>
    Effect.gen(function* () {
      const queue = yield* Queue;
      yield* queue.wake;
      yield* Effect.exit(queue.runDue);
      yield* TestClock.adjust("2 minutes");
      const r = yield* Effect.exit(queue.runDue);
      // The tick asked GitHub, was refused, and said so as a failure of GitHub's: no defect.
      expect(yield* queue.calls).toBeGreaterThan(0);
      expect(r._tag === "Failure" && Cause.hasDies(r.cause)).toBe(false);
    }).pipe(
      Effect.provide(
        Queue.layer(held.repo).pipe(
          Layer.provide(env()),
          Layer.provideMerge(
            Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
              Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
            ),
          ),
        ),
      ),
    ),
  );
});

// The platform counts HTTP requests, not the queue's calls: a page, a retry or a token mint is
// one more. The object caps an alarm's requests with `RequestCount`, which the GitHub client
// reads at each request from the calling fiber (`@mergeloop/github`'s `countOne`): it must reach
// through the queue to the calls its steps make.
describe("an alarm's cap on requests to GitHub", () => {
  it.effect("reachesEveryCallTheQueueMakes", () => {
    const seen: Array<number | undefined> = [];
    const counting = {
      ...failingGitHub(7, "after the count"),
      configFile: () =>
        RequestCount.use((c) => {
          seen.push(c.limit);
          return Effect.fail(new GitHubFailed({ reason: "after the count" }));
        }),
    } as unknown as GitHub["Service"];
    return Effect.gen(function* () {
      const queue = yield* Layer.build(
        Queue.layer(held.repo).pipe(
          Layer.provide(
            queueEnv(held, { github: counting, webhooks: false, billing: false }).pipe(
              Layer.provide(around()),
            ),
          ),
          Layer.provideMerge(
            Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
              Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
            ),
          ),
        ),
      ).pipe(Effect.map((ctx) => Context.get(ctx, Queue)));
      yield* queue.wake;
      for (let i = 0; i < 3; i++) {
        yield* Effect.exit(
          queue.runDue.pipe(Effect.provideService(RequestCount, { count: 0, limit: 7 })),
        );
        yield* TestClock.adjust("2 minutes");
      }
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set([7]));
    }).pipe(Effect.scoped);
  });
});
