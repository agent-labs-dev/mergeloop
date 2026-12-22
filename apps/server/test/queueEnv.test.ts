// The queue's world as a repository's object provides it (`QueueEnv.ts`): each seam real, an
// honest "off" where it gates nothing, or a refusal where the Rust would check before it acts and
// this deployment cannot. Never a pass. GitHub is the App's, read fresh; webhooks counted on only
// where GitHub delivers them.

import { generateKeyPairSync } from "node:crypto";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { forQueue, QueueBilling } from "@mergeloop/billing";
import { type RepoConfig, RepoName, ReviewSettings } from "@mergeloop/core";
import { GitHub, GitHubFailed, RequestCount } from "@mergeloop/github";
import { InstanceDefaults, RUST_DEFAULTS } from "@mergeloop/handlers";
import {
  Analytics,
  Billing,
  Builders,
  defaultSettings,
  Loop,
  Prep,
  Queue,
  RepoStatus,
  ReviewGate,
  Sandbox,
  Workspace,
} from "@mergeloop/queue";
import type { RunCounts } from "@mergeloop/requester";
import * as Store from "@mergeloop/store";
import { Scope, SecretRowsError, Vault } from "@mergeloop/vault";
import { Billing as BillingStore, History, Settings, Workspaces } from "@mergeloop/workspace";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { devApp } from "../src/DevApi.ts";
import { failingGitHub, GITHUB_METHODS } from "../src/GitHubMethods.ts";
import {
  appGitHub,
  type BillingSetup,
  billingSetup,
  nodeIdKept,
  nodeIdOf,
  queueEnv,
  RECORD_HUNG,
  readApp,
  runCountsOf,
  webhooksOn,
} from "../src/QueueEnv.ts";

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
  /** The workspace subscribes. */
  readonly subscribed?: boolean;
  /** Its plan cannot be read. */
  readonly planDown?: boolean;
  /** Its billing store, for a test to read back; else one of its own. */
  readonly plans?: BillingStore["Service"];
  /** A read's record on the workspace's row never answers, or fails. */
  readonly record?: "hangs" | "fails";
  /** What history holds of each job's calls, by its key: none, unless given. */
  readonly calls?: Readonly<Record<string, { refusals: number; responses: number }>>;
}

/** The workspace's billing store, in memory: its subscription as `w.subscribed` says. */
const plansOf = (w: World) => {
  const seats = new Set<string>();
  const counts = new Map<string, number>();
  return {
    subscription: (installationId: number) =>
      w.planDown
        ? Effect.fail(new Store.StoreError({ message: "D1 is down" }))
        : Effect.sync(() => {
            asked.push(["subscription", installationId]);
            return w.subscribed
              ? Option.some({ status: "active", trialEnd: Option.none() })
              : Option.none();
          }),
    addSeat: (_: number, login: string) =>
      Effect.sync(() => {
        const had = seats.has(login);
        seats.add(login);
        return !had;
      }),
    countOnce: (_: number, kind: string, key: string, at: number) =>
      Effect.sync(() => {
        const k = `${kind} ${key}`;
        if (counts.has(k)) return false;
        counts.set(k, at);
        return true;
      }),
    uncount: (_: number, kind: string, key: string) =>
      Effect.sync(() => counts.delete(`${kind} ${key}`)),
    fairUseSince: (_: number, kind: string) =>
      Effect.sync(() => [...counts.keys()].filter((k) => k.startsWith(`${kind} `)).length),
  } as unknown as BillingStore["Service"];
};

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
      setRepoRead: (
        installationId: number,
        repoId: number,
        isPrivate: boolean,
        agent: ReadonlyArray<{ readonly task: string }>,
      ) =>
        Effect.andThen(
          Effect.sync(
            () =>
              void asked.push([
                "repoRead",
                installationId,
                repoId,
                isPrivate,
                agent.map((t) => t.task),
              ]),
          ),
          w.record === "hangs"
            ? Effect.never
            : w.record === "fails"
              ? Effect.fail(new Store.StoreError({ message: "D1 is busy" }))
              : Effect.void,
        ),
    } as unknown as Workspaces["Service"]),
    Layer.succeed(BillingStore, w.plans ?? plansOf(w)),
    // A job's record of its calls, as `w.calls` gives it: else none, and it counts as run.
    Layer.succeed(History, {
      calls: (_: number, jobKey: string) => Effect.succeed(Option.fromNullishOr(w.calls?.[jobKey])),
    } as unknown as History["Service"]),
    Layer.succeed(InstanceDefaults, RUST_DEFAULTS),
    FetchHttpClient.layer,
  );

/** The object's own stores, as `buildStore` makes them over its SQLite. */
const objectStores = Store.layer.pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

const env = (
  w: World = {},
  billing: BillingSetup = "off",
  sandbox?: Sandbox["Service"],
  reviews?: boolean,
) =>
  queueEnv(held, {
    github: failingGitHub(held.installationId, "no call expected"),
    webhooks: false,
    billing,
    publicUrl: "https://mergeloop.test",
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(reviews === undefined ? {} : { reviews }),
  }).pipe(Layer.provide(around(w)), Layer.provideMerge(objectStores));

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

/** A sandbox no test here starts a job on. */
const aSandbox = Sandbox.of({
  start: () => Effect.die("no job is started here"),
  cancel: () => Effect.void,
  ending: () => Effect.void,
});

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
      expect(refused._tag === "NotPorted" && refused.where).toBe("this deployment has no sandbox");
    }).pipe(Effect.provide(env())),
  );

  it.effect("startsJobsOnTheRunnersPortOverTheReposBillingAndStillRefusesTheReview", () => {
    const started: Array<string> = [];
    const port = (runs: RunCounts) =>
      Sandbox.of({
        start: (job) =>
          Effect.gen(function* () {
            started.push(job.id);
            yield* Effect.orDie(runs.counted(`run of ${job.id}`, false)) as Effect.Effect<void>;
            return undefined;
          }),
        cancel: () => Effect.void,
        ending: () => Effect.void,
      });
    // Billing on: the port's count is the repo's own, read back from its plans.
    const plans = plansOf({});
    const w: World = { plans };
    return Effect.gen(function* () {
      yield* (yield* Sandbox).start({ id: "j1" } as never);
      expect(started).toEqual(["j1"]);
      expect(yield* plans.fairUseSince(7, "job", 0)).toBe(1);
      const review = yield* Effect.result(
        (yield* ReviewGate).hold(
          repoWith(Option.some(true)),
          false,
          [[1 as never, "h", 0]],
          "main",
          NO_STEP,
          [],
        ),
      );
      expect(Result.isFailure(review) && (review.failure as { feature?: string }).feature).toBe(
        "review",
      );
    }).pipe(
      Effect.provide(
        queueEnv(held, {
          github: failingGitHub(7, "no call expected"),
          webhooks: false,
          billing: "on",
          publicUrl: "https://mergeloop.test",
          port,
        }).pipe(Layer.provide(around(w)), Layer.provideMerge(objectStores)),
      ),
    );
  });

  it.effect("startsJobsOnTheSandboxItIsGivenOnADevStack", () => {
    const started: Array<string> = [];
    const sandbox = Sandbox.of({
      start: (job) =>
        Effect.sync(() => {
          started.push(job.id);
          return undefined;
        }),
      cancel: () => Effect.void,
      ending: () => Effect.void,
    });
    return Effect.gen(function* () {
      yield* (yield* Sandbox).start({ id: "j1" } as never);
      expect(started).toEqual(["j1"]);
    }).pipe(
      Effect.provide(
        queueEnv(held, {
          github: failingGitHub(7, "no call expected"),
          webhooks: false,
          billing: "off",
          publicUrl: "https://mergeloop.test",
          sandbox,
        }).pipe(Layer.provide(around()), Layer.provide(objectStores)),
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

  it.effect("recordsWhatAReadSawOnTheRowOfTheRepoItHolds", () =>
    Effect.gen(function* () {
      asked.length = 0;
      yield* (yield* RepoStatus).setRepoRead(true, repoWith(Option.some(true)));
      yield* (yield* RepoStatus).setRepoRead(false, repoWith(Option.some(false)));
      expect(asked.filter((a) => a[0] === "repoRead")).toEqual([
        ["repoRead", 7, 42, true, ["rebase", "fix", "review"]],
        ["repoRead", 7, 42, false, ["rebase", "fix"]],
      ]);
    }).pipe(Effect.provide(env())),
  );

  /** A read's record, bounded as the queue bounds it, run until it ends: how it failed. */
  const recordOnce = Effect.gen(function* () {
    const record = yield* Effect.forkChild(
      (yield* RepoStatus)
        .setRepoRead(false, repoWith(Option.none()))
        .pipe(Effect.timeout(Loop.RECORD_READ_WITHIN), Effect.flip),
    );
    yield* Effect.yieldNow;
    return { atOnce: record.pollUnsafe() !== undefined, record };
  });

  it.effect("cutsAReadsRecordThatHungForTheRestOfItsAlarmAndTriesItAgainAtTheNext", () =>
    Effect.gen(function* () {
      asked.length = 0;
      const alarm = Effect.gen(function* () {
        const first = yield* recordOnce;
        expect(first.atOnce).toBe(false);
        yield* TestClock.adjust(Loop.RECORD_READ_WITHIN);
        expect((yield* Fiber.join(first.record))._tag).toBe("TimeoutError");
        // The reads after it: failed at once, the store not asked.
        for (let i = 0; i < 2; i++) {
          const later = yield* recordOnce;
          expect(later.atOnce, `${i}`).toBe(true);
          expect(yield* Fiber.join(later.record), `${i}`).toMatchObject({
            _tag: "StoreError",
            message: RECORD_HUNG,
          });
        }
      });
      // Each alarm builds the world again: the next asks the store again.
      yield* alarm.pipe(Effect.provide(env({ record: "hangs" })));
      yield* alarm.pipe(Effect.provide(env({ record: "hangs" })));
      expect(asked.filter((a) => a[0] === "repoRead").length).toBe(2);
    }),
  );

  it.effect("triesEachReadsRecordAgainAfterOneThatFailedWithoutHanging", () =>
    Effect.gen(function* () {
      asked.length = 0;
      for (let i = 0; i < 3; i++) {
        const r = yield* recordOnce;
        expect(r.atOnce, `${i}`).toBe(true);
        expect(yield* Fiber.join(r.record), `${i}`).toMatchObject({ message: "D1 is busy" });
      }
      expect(asked.filter((a) => a[0] === "repoRead").length).toBe(3);
    }).pipe(Effect.provide(env({ record: "fails" }))),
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

  // The deployment's reviews, as the review's switch with the runners gives them: off, the review
  // on is refused as not ported, as with no sandbox; on, the gate decides it, as with one.
  it.effect("refusesTheReviewWhereTheDeploymentRunsNoneAndDecidesItWhereItRunsThem", () =>
    Effect.gen(function* () {
      for (const [reviews, isRefused] of [
        [undefined, true],
        [false, true],
        [true, false],
      ] as const) {
        const r = yield* Effect.gen(function* () {
          return yield* Effect.result(
            (yield* ReviewGate)
              .hold(repoWith(Option.some(true)), false, [[1 as never, "h", 0]], "main", NO_STEP, [])
              .pipe(Effect.provideService(GitHub, failingGitHub(held.installationId, "none"))),
          );
        }).pipe(Effect.provide(env({}, "off", undefined, reviews)));
        expect(refused(r), `${reviews}`).toBe(isRefused);
      }
    }),
  );

  // With a sandbox, a repo with the review on is held for the review the gate starts, in the
  // object's own store once the step commits; it reads GitHub as the step does, each call the
  // step's own, counted.
  it.effect("holdsARepoWithTheReviewOnForItsReviewWhereThereIsASandbox", () =>
    Effect.gen(function* () {
      const rows: Array<Effect.Effect<void, Store.StoreError>> = [];
      const calls: Array<string> = [];
      const stepsGitHub = GitHub.of({
        ...failingGitHub(held.installationId, "not the step's"),
        diffId: () =>
          Effect.sync(() => {
            calls.push("diffId");
            return Option.none();
          }),
      });
      const held1 = yield* Effect.result(
        (yield* ReviewGate)
          .hold(
            repoWith(Option.some(true)),
            false,
            [[1 as never, "h", 0]],
            "main",
            {
              decide: () => true,
              record: () => {},
              writeRows: (_, w) => void rows.push(w),
              afterCommit: () => {},
            },
            [],
          )
          .pipe(Effect.provideService(GitHub, stepsGitHub)),
      );
      expect(held1).toEqual(Result.succeed(Option.some({ kind: "reviewing" })));
      expect(calls).toEqual(["diffId"]);
      const store = yield* Store.ReviewStore;
      expect(yield* store.latestReview(1 as never)).toEqual(Option.none());
      for (const w of rows) yield* w;
      const r = yield* store.latestReview(1 as never);
      expect(Option.map(r, (x) => [x.headSha, x.status])).toEqual(Option.some(["h", "pending"]));
    }).pipe(Effect.provide(env({}, "off", aSandbox))),
  );

  // The settings the gate decides on keep every override: the workspace's saved ones, and the
  // repo's on the model key's path. Threads left open hold only where resolving them is required.
  for (const [name, w, repo] of [
    [
      "keepsTheWorkspacesSavedReviewSettings",
      { review: { ...ReviewSettings.DEFAULT_SETTINGS, enabled: true, require_resolved: false } },
      ReviewSettings.NO_OVERRIDES,
    ],
    [
      "keepsTheReposOverridesOnTheModelKeysPath",
      { modelKey: true },
      { ...ReviewSettings.NO_OVERRIDES, require_resolved: Option.some(false) },
    ],
  ] as const) {
    it.effect(name, () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        yield* store.startReview(1 as never, "h", "main", Option.none(), Option.none(), 1);
        const c = Option.getOrThrow(yield* store.claimReview(600_000, 2));
        yield* store.finishReview(
          c.id,
          c.claim,
          {
            status: "approved",
            error: Option.none(),
            refused: false,
            ranOut: Option.none(),
            summary: "s",
            findings: [],
            asked: [],
          },
          3,
        );
        const answer = yield* (yield* ReviewGate)
          .hold(
            { ...defaultSettings(), review: repo },
            false,
            [[1 as never, "h", 2]],
            "main",
            NO_STEP,
            [],
          )
          .pipe(Effect.provideService(GitHub, failingGitHub(held.installationId, "none")));
        expect(answer).toEqual(Option.none());
      }).pipe(Effect.provide(env(w, "off", aSandbox))),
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
  const KEY = { repo: "o/r", pr: 1, enqueue: "enqueue 1" };

  it.effect("checksThePlanWhereAllOfStripesBindingsAreSet", () => {
    const store = plansOf({});
    return Effect.gen(function* () {
      const billing = yield* Billing;
      // A private repo of a workspace with no subscription: held, told where to subscribe.
      const held = yield* billing.gate(true);
      expect(Option.map(held, (h) => h.reason.kind)).toEqual(Option.some("no_subscription"));
      expect(Option.getOrThrow(held).comment).toContain("https://mergeloop.test/o/settings");
      // A public one is free within the hour: an enqueue told twice counts once.
      expect(yield* billing.gate(false)).toEqual(Option.none());
      yield* billing.queued(false, ["ada"], KEY);
      yield* billing.queued(false, ["ada"], KEY);
      yield* billing.jobStarted(false, "node/main/1/1/0");
      yield* billing.jobStarted(false, "node/main/1/1/0");
      expect([
        yield* store.fairUseSince(7, "pr", 0),
        yield* store.fairUseSince(7, "job", 0),
      ]).toEqual([1, 1]);
    }).pipe(Effect.provide(env({ plans: store }, "on")));
  });

  it.effect("takesBackARunTheRunnerRefusedOutOfThePlansStore", () => {
    const store = plansOf({});
    return Effect.gen(function* () {
      const billing = yield* Billing;
      yield* billing.jobStarted(false, "node/main/1/1/0 q/1/1/0");
      expect(yield* store.fairUseSince(7, "job", 0)).toBe(1);
      yield* billing.jobRefused(false, "node/main/1/1/0 q/1/1/0");
      expect(yield* store.fairUseSince(7, "job", 0)).toBe(0);
    }).pipe(Effect.provide(env({ plans: store }, "on")));
  });

  it.effect("takesBackAJobItsRecordSaysWasNotRunAndKeepsOneItSaysRan", () => {
    const store = plansOf({});
    return Effect.gen(function* () {
      const billing = yield* Billing;
      for (const job of ["refused", "answered", "unrecorded"]) {
        yield* billing.jobStarted(false, job);
        yield* billing.jobEnded(false, job);
      }
      // Only the job whose record shows a refusal and no answer is taken back.
      expect(yield* store.fairUseSince(7, "job", 0)).toBe(2);
    }).pipe(
      Effect.provide(
        env(
          {
            plans: store,
            calls: {
              refused: { refusals: 1, responses: 0 },
              answered: { refusals: 1, responses: 2 },
            },
          },
          "on",
        ),
      ),
    );
  });

  it.effect("passesAPayingWorkspace", () =>
    Effect.gen(function* () {
      expect(yield* (yield* Billing).gate(true)).toEqual(Option.none());
    }).pipe(Effect.provide(env({ subscribed: true }, "on"))),
  );

  it.effect("saysAPlanItCannotReadIsUnavailableNeverAnAnswer", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip((yield* Billing).gate(true));
      expect(failed).toMatchObject({ _tag: "BillingUnavailable" });
      expect(failed.message).toBe("the workspace's plan could not be read: D1 is down");
    }).pipe(Effect.provide(env({ planDown: true }, "on"))),
  );

  it.effect("refusesLoudlyWhereStripesBindingsAreSetWrong", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip((yield* Billing).gate(true));
      expect(refused).toMatchObject({ _tag: "NotPorted", feature: "billing" });
      expect(refused.message).toContain("MERGELOOP_STRIPE_SECRET_KEY");
      // Public repos too: nothing passes a deployment whose billing is set wrong.
      expect(yield* Effect.flip((yield* Billing).gate(false))).toMatchObject({ _tag: "NotPorted" });
    }).pipe(Effect.provide(env({}, "set wrong"))),
  );

  const setupWith = (env: Record<string, string>) =>
    billingSetup.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

  it.effect("readsTheSetupFromStripesBindings", () =>
    Effect.gen(function* () {
      const all = {
        MERGELOOP_STRIPE_SECRET_KEY: "sk",
        MERGELOOP_STRIPE_WEBHOOK_SECRET: "wh",
        MERGELOOP_STRIPE_PRICE: "p",
      };
      expect(yield* setupWith({})).toBe("off");
      expect(yield* setupWith(all)).toBe("on");
      // Some but not all: the deployment's billing is set wrong, never off.
      expect(yield* setupWith({ MERGELOOP_STRIPE_SECRET_KEY: "sk" })).toBe("set wrong");
      expect(yield* setupWith({ ...all, MERGELOOP_STRIPE_PRICE: "" })).toBe("set wrong");
    }),
  );

  it.effect("holdsNothingWhereItDoesNot", () =>
    Effect.gen(function* () {
      expect(yield* (yield* Billing).gate(true)).toEqual(Option.none());
    }).pipe(Effect.provide(env({}, "off"))),
  );

  it.effect("satisfiesTheQueuesSeamAsTheQueueDefinesIt", () =>
    Effect.gen(function* () {
      // Checked by the compiler, with no cast: `forQueue` is the queue's `Billing` seam.
      const seam: Billing["Service"] = forQueue(
        QueueBilling.of({
          gate: () => Effect.succeedNone,
          queued: () => Effect.void,
          jobStarted: () => Effect.void,
          jobEnded: () => Effect.void,
          jobRefused: () => Effect.void,
        }),
        { installationId: 7, account: "o" },
      );
      expect(yield* seam.gate(true)).toEqual(Option.none());
    }),
  );
});

// The adapter's runs reported to the same billing the queue's gate reads: each by its run's key.
describe("the adapter's runs", () => {
  it.effect("countsEachRunAndTakesItBackByItsKeyAndWhyInTheQueuesBilling", () =>
    Effect.gen(function* () {
      const told: Array<string> = [];
      const runs = runCountsOf({
        gate: () => Effect.succeedNone,
        queued: () => Effect.void,
        jobStarted: (isPrivate, run) =>
          Effect.sync(() => void told.push(`counted ${run} ${isPrivate}`)),
        jobEnded: (isPrivate, run) =>
          Effect.sync(() => void told.push(`not run ${run} ${isPrivate}`)),
        jobRefused: (isPrivate, run) =>
          Effect.sync(() => void told.push(`refused ${run} ${isPrivate}`)),
      });
      const run = "R/main/1/1/0 q/1/1/0";
      for (const isPrivate of [false, true]) {
        yield* runs.counted(run, isPrivate);
        yield* runs.takenBack(run, isPrivate, "not run");
        yield* runs.takenBack(run, isPrivate, "refused");
        // Never held by the runner: nothing ran, so its count goes as a refused run's does.
        yield* runs.takenBack(run, isPrivate, "not held");
      }
      expect(told).toEqual([
        `counted ${run} false`,
        `not run ${run} false`,
        `refused ${run} false`,
        `refused ${run} false`,
        `counted ${run} true`,
        `not run ${run} true`,
        `refused ${run} true`,
        `refused ${run} true`,
      ]);
    }),
  );
});

// What gates nothing: the queue goes on as the Rust does with the feature off.
describe("the seams that gate nothing", () => {
  it.effect("areOff", () =>
    Effect.gen(function* () {
      const prep = yield* Prep;
      // Off, it reads nothing: what its type allows it to read is not provided here.
      const holds = prep.hold({} as never) as Effect.Effect<Option.Option<unknown>>;
      expect(yield* holds).toEqual(Option.none());
      const takes = prep.takesAgentWork(
        {} as never,
        1 as never,
        "h",
        false,
      ) as Effect.Effect<boolean>;
      expect(yield* takes).toBe(false);
      const runs = prep.beside({} as never) as Effect.Effect<boolean>;
      expect(yield* runs, "no job runs beside the lane").toBe(false);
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
            queueEnv(held, {
              github: counting,
              webhooks: false,
              billing: "off",
              publicUrl: "https://mergeloop.test",
            }).pipe(Layer.provide(around())),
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

describe("a repository's node id, as the App reads it", () => {
  it.effect("is GitHub's REST record's node_id, read by the repository's id, else it fails", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const apiOf = (json: unknown) =>
        ({
          rest: (method: string, path: string) =>
            Effect.sync(() => {
              asked.push(`${method} ${path}`);
              return json;
            }),
        }) as never;
      expect(yield* nodeIdOf(apiOf({ id: 42, node_id: "R_kgDOfake" }), 42)).toBe("R_kgDOfake");
      expect(asked).toEqual(["GET /repositories/42"]);
      // Another repository's record, or one without a node id, is no answer.
      for (const json of [
        { id: 99, node_id: "R_other" },
        { node_id: "R_kgDOfake" },
        { id: 42 },
        { id: 42, node_id: "" },
        { id: 42, node_id: 7 },
        null,
      ])
        expect((yield* Effect.flip(nodeIdOf(apiOf(json), 42)))._tag).toBe("GitHubFailed");
    }),
  );

  it.effect("is read once while it is kept, and a failed read is read again", () =>
    Effect.gen(function* () {
      const known = new Map<number, string>();
      let reads = 0;
      const read = Effect.suspend(() => {
        reads += 1;
        return reads === 1 ? Effect.fail("down" as const) : Effect.succeed("R_kgDOfake");
      });
      expect(yield* Effect.flip(nodeIdKept(known, 42, read))).toBe("down");
      expect(yield* nodeIdKept(known, 42, read)).toBe("R_kgDOfake");
      expect(yield* nodeIdKept(known, 42, read)).toBe("R_kgDOfake");
      expect(reads).toBe(2);
      // Another repository's is its own.
      expect(yield* nodeIdKept(known, 43, Effect.succeed("R_other"))).toBe("R_other");
      expect(known).toEqual(
        new Map([
          [42, "R_kgDOfake"],
          [43, "R_other"],
        ]),
      );
    }),
  );
});
