// The review's switch as a repository's object reads it (`RepoQueue.ts`): one value, read once for
// the activation, lets the queue's gate start reviews and gives the alarm the review's wake; on only
// where the review's switch and the sandbox's are on and the runners are bound. With it on, the
// alarm's wake runs a review the gate started, over the App's clients and the runners' port.
import { generateKeyPairSync } from "node:crypto";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber, RepoConfig, RepoName, Review } from "@mergeloop/core";
import { RUST_DEFAULTS } from "@mergeloop/handlers";
import {
  keptOf,
  LEASE_MS,
  POST_RETRY_MS,
  RETRY_AFTER_MS,
  type reviewDeliveriesOf,
} from "@mergeloop/review";
import * as Store from "@mergeloop/store";
import { apiKeySecret, SecretRows, Vault, Scope as VaultScope } from "@mergeloop/vault";
import { DoorMessage } from "@mergeloop/webhooks";
import {
  Billing as BillingStore,
  History,
  Projection,
  Settings,
  Workspaces,
} from "@mergeloop/workspace";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { HEAD, makeWorld } from "../../../packages/review/test/support/world.ts";
import { ALARM_FLOOR_MS } from "../src/Hosted.ts";
import { REVIEW_REQUESTS_PER_ALARM } from "../src/LiveReviewWake.ts";
import type { AppNow } from "../src/QueueEnv.ts";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

const fixture = vi.hoisted(() => ({
  construct: undefined as unknown,
  store: undefined as unknown,
  sql: undefined as unknown,
  app: undefined as unknown,
  alarm: null as number | null,
  runners: undefined as unknown,
  /** What each alarm gave the queue: whether its gate runs reviews. */
  given: [] as Array<{ readonly reviews: boolean }>,
  /** Each review wake the alarm ran, by its repo. */
  wakes: [] as Array<number>,
  /** Where set, what each wake answers in place of the live one's. */
  answer: undefined as unknown,
  /** The App's clients the alarm builds; the harness's empty ones where unset. */
  clients: undefined as unknown,
  /** The installation each was built for. */
  installations: [] as Array<number>,
  /** The secrets' rows the vault reads. */
  secretRows: undefined as unknown,
  /** Each runner's start, by its key; what it answers. */
  started: [] as Array<string>,
  /** Each run the runners were asked for: its task and its requester id. */
  asked: [] as Array<string>,
  /** Whether setting the alarm fails. */
  setFails: false,
  /** Each alarm set, in order. */
  sets: [] as Array<number>,
  /** What the last runners' port was built with: a job's facts among it. */
  port: undefined as unknown,
  /** The store a review's delivery is taken through, as the last port was built. */
  deliveries: undefined as unknown,
  /** The request ceiling each wake was handed. */
  requests: [] as Array<number>,
  /** Each fair-use count the workspace's billing store took: its installation and kind. */
  counted: [] as Array<readonly [number, string]>,
  afterRan: undefined as Effect.Effect<unknown, unknown> | undefined,
}));

vi.mock("@alchemy.run/cloudflare", async (original) => {
  const actual = await original<typeof import("@alchemy.run/cloudflare")>();
  const Layer = await import("effect/Layer");
  return {
    ...actual,
    DurableObject: () => (_name: string, construct: unknown) => {
      fixture.construct = construct;
      return class {};
    },
    D1: {
      ...actual.D1,
      QueryDatabase: () => Effect.succeed({}),
      QueryDatabaseBinding: Layer.empty,
    },
  };
});
vi.mock("../src/Runners.ts", async (original) => ({
  ...(await original<typeof import("../src/Runners.ts")>()),
  runnersUnlessDev: Effect.sync(() =>
    fixture.runners === undefined ? Option.none() : Option.some(fixture.runners),
  ),
}));
vi.mock("@alchemy.run/cloudflare/D1/SQL", () => ({
  D1: () => Effect.sync(() => fixture.sql),
}));
vi.mock("../src/QueueStore.ts", async (original) => ({
  ...(await original<typeof import("../src/QueueStore.ts")>()),
  buildStore: () => Effect.sync(() => fixture.store),
}));
vi.mock("../src/Services.ts", () => ({
  storesOn: () =>
    Layer.mergeAll(
      Layer.succeed(SecretRows, (fixture.secretRows ?? {}) as never),
      Layer.succeed(Projection, {} as never),
      // Where billing is on: the workspace's counts, each recorded; no job's calls in history.
      Layer.succeed(BillingStore, {
        countOnce: (installationId: number, kind: string) =>
          Effect.sync(() => {
            fixture.counted.push([installationId, kind]);
            return true;
          }),
      } as unknown as BillingStore["Service"]),
      Layer.succeed(History, {
        calls: () => Effect.succeed(Option.none()),
      } as unknown as History["Service"]),
      Layer.succeed(Settings, {
        get: () => Effect.succeed(Option.none()),
        inherited: (_: number, instance: unknown) => Effect.succeed(instance),
      } as unknown as Settings["Service"]),
      Layer.succeed(Workspaces, {
        liveRepo: () =>
          Effect.succeed(
            Option.some({
              repo: Option.getOrThrow(RepoName.parse("o/r")),
              repoId: 42,
              installationId: 7,
              enabled: Option.some(true),
              hasConfig: true,
              suspended: false,
              private: Option.some(false),
              agent: [],
            }),
          ),
      } as unknown as Workspaces["Service"]),
    ),
}));
vi.mock("../src/QueueEnv.ts", async (original) => {
  const actual = await original<typeof import("../src/QueueEnv.ts")>();
  const Effect = await import("effect/Effect");
  return {
    ...actual,
    readApp: Effect.sync(() => fixture.app as AppNow),
    appClients: (_app: unknown, installationId: number) =>
      Effect.sync(() => {
        fixture.installations.push(installationId);
        return (
          fixture.clients ?? {
            github: {},
            gitData: {},
            reviewing: {},
            botLogin: Effect.die("no login read here"),
            nodeIdOf: () => Effect.succeed("R_node"),
          }
        );
      }),
    // No external step runs: this test observes what the queue is given.
    queueEnv: (_held: unknown, given: { readonly reviews?: boolean }) => {
      fixture.given.push({ reviews: given.reviews === true });
      const afterRan = fixture.afterRan;
      return afterRan === undefined
        ? actual.doorEnv
        : Layer.effectDiscard(Effect.addFinalizer(() => Effect.orDie(afterRan))).pipe(
            Layer.provideMerge(actual.doorEnv),
          );
    },
  };
});
// The store the runners' port takes a review's delivery through, as the object hands it over.
vi.mock("@mergeloop/review", async (original) => {
  const actual = await original<typeof import("@mergeloop/review")>();
  return {
    ...actual,
    reviewDeliveriesOf: (...args: Parameters<typeof actual.reviewDeliveriesOf>) => {
      const made = actual.reviewDeliveriesOf(...args);
      fixture.deliveries = made;
      return made;
    },
  };
});
// What the runners' port is built with, as the object hands it over.
vi.mock("../src/SandboxPort.ts", async (original) => {
  const actual = await original<typeof import("../src/SandboxPort.ts")>();
  return {
    ...actual,
    portOf: (...args: Parameters<typeof actual.portOf>) => {
      fixture.port = args[0];
      return actual.portOf(...args);
    },
  };
});
vi.mock("../src/LiveReviewWake.ts", async (original) => {
  const actual = await original<typeof import("../src/LiveReviewWake.ts")>();
  return {
    ...actual,
    liveReviewWake:
      (...args: Parameters<typeof actual.liveReviewWake>) =>
      (repoId: number) => {
        fixture.wakes.push(repoId);
        fixture.requests.push(args[0].requests);
        return (
          (fixture.answer as ReturnType<ReturnType<typeof actual.liveReviewWake>>) ??
          actual.liveReviewWake(...args)(repoId)
        );
      },
  };
});

import "../src/RepoQueue.ts";

type Obj = {
  readonly alarm: () => Effect.Effect<void>;
  readonly deliver: (m: unknown) => Effect.Effect<unknown, unknown>;
  readonly start: (repoId: number, delayMs: number) => Effect.Effect<string, unknown>;
  readonly notice: (text: string) => Effect.Effect<string, unknown>;
  readonly retryForAuthor: (
    repoId: number,
    pr: number,
    head: string,
    trunk: string,
    max: number,
  ) => Effect.Effect<boolean, unknown>;
  readonly retryPostForAuthor: (
    repoId: number,
    pr: number,
    head: string,
    trunk: string,
    max: number,
  ) => Effect.Effect<string, unknown>;
};

/** The object, its stores fresh, under the deployment's settings `env`. */
const objectWith = <A>(
  env: {
    readonly sandbox?: string;
    readonly review?: string;
    readonly runners: boolean;
    /** Stripe's bindings set: billing on. */
    readonly billing?: boolean;
    /** A dev stack's routes and its test's fakes. */
    readonly dev?: boolean;
    /** The queue's switch, `true` unless given. */
    readonly queue?: string;
  },
  use: (
    obj: Obj,
    stores: Context.Context<Store.RepoStore | Store.ReviewStore | Store.QueueStore>,
  ) => Effect.Effect<A, unknown>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
          Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
        ),
      );
      const store = Context.get(context, Store.RepoStore);
      yield* store.setMeta("door.repo_id", "42");
      fixture.sql = Context.get(context, SqlClient.SqlClient);
      fixture.store = {
        context,
        store,
        alarms: {
          get: Effect.sync(() => fixture.alarm),
          set: (at: number) =>
            fixture.setFails
              ? Effect.fail(new Store.StoreError({ message: "the alarm could not be set" }))
              : Effect.sync(() => {
                  fixture.alarm = at;
                  fixture.sets.push(at);
                }),
        },
      };
      fixture.app = { creds: { id: 1, pem: Redacted.make("a private key") }, webhookSecret: true };
      fixture.runners = env.runners
        ? {
            getByName: (key: string) => ({
              status: () => Effect.succeed(undefined),
              start: (asked: { readonly requesterId: string; readonly task: string }) =>
                Effect.sync(() => {
                  fixture.asked.push(`${asked.task} ${asked.requesterId}`);
                  fixture.started.push(key);
                  return { _tag: "Accepted", acceptedAt: 0 };
                }),
              result: () => Effect.succeed({ _tag: "Gone" }),
              cancel: () => Effect.void,
              ack: () => Effect.void,
            }),
          }
        : undefined;
      fixture.given = [];
      fixture.wakes = [];
      fixture.requests = [];
      fixture.counted = [];
      fixture.started = [];
      fixture.asked = [];
      const initialize = fixture.construct as Effect.Effect<Effect.Effect<Obj>>;
      const outer = yield* initialize.pipe(
        Effect.provideService(Cloudflare.DurableObjectState, {} as never),
      );
      const obj = yield* outer.pipe(Effect.provideService(RuntimeContext, {} as never));
      return yield* use(obj, context);
    }),
  ).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            MERGELOOP_QUEUE: env.queue ?? "true",
            MERGELOOP_PUBLIC_URL: "https://mergeloop.example.com",
            MERGELOOP_SECRET_KEY: KEY,
            ...(env.sandbox === undefined ? {} : { MERGELOOP_SANDBOX: env.sandbox }),
            ...(env.review === undefined ? {} : { MERGELOOP_REVIEW: env.review }),
            ...(env.billing === true
              ? {
                  MERGELOOP_STRIPE_SECRET_KEY: "sk_test_fake_key",
                  MERGELOOP_STRIPE_WEBHOOK_SECRET: "whsec_fake_secret",
                  MERGELOOP_STRIPE_PRICE: "price_fake",
                }
              : {}),
            ...(env.dev === true
              ? {
                  MERGELOOP_DEV_ROUTES: "true",
                  MERGELOOP_DEV_SEAMS: "http://fakes.test/",
                }
              : {}),
          },
        }),
      ),
    ),
  );

/** A delivery of repository 42's with nothing in it for the queue. */
const QUIET = {
  delivery: "quiet",
  repoId: 42,
  repo: Option.getOrThrow(RepoName.parse("o/r")),
  installationId: 7,
  changes: [],
  pushed: Option.none(),
  labeled: Option.none(),
  forkLabeled: Option.none(),
  unlabeled: Option.none(),
  labelChanged: [],
} as unknown as DoorMessage;

/**
 * One alarm of `obj` at `at`: the queue woken and held by GitHub's limit while its steps run, the
 * limit lifted once they did, so the review's wake, where one is given, runs after them.
 */
const alarmAt = (obj: Obj, store: Store.RepoStore["Service"], at: number) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at);
    fixture.alarm = null;
    yield* store.setMeta("rate_limit_until", String(at + 60_000));
    yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
    fixture.afterRan = store.setMeta("rate_limit_until", "0");
    yield* obj.alarm();
    fixture.afterRan = undefined;
  });

/** A finding sent back to the author, in a thread. */
const sentBack = Schema.decodeUnknownSync(Review.Judged)({
  id: "f1",
  kind: "other",
  title: "Retry has no cap",
  confidence: 90,
  lean: "change",
  finding: "f",
  sent_back: true,
  asked: false,
  threaded: true,
  bar: 50,
});

describe("the review's switch, with the sandbox's and the runners", () => {
  for (const [sandbox, review, runners, on] of [
    [undefined, undefined, true, false],
    ["true", undefined, true, false],
    [undefined, "true", true, false],
    ["true", "true", true, true],
    // Not exactly `true`: off.
    ["true", "TRUE", true, false],
    ["true", "false", true, false],
    // No runners bound: off.
    ["true", "true", false, false],
  ] as const)
    it.effect(
      `sandbox ${sandbox ?? "unset"}, review ${review ?? "unset"}, runners ${runners ? "bound" : "not bound"}: the gate ${on ? "starts reviews and a wake is given" : "refuses and no wake is given"}`,
      () =>
        objectWith(
          {
            ...(sandbox === undefined ? {} : { sandbox }),
            ...(review === undefined ? {} : { review }),
            runners,
          },
          (obj, stores) =>
            Effect.gen(function* () {
              fixture.answer = Effect.succeed({ next: Option.none(), limitedUntil: Option.none() });
              yield* alarmAt(obj, Context.get(stores, Store.RepoStore), 1_000);
              fixture.answer = undefined;
              expect(fixture.given).toEqual([{ reviews: on }]);
              expect(fixture.wakes).toEqual(on ? [42] : []);
            }),
        ),
    );
});

describe("beside a dev stack's fakes", () => {
  it.effect("both switches on and the runners bound: the gate refuses, and no wake is given", () =>
    objectWith({ sandbox: "true", review: "true", runners: true, dev: true }, (obj, stores) =>
      Effect.gen(function* () {
        fixture.answer = Effect.succeed({ next: Option.none(), limitedUntil: Option.none() });
        yield* alarmAt(obj, Context.get(stores, Store.RepoStore), 1_000);
        fixture.answer = undefined;
        expect(fixture.given).toEqual([{ reviews: false }]);
        expect(fixture.wakes).toEqual([]);
      }),
    ),
  );
});

describe("what an alarm with no review work does more with the switch on", () => {
  it.effect(
    "a few reads of the object's own store, nothing written, and nothing asked of GitHub",
    () =>
      Effect.gen(function* () {
        const measured: Record<string, { statements: Array<string>; github: Array<string> }> = {};
        for (const [name, env] of [
          ["off", { sandbox: "true", runners: true }],
          ["on", { sandbox: "true", review: "true", runners: true }],
        ] as const) {
          const world = makeWorld();
          const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
          const app = {
            creds: {
              id: 1,
              pem: Redacted.make(privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
            },
            webhookSecret: false,
          } as unknown as AppNow;
          const real = yield* Effect.promise(() =>
            vi.importActual<typeof import("../src/QueueEnv.ts")>("../src/QueueEnv.ts"),
          );
          fixture.clients = yield* Effect.provide(real.appClients(app, 7), world.http);
          const statements: Array<string> = [];
          yield* objectWith(env, (obj, stores) =>
            Effect.gen(function* () {
              const repoStore = Context.get(stores, Store.RepoStore);
              yield* TestClock.setTime(1_000);
              yield* repoStore.setMeta("rate_limit_until", "61000");
              yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
              fixture.afterRan = repoStore.setMeta("rate_limit_until", "0");
              yield* obj.alarm().pipe(
                Effect.provideService(Statement.CurrentTransformer, (st) =>
                  Effect.sync(() => {
                    statements.push(st.compile()[0].replace(/\s+/g, " ").trim().slice(0, 80));
                    return st;
                  }),
                ),
              );
              fixture.afterRan = undefined;
            }),
          );
          measured[name] = { statements, github: [...world.seen] };
        }
        fixture.clients = undefined;
        // Nothing asked of GitHub: its clients are built, no request sent.
        expect([measured.off?.github, measured.on?.github]).toEqual([[], []]);
        // What the object's store is asked more: the wake's three reads of its rows (the queue's
        // limit, the repo, the wake's failures), the ends due, the posts owed, a claim that finds
        // none, and when the next review is due. The claim's statement writes nothing.
        const head = (q: string) => q.split(" ").slice(0, 4).join(" ");
        const count = (qs: ReadonlyArray<string>) => {
          const n = new Map<string, number>();
          for (const q of qs) n.set(head(q), (n.get(head(q)) ?? 0) + 1);
          return n;
        };
        const off = count(measured.off?.statements ?? []);
        const more = [...count(measured.on?.statements ?? [])].flatMap(([q, n]) =>
          n > (off.get(q) ?? 0) ? [[q, n - (off.get(q) ?? 0)] as const] : [],
        );
        expect(Object.fromEntries(more)).toEqual({
          // The replies' step: the PRs replied on, none.
          "SELECT pr FROM heard_facts": 1,
          "SELECT value FROM meta": 3,
          "SELECT d.review, d.attempt, d.delivery,": 1,
          "SELECT what, review, ends,": 1,
          "UPDATE reviews SET status": 1,
          "SELECT min(at) AS at": 1,
        });
      }).pipe(Effect.scoped),
  );
});

describe("with the review's switch on", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  it.effect(
    "a review the gate started: the alarm's wake takes it and asks the runner; a later alarm concludes it and posts",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        // The workspace's vault, with a key for the review's model.
        const rows = yield* Layer.build(SecretRows.memory());
        fixture.secretRows = Context.get(rows, SecretRows);
        const [provider] = RepoConfig.agentModel(RUST_DEFAULTS.agent, "review");
        yield* Effect.provide(
          Effect.gen(function* () {
            yield* (yield* Vault).set(
              VaultScope.installation(7),
              apiKeySecret(provider),
              "sk-fake-review",
            );
          }),
          Vault.layerFromKeys(Redacted.make(KEY)).pipe(Layer.provide(Layer.succeedContext(rows))),
        );
        const app = {
          creds: { id: 1, pem: Redacted.make(pem) },
          webhookSecret: false,
        } as unknown as AppNow;
        // The real clients, as the alarm builds them, over the scripted GitHub.
        const real = yield* Effect.promise(() =>
          vi.importActual<typeof import("../src/QueueEnv.ts")>("../src/QueueEnv.ts"),
        );
        fixture.clients = yield* Effect.provide(real.appClients(app, 7), world.http);
        yield* objectWith(
          { sandbox: "true", review: "true", runners: true, billing: true },
          (obj, stores) =>
            Effect.gen(function* () {
              const store = Context.get(stores, Store.ReviewStore);
              const repoStore = Context.get(stores, Store.RepoStore);
              // As the gate starts one: PR 7 queued, its review pending.
              yield* repoStore.saveLane("main", {
                ...Lane.emptyLane,
                entries: [
                  {
                    number: 7 as PrNumber,
                    priority: false,
                    state: { kind: "waiting" },
                    summary: Lane.emptyPrSummary,
                    layers: [],
                    heads: [],
                    recheck: Option.none(),
                    gaveUp: Option.none(),
                    labeled: [],
                  },
                ],
              });
              const r = yield* store.startReview(
                7 as PrNumber,
                HEAD,
                "main",
                Option.none(),
                Option.none(),
                0,
              );
              yield* alarmAt(obj, repoStore, 1_000);
              expect(fixture.wakes).toEqual([42]);
              // The gate told the same, and the wake its own request budget.
              expect(fixture.given).toEqual([{ reviews: true }]);
              expect(fixture.requests).toEqual([REVIEW_REQUESTS_PER_ALARM]);
              expect(REVIEW_REQUESTS_PER_ALARM).toBe(400);
              // Over the App's clients for the repo's installation.
              expect(new Set(fixture.installations)).toEqual(new Set([7]));
              // The runner asked for the review's run, its attempt awaited.
              expect(fixture.started).toHaveLength(1);
              // The run counted on the workspace's billing, once, for the repo's installation.
              expect(fixture.counted).toEqual([[7, "job"]]);
              expect(world.seen).toContain("GET /repositories/42");
              expect(world.seen).not.toContain("POST /repos/o/r/pulls/7/reviews");
              // Its run delivered failed; the next alarm concludes and posts it.
              const kept = keptOf({ kind: "failed", why: "the run failed" }, "main", null, []);
              const at = { review: r.id, kind: "review", attempt: 1 } as const;
              expect(
                yield* store.attemptDelivered(at, HEAD, kept, { kind: "conclude" }, 2_000),
              ).toBe("due");
              yield* alarmAt(obj, repoStore, 3_000);
              expect(
                world.seen.filter((s) => s === "POST /repos/o/r/pulls/7/reviews"),
              ).toHaveLength(1);
              expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("failed");
              expect(yield* store.postsDue).toEqual([]);
            }),
        );
        fixture.clients = undefined;
        fixture.secretRows = undefined;
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a question open where no review is there to take: the alarm's wake asks the runner for its answer's run",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        // The workspace's vault, with a key for the review's model.
        const rows = yield* Layer.build(SecretRows.memory());
        fixture.secretRows = Context.get(rows, SecretRows);
        const [provider] = RepoConfig.agentModel(RUST_DEFAULTS.agent, "review");
        yield* Effect.provide(
          Effect.gen(function* () {
            yield* (yield* Vault).set(
              VaultScope.installation(7),
              apiKeySecret(provider),
              "sk-fake-review",
            );
          }),
          Vault.layerFromKeys(Redacted.make(KEY)).pipe(Layer.provide(Layer.succeedContext(rows))),
        );
        const app = {
          creds: { id: 1, pem: Redacted.make(pem) },
          webhookSecret: false,
        } as unknown as AppNow;
        // The real clients, as the alarm builds them, over the scripted GitHub.
        const real = yield* Effect.promise(() =>
          vi.importActual<typeof import("../src/QueueEnv.ts")>("../src/QueueEnv.ts"),
        );
        fixture.clients = yield* Effect.provide(real.appClients(app, 7), world.http);
        yield* objectWith(
          { sandbox: "true", review: "true", runners: true, billing: true },
          (obj, stores) =>
            Effect.gen(function* () {
              const store = Context.get(stores, Store.ReviewStore);
              const repoStore = Context.get(stores, Store.RepoStore);
              // As the gate starts one: PR 7 queued, its review pending.
              yield* repoStore.saveLane("main", {
                ...Lane.emptyLane,
                entries: [
                  {
                    number: 7 as PrNumber,
                    priority: false,
                    state: { kind: "waiting" },
                    summary: Lane.emptyPrSummary,
                    layers: [],
                    heads: [],
                    recheck: Option.none(),
                    gaveUp: Option.none(),
                    labeled: [],
                  },
                ],
              });
              // PR 7's review sent a finding back, its post sent; a writer asked about it.
              yield* store.startReview(
                7 as PrNumber,
                HEAD,
                "main",
                Option.none(),
                Option.none(),
                0,
              );
              const c = Option.getOrThrow(yield* store.claimReview(0, 0));
              const f1 = Schema.decodeUnknownSync(Review.Judged)({
                id: "f1",
                kind: "other",
                title: "Is this the right timeout",
                confidence: 90,
                lean: "change",
                finding: "f",
                sent_back: true,
                asked: false,
                threaded: true,
                bar: 50,
              });
              const done = {
                status: "changes" as const,
                error: Option.none(),
                refused: false,
                ranOut: Option.none(),
                summary: "s",
                findings: [f1],
                asked: [],
              };
              yield* store.concludeReview(
                c.id,
                { kind: "claim", claim: c.claim },
                { kind: "done", done, settles: [] },
                0,
              );
              yield* store.postDone(c.id, Option.getOrThrow(yield* store.review(c.id)).ends, 0);
              yield* store.askQuestion(c.id, "f1", "@mergeloop why?", "maint", 0, {
                perFinding: 3,
                perReview: 10,
                perDay: 50,
              });
              yield* alarmAt(obj, repoStore, 1_000);
              expect(fixture.wakes).toEqual([42]);
              // The runner asked for the answer's run, by the answer's own requester id.
              expect(fixture.started).toHaveLength(1);
              const claim = Option.getOrThrow(yield* store.review(c.id)).claim;
              expect(fixture.asked).toEqual([`answer a/7/${c.id}/q1/${claim}`]);
              expect(fixture.counted).toEqual([[7, "job"]]);
            }),
        );
        fixture.clients = undefined;
        fixture.secretRows = undefined;
      }).pipe(Effect.scoped),
  );
});

describe("arming the alarm for review work that appears outside it", () => {
  const ON = { sandbox: "true", review: "true", runners: true } as const;
  const OFF = { sandbox: "true", runners: true } as const;
  const NOW = 1_000_000;
  /** A review of PR 7 ended failed, at `HEAD`: its author may retry it. */
  const failedReview = (store: Store.ReviewStore["Service"]) =>
    Effect.gen(function* () {
      yield* store.startReview(7 as PrNumber, HEAD, "main", Option.none(), Option.none(), 0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, 1));
      expect(
        yield* store.finishReview(
          c.id,
          c.claim,
          {
            status: "failed",
            error: Option.some("the run failed"),
            refused: false,
            ranOut: Option.none(),
            summary: "",
            findings: [],
            asked: [],
          },
          2,
        ),
      ).toBe(true);
      yield* store.postDone(c.id, 1, 3);
      return c;
    });

  /** A review of PR 7 at `HEAD`, refused, so not one to run again; its post given up. */
  const givenUpReview = (store: Store.ReviewStore["Service"]) =>
    Effect.gen(function* () {
      yield* store.startReview(7 as PrNumber, HEAD, "main", Option.none(), Option.none(), 0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, 1));
      expect(
        yield* store.concludeReview(
          c.id,
          { kind: "claim", claim: c.claim },
          {
            kind: "done",
            done: {
              status: "failed",
              error: Option.some("the model refused"),
              refused: true,
              ranOut: Option.none(),
              summary: "",
              findings: [],
              asked: [],
            },
            settles: [],
          },
          2,
        ),
      ).toBe(true);
      const [due] = yield* store.postsDue;
      expect(yield* store.postDone(c.id, due?.end ?? -1, 3, "given_up")).toBe(true);
      return c;
    });
  /** PR 7 waiting in the main lane. */
  const queued = (repoStore: Store.RepoStore["Service"]) =>
    repoStore.saveLane("main", {
      ...Lane.emptyLane,
      entries: [
        {
          number: 7 as PrNumber,
          priority: false,
          state: { kind: "waiting" },
          summary: Lane.emptyPrSummary,
          layers: [],
          heads: [],
          recheck: Option.none(),
          gaveUp: Option.none(),
          labeled: [],
        },
      ],
    });

  it.effect("an author's retry arms it, at once, only where reviews run", () =>
    Effect.gen(function* () {
      for (const [env, armed] of [
        [ON, NOW + ALARM_FLOOR_MS],
        [OFF, null],
      ] as const)
        yield* objectWith(env, (obj, stores) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(NOW);
            yield* failedReview(Context.get(stores, Store.ReviewStore));
            fixture.alarm = null;
            // For another branch than its review was made for: not run, nothing armed.
            expect(yield* obj.retryForAuthor(42, 7, HEAD, "release", 5)).toBe(false);
            expect(fixture.alarm).toBeNull();
            expect(yield* obj.retryForAuthor(42, 7, HEAD, "main", 5)).toBe(true);
            expect(fixture.alarm, JSON.stringify(env)).toBe(armed);
          }),
        );
    }),
  );

  it.effect(
    "an author's post retry owes a given-up post only for a PR in a lane, arming the alarm where it does",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          const store = Context.get(stores, Store.ReviewStore);
          const c = yield* givenUpReview(store);
          fixture.alarm = null;
          expect(yield* obj.retryPostForAuthor(42, 7, HEAD, "main", 5)).toBe("not queued");
          expect(fixture.alarm).toBeNull();
          expect(Option.getOrThrow(yield* store.review(c.id)).postEnded).toBe("given_up");
          yield* queued(Context.get(stores, Store.RepoStore));
          // Another repository's id: refused, nothing owed.
          expect(yield* Effect.flip(obj.retryPostForAuthor(43, 7, HEAD, "main", 5))).toMatchObject({
            message: "the object holds repository 42, not 43",
          });
          expect(Option.getOrThrow(yield* store.review(c.id)).postDue).toBeUndefined();
          // For another branch than its review was made for: changed, nothing owed.
          expect(yield* obj.retryPostForAuthor(42, 7, HEAD, "release", 5)).toBe("changed");
          expect(fixture.alarm).toBeNull();
          expect(yield* obj.retryPostForAuthor(42, 7, HEAD, "main", 5)).toBe("done");
          expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
          expect(Option.getOrThrow(yield* store.review(c.id)).postDue).toBe(true);
          fixture.alarm = null;
          expect(yield* obj.retryPostForAuthor(42, 7, HEAD, "main", 5)).toBe("changed");
          expect(fixture.alarm).toBeNull();
        }),
      ),
  );

  /** `QUIET`, bringing a person's word on PR 7: a thread replied in. */
  const REPLIED = {
    ...QUIET,
    delivery: "replied",
    replied: Option.some({ pr: 7, by: "ann", kind: "thread" }),
  } as unknown as DoorMessage;

  /** A review of PR 7 here: what a reply to it is kept for. */
  const reviewed = Effect.suspend(() =>
    Effect.orDie(
      (fixture.sql as SqlClient.SqlClient).unsafe(
        "INSERT INTO reviews (number, head_sha, status, created_at, updated_at) VALUES (7, 'h', 'asks', 0, 0)",
      ),
    ),
  );

  /**
   * What one delivery of `message` left, PR 7 reviewed unless `review` is false: the alarm, and
   * everything kept.
   */
  const delivered = (env: Parameters<typeof objectWith>[0], message: DoorMessage, review = true) =>
    objectWith(env, (obj, stores) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        if (review) yield* reviewed;
        fixture.alarm = null;
        yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(message)));
        const heard = Context.get(stores as unknown as Context.Context<Store.Heard>, Store.Heard);
        return {
          alarm: fixture.alarm,
          replies: (yield* heard.replies(7 as PrNumber)).map((r) => r.fact),
          heard: (yield* heard.all).map((f) => f.fact),
        };
      }),
    );

  it.effect("a person's word on a PR is kept where reviews run, in the alarm its wake arms", () =>
    Effect.gen(function* () {
      const on = yield* delivered(ON, REPLIED);
      expect(on.replies).toEqual([{ pr: 7, by: "ann", kind: "thread" }]);
      // Not for a PR with no review here: nothing of it is kept.
      const unreviewed = yield* delivered(ON, REPLIED, false);
      expect(unreviewed).toEqual(yield* delivered(ON, QUIET, false));
      expect(unreviewed.heard).toEqual([]);
      // Armed at once, as every delivery wakes the queue: the review's wake runs in that alarm.
      expect(on.alarm ?? Number.MAX_SAFE_INTEGER).toBeLessThanOrEqual(NOW + ALARM_FLOOR_MS);
      expect(on.alarm).toBe((yield* delivered(ON, QUIET)).alarm);
    }),
  );

  it.effect("with reviews off, a person's word keeps nothing and arms nothing more", () =>
    Effect.gen(function* () {
      // Exactly as the same delivery with no word in it.
      const off = yield* delivered(OFF, REPLIED);
      const quiet = yield* delivered(OFF, QUIET);
      expect(off).toEqual(quiet);
      expect(off.replies).toEqual([]);
      // Nor where reviews run but the queue does not.
      const stopped = yield* delivered({ ...ON, queue: "false" }, REPLIED);
      expect(stopped.replies).toEqual([]);
      expect(stopped.alarm).toBe((yield* delivered({ ...ON, queue: "false" }, QUIET)).alarm);
    }),
  );

  it.effect("with reviews off, a delivery reads the queue's switch only for its wake", () =>
    objectWith(OFF, (obj) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const switches: Array<unknown> = [];
        yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(REPLIED))).pipe(
          Effect.provideService(Statement.CurrentTransformer, (st) =>
            Effect.sync(() => {
              const [text, params] = st.compile();
              if (text.includes("FROM meta") && params.includes("dev.queue")) switches.push(text);
              return st;
            }),
          ),
        );
        expect(switches.length).toBe(1);
      }),
    ),
  );

  it.effect(
    "a person's word heard again, by its delivery, is not kept again, and arms as any redelivery",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          yield* reviewed;
          fixture.alarm = null;
          yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(REPLIED)));
          const armed = fixture.alarm;
          expect(armed).not.toBeNull();
          const heard = Context.get(stores as unknown as Context.Context<Store.Heard>, Store.Heard);
          const first = yield* heard.replies(7 as PrNumber);
          expect(first.length).toBe(1);
          yield* heard.clear(first);
          fixture.alarm = null;
          yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(REPLIED)));
          expect(yield* heard.replies(7 as PrNumber)).toEqual([]);
          // A redelivery wakes the queue again, as one of no word does, and no later.
          expect(fixture.alarm).toBe(armed);
        }),
      ),
  );

  it.effect(
    "an alarm pending sooner stands; a refused retry arms nothing; nor does a queue off",
    () =>
      Effect.gen(function* () {
        yield* objectWith(ON, (obj, stores) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(NOW);
            yield* failedReview(Context.get(stores, Store.ReviewStore));
            fixture.alarm = NOW + 500;
            yield* obj.retryForAuthor(42, 7, HEAD, "main", 5);
            expect(fixture.alarm).toBe(NOW + 500);
            // No review of that head: refused, nothing armed.
            fixture.alarm = null;
            expect(yield* obj.retryForAuthor(42, 7, "f".repeat(40), "main", 5)).toBe(false);
            expect(fixture.alarm).toBeNull();
          }),
        );
        yield* objectWith({ ...ON, queue: "false" }, (obj, stores) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(NOW);
            yield* failedReview(Context.get(stores, Store.ReviewStore));
            fixture.alarm = null;
            yield* obj.retryForAuthor(42, 7, HEAD, "main", 5);
            expect(fixture.alarm).toBeNull();
          }),
        );
      }),
  );

  it.effect("never before GitHub's limit kept for the queue", () =>
    objectWith(ON, (obj, stores) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        yield* failedReview(Context.get(stores, Store.ReviewStore));
        yield* Context.get(stores, Store.RepoStore).setMeta(
          "rate_limit_until",
          String(NOW + 600_000),
        );
        fixture.alarm = null;
        yield* obj.retryForAuthor(42, 7, HEAD, "main", 5);
        expect(fixture.alarm).toBe(NOW + 600_000);
      }),
    ),
  );

  it.effect(
    "a run's delivery made due arms it, in its own transaction; one not awaited does not",
    () =>
      Effect.gen(function* () {
        for (const [env, armed] of [
          [ON, NOW + ALARM_FLOOR_MS],
          [OFF, NOW + 3_600_000],
        ] as const)
          yield* objectWith(env, (obj, stores) =>
            Effect.gen(function* () {
              const store = Context.get(stores, Store.ReviewStore);
              // The runners' port, as a runner's notice builds it: the store its deliveries go
              // through captured; the notice itself is no job's.
              fixture.deliveries = undefined;
              yield* Effect.ignore(obj.notice("{}"));
              yield* TestClock.setTime(NOW);
              const r = yield* store.startReview(
                7 as PrNumber,
                HEAD,
                "main",
                Option.none(),
                Option.none(),
                0,
              );
              const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, NOW - 10));
              const at = { review: r.id, kind: "review", attempt: c.claim } as const;
              yield* store.attemptAwaited(at, NOW - 5);
              const deliveries = fixture.deliveries as ReturnType<typeof reviewDeliveriesOf>;
              // A run's review delivered: its end due for the conclusion.
              const delivery = {
                kind: "reviewed",
                output: { summary: "it reads well", findings: [] },
              } as const;
              const kept = keptOf(delivery, "main", null, []);
              // One not awaited: nothing taken, nothing armed.
              fixture.alarm = NOW + 3_600_000;
              expect(
                yield* deliveries.reviewed(
                  { review: r.id, attempt: c.claim + 9 },
                  delivery,
                  HEAD,
                  kept,
                ),
              ).toBe("not awaited");
              expect(fixture.alarm).toBe(NOW + 3_600_000);
              expect(
                yield* deliveries.reviewed(
                  { review: r.id, attempt: c.claim },
                  delivery,
                  HEAD,
                  kept,
                ),
              ).toBe("concluded");
              expect(yield* store.endsDue(NOW)).toHaveLength(1);
              expect(fixture.alarm, JSON.stringify(env)).toBe(armed);
            }),
          );
      }),
  );

  it.effect(
    "an answer's delivery owes its reply and arms it in its own transaction; one not awaited does not",
    () =>
      Effect.gen(function* () {
        for (const [env, armed] of [
          [ON, NOW + ALARM_FLOOR_MS],
          [OFF, NOW + 3_600_000],
        ] as const)
          yield* objectWith(env, (obj, stores) =>
            Effect.gen(function* () {
              const store = Context.get(stores, Store.ReviewStore);
              fixture.deliveries = undefined;
              yield* Effect.ignore(obj.notice("{}"));
              yield* TestClock.setTime(NOW);
              // A review that sent a finding back, its post gone out; a question about it taken.
              const r = yield* store.startReview(
                7 as PrNumber,
                HEAD,
                "main",
                Option.none(),
                Option.none(),
                0,
              );
              const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, NOW - 30));
              const done = {
                status: "changes" as const,
                error: Option.none(),
                refused: false,
                ranOut: Option.none(),
                summary: "s",
                findings: [sentBack],
                asked: [],
              };
              yield* store.concludeReview(
                r.id,
                { kind: "claim", claim: c.claim },
                { kind: "done", done, settles: [] },
                NOW - 25,
              );
              yield* store.postDone(r.id, 1, NOW - 20);
              const q = yield* store.addQuestion(r.id, "f1", "why?", "ann", NOW - 15);
              const [taken] = Option.getOrThrow(yield* store.claimQuestion(LEASE_MS, NOW - 10));
              const named = { pr: 7, review: r.id, question: q.id, attempt: taken.claim };
              yield* store.attemptAwaited({ ...named, kind: "answer" }, NOW - 5);
              const deliveries = fixture.deliveries as ReturnType<typeof reviewDeliveriesOf>;
              fixture.alarm = NOW + 3_600_000;
              const ended = {
                kind: "answered",
                text: "It is capped upstream.\nVERDICT: withdrawn",
              } as const;
              expect(
                yield* deliveries.answered({ ...named, attempt: named.attempt + 9 }, ended),
              ).toBe("not awaited");
              expect(fixture.alarm).toBe(NOW + 3_600_000);
              expect(yield* deliveries.answered(named, ended)).toBe("concluded");
              expect((yield* store.owedDue).replies).toMatchObject([
                { review: r.id, withdrew: true },
              ]);
              // Its line on the PR's activity, in the delivery's own transaction.
              const said = yield* Context.get(stores, Store.RepoStore).events(
                Option.some(7 as PrNumber),
                10,
              );
              expect(said.map((e) => `${e.kind}: ${e.message}`)).toContain(
                "review-withdrew: withdrew f1 on the author's reply",
              );
              expect(fixture.alarm, JSON.stringify(env)).toBe(armed);
            }),
          );
      }),
  );

  it.effect(
    "a delivery made due and its alarm in one transaction: the alarm failing, the delivery is not taken",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          const store = Context.get(stores, Store.ReviewStore);
          fixture.deliveries = undefined;
          yield* Effect.ignore(obj.notice("{}"));
          yield* TestClock.setTime(NOW);
          const r = yield* store.startReview(
            7 as PrNumber,
            HEAD,
            "main",
            Option.none(),
            Option.none(),
            0,
          );
          const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, NOW - 10));
          yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: c.claim }, NOW - 5);
          const deliveries = fixture.deliveries as ReturnType<typeof reviewDeliveriesOf>;
          const delivery = {
            kind: "reviewed",
            output: { summary: "it reads well", findings: [] },
          } as const;
          fixture.setFails = true;
          const taken = yield* Effect.exit(
            deliveries.reviewed(
              { review: r.id, attempt: c.claim },
              delivery,
              HEAD,
              keptOf(delivery, "main", null, []),
            ),
          );
          fixture.setFails = false;
          // Failed whole: the runner is not acked and tells it again; nothing of it kept.
          expect(taken._tag).toBe("Failure");
          expect(yield* store.endsDue(NOW)).toEqual([]);
          expect(
            yield* store.isAttemptAwaited({ review: r.id, kind: "review", attempt: c.claim }),
          ).toBe(true);
        }),
      ),
  );

  it.effect("start brings a later alarm to the review work due sooner, a post owed among it", () =>
    Effect.gen(function* () {
      for (const [env, armed] of [
        [ON, NOW + ALARM_FLOOR_MS],
        [OFF, NOW + 3_600_000],
      ] as const)
        yield* objectWith(env, (obj, stores) =>
          Effect.gen(function* () {
            const store = Context.get(stores, Store.ReviewStore);
            yield* TestClock.setTime(NOW);
            // A review ended, its post owed: no review falls due, only the post.
            yield* store.startReview(7 as PrNumber, HEAD, "main", Option.none(), Option.none(), 0);
            const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, 1));
            yield* store.concludeReview(
              c.id,
              { kind: "claim", claim: c.claim },
              {
                kind: "done",
                done: {
                  status: "failed",
                  error: Option.some("the run failed"),
                  refused: false,
                  ranOut: Option.none(),
                  summary: "",
                  findings: [],
                  asked: [],
                },
                settles: [],
              },
              2,
            );
            expect(yield* store.postsDue).toHaveLength(1);
            expect(yield* store.dueAt(LEASE_MS)).toEqual(Option.none());
            fixture.alarm = NOW + 3_600_000;
            expect(yield* obj.start(42, 0)).toBe("armed");
            expect(fixture.alarm, JSON.stringify(env)).toBe(armed);
          }),
        );
    }),
  );

  it.effect("an author's retry while the alarm runs: the alarm it sets is kept", () =>
    objectWith(ON, (obj, stores) =>
      Effect.gen(function* () {
        const repoStore = Context.get(stores, Store.RepoStore);
        yield* TestClock.setTime(NOW);
        yield* failedReview(Context.get(stores, Store.ReviewStore));
        yield* repoStore.setMeta("rate_limit_until", String(NOW + 60_000));
        yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
        fixture.answer = Effect.succeed({ next: Option.none(), limitedUntil: Option.none() });
        // The retry lands while the queue's steps run, the limit lifted.
        // The clock then passes the time it armed before the handler ends: kept, as set while
        // the alarm ran.
        fixture.afterRan = Effect.andThen(
          Effect.andThen(
            repoStore.setMeta("rate_limit_until", "0"),
            obj.retryForAuthor(42, 7, HEAD, "main", 5),
          ),
          TestClock.adjust(5_000),
        );
        // The firing alarm's own time, as the platform reports it while the handler runs.
        fixture.alarm = NOW;
        fixture.sets = [];
        yield* obj.alarm();
        fixture.afterRan = undefined;
        fixture.answer = undefined;
        // Armed at the floor, not at the queue's limit a minute on.
        expect(fixture.sets).toEqual([NOW + ALARM_FLOOR_MS]);
        expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
      }),
    ),
  );

  it.effect(
    "on a quiet repo, a retry or a delivery made due while the alarm runs each leaves an alarm",
    () =>
      Effect.gen(function* () {
        const quiet = { next: Option.none(), limitedUntil: Option.none() };
        // An author's retry, landing as the review's wake runs.
        yield* objectWith(ON, (obj, stores) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(NOW);
            yield* failedReview(Context.get(stores, Store.ReviewStore));
            fixture.answer = Effect.as(obj.retryForAuthor(42, 7, HEAD, "main", 5), quiet);
            fixture.alarm = NOW;
            fixture.sets = [];
            yield* obj.alarm();
            fixture.answer = undefined;
            expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
          }),
        );
        // A run's review delivered, landing as the review's wake runs.
        yield* objectWith(ON, (obj, stores) =>
          Effect.gen(function* () {
            const store = Context.get(stores, Store.ReviewStore);
            fixture.deliveries = undefined;
            yield* Effect.ignore(obj.notice("{}"));
            yield* TestClock.setTime(NOW);
            const r = yield* store.startReview(
              8 as PrNumber,
              HEAD,
              "main",
              Option.none(),
              Option.none(),
              0,
            );
            const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, NOW - 10));
            yield* store.attemptAwaited(
              { review: r.id, kind: "review", attempt: c.claim },
              NOW - 5,
            );
            const deliveries = fixture.deliveries as ReturnType<typeof reviewDeliveriesOf>;
            const d = { kind: "reviewed", output: { summary: "ok", findings: [] } } as const;
            fixture.answer = Effect.as(
              deliveries.reviewed(
                { review: r.id, attempt: c.claim },
                d,
                HEAD,
                keptOf(d, "main", null, []),
              ),
              quiet,
            );
            fixture.alarm = NOW;
            fixture.sets = [];
            yield* obj.alarm();
            fixture.answer = undefined;
            expect(yield* store.endsDue(NOW)).toHaveLength(1);
            expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
          }),
        );
      }),
  );

  it.effect(
    "outside the alarm, before one has run or after, an overdue alarm pending is not moved later",
    () =>
      Effect.gen(function* () {
        for (const ranFirst of [false, true])
          yield* objectWith(ON, (obj, stores) =>
            Effect.gen(function* () {
              yield* TestClock.setTime(NOW);
              if (ranFirst) {
                fixture.answer = Effect.succeed({
                  next: Option.none(),
                  limitedUntil: Option.none(),
                });
                fixture.alarm = NOW;
                yield* obj.alarm();
                fixture.answer = undefined;
              }
              yield* failedReview(Context.get(stores, Store.ReviewStore));
              fixture.alarm = NOW - 5_000;
              fixture.sets = [];
              expect(yield* obj.retryForAuthor(42, 7, HEAD, "main", 5)).toBe(true);
              expect([fixture.alarm, fixture.sets], `${ranFirst}`).toEqual([NOW - 5_000, []]);
            }),
          );
      }),
  );

  /**
   * An object whose runners' port is built, with a review of PR 7 running since `NOW - 10`, its
   * attempt awaited, and, where `also`, another review on PR 9 due at once.
   */
  const awaiting = (
    obj: Obj,
    stores: Context.Context<Store.RepoStore | Store.ReviewStore>,
    also: boolean,
  ) =>
    Effect.gen(function* () {
      const store = Context.get(stores, Store.ReviewStore);
      fixture.deliveries = undefined;
      yield* Effect.ignore(obj.notice("{}"));
      yield* TestClock.setTime(NOW);
      const r = yield* store.startReview(
        7 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        0,
      );
      const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, NOW - 10));
      yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: c.claim }, NOW - 5);
      if (also)
        yield* store.startReview(9 as PrNumber, HEAD, "main", Option.none(), Option.none(), 0);
      return {
        store,
        named: { review: r.id, attempt: c.claim },
        deliveries: fixture.deliveries as ReturnType<typeof reviewDeliveriesOf>,
      };
    });

  it.effect(
    "a delivery that makes nothing due arms nothing, other work due or not: of another head, outdated, told again, not awaited",
    () =>
      Effect.gen(function* () {
        const reviewed = { kind: "reviewed", output: { summary: "ok", findings: [] } } as const;
        for (const what of ["another head", "outdated", "told again", "not awaited"] as const)
          yield* objectWith(ON, (obj, stores) =>
            Effect.gen(function* () {
              const { named, deliveries } = yield* awaiting(obj, stores, true);
              const send = (d: typeof reviewed | { readonly kind: "outdated" }, head = HEAD) =>
                deliveries.reviewed(
                  what === "not awaited" ? { ...named, attempt: named.attempt + 9 } : named,
                  d,
                  head,
                  keptOf(d, "main", null, []),
                );
              // Told once already: its end taken, the alarm armed for it.
              if (what === "told again") yield* send(reviewed);
              fixture.alarm = NOW + 3_600_000;
              fixture.sets = [];
              if (what === "another head") yield* send(reviewed, "x".repeat(40));
              else if (what === "outdated") yield* send({ kind: "outdated" });
              else yield* send(reviewed);
              expect([fixture.alarm, fixture.sets], what).toEqual([NOW + 3_600_000, []]);
            }),
          );
      }),
  );

  it.effect(
    "a run's failure delivered on an early attempt puts the review back to try again: the alarm brought to that try",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          const { store, named, deliveries } = yield* awaiting(obj, stores, false);
          // The alarm at the running review's lease.
          fixture.alarm = NOW - 10 + LEASE_MS;
          const failed = { kind: "failed", why: "the runner restarted" } as const;
          expect(
            yield* deliveries.reviewed(named, failed, HEAD, keptOf(failed, "main", null, [])),
          ).toBe("concluded");
          expect(Option.getOrThrow(yield* store.review(named.review))).toMatchObject({
            status: "pending",
            attempts: 1,
          });
          expect(fixture.alarm).toBe(NOW + RETRY_AFTER_MS);
        }),
      ),
  );

  it.effect(
    "start, whatever its delay, brings a later alarm to the work due: a running review's lease, a tried post's next try; none due, none moved",
    () =>
      Effect.gen(function* () {
        for (const [what, armed] of [
          ["nothing due", NOW + 3_600_000],
          ["a running review", NOW - 10 + LEASE_MS],
          ["a tried post", NOW + POST_RETRY_MS],
        ] as const)
          yield* objectWith(ON, (obj, stores) =>
            Effect.gen(function* () {
              const store = Context.get(stores, Store.ReviewStore);
              yield* TestClock.setTime(NOW);
              if (what === "a running review") {
                yield* store.startReview(
                  7 as PrNumber,
                  HEAD,
                  "main",
                  Option.none(),
                  Option.none(),
                  0,
                );
                yield* store.claimReview(LEASE_MS, NOW - 10);
              }
              if (what === "a tried post") {
                const r = yield* store.startReview(
                  7 as PrNumber,
                  HEAD,
                  "main",
                  Option.none(),
                  Option.none(),
                  0,
                );
                const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, 1));
                yield* store.concludeReview(
                  c.id,
                  { kind: "claim", claim: c.claim },
                  {
                    kind: "done",
                    done: {
                      status: "failed",
                      error: Option.some("the run failed"),
                      refused: false,
                      ranOut: Option.none(),
                      summary: "",
                      findings: [],
                      asked: [],
                    },
                    settles: [],
                  },
                  2,
                );
                expect(yield* store.postTried(r.id, 1, NOW)).toBe(true);
              }
              fixture.alarm = NOW + 3_600_000;
              fixture.sets = [];
              expect(yield* obj.start(42, 6_000), what).toBe("armed");
              expect(fixture.alarm, what).toBe(armed);
            }),
          );
      }),
  );

  it.effect(
    "an author's retry whose alarm cannot be set is not kept: it fails, the review as it was",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          const store = Context.get(stores, Store.ReviewStore);
          yield* TestClock.setTime(NOW);
          const c = yield* failedReview(store);
          fixture.alarm = null;
          fixture.setFails = true;
          const retried = yield* Effect.exit(obj.retryForAuthor(42, 7, HEAD, "main", 5));
          fixture.setFails = false;
          expect(retried._tag).toBe("Failure");
          expect(Option.getOrThrow(yield* store.review(c.id)).status).toBe("failed");
        }),
      ),
  );

  it.effect(
    "an author's post retry whose alarm cannot be set is not kept: it fails, the post still given up",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          const store = Context.get(stores, Store.ReviewStore);
          const repoStore = Context.get(stores, Store.RepoStore);
          yield* TestClock.setTime(NOW);
          const c = yield* givenUpReview(store);
          yield* queued(repoStore);
          fixture.alarm = null;
          fixture.setFails = true;
          const retried = yield* Effect.exit(obj.retryPostForAuthor(42, 7, HEAD, "main", 5));
          fixture.setFails = false;
          expect(retried._tag).toBe("Failure");
          const r = Option.getOrThrow(yield* store.review(c.id));
          expect([r.postEnded, r.postDue, r.attempts]).toEqual(["given_up", undefined, 0]);
          expect(yield* store.postsDue).toEqual([]);
          const kinds = (yield* repoStore.events(Option.some(7 as PrNumber), 50)).map(
            (e) => e.kind,
          );
          expect(kinds).not.toContain("review-post-retried");
        }),
      ),
  );

  it.effect("a limit kept that does not read as a time holds nothing back", () =>
    objectWith(ON, (obj, stores) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        yield* failedReview(Context.get(stores, Store.ReviewStore));
        yield* Context.get(stores, Store.RepoStore).setMeta("rate_limit_until", "not-a-time");
        fixture.alarm = null;
        yield* obj.retryForAuthor(42, 7, HEAD, "main", 5);
        expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
      }),
    ),
  );

  it.effect("an alarm pending at the very time the work calls for is not set again", () =>
    objectWith(ON, (obj, stores) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        yield* failedReview(Context.get(stores, Store.ReviewStore));
        fixture.alarm = NOW + ALARM_FLOOR_MS;
        fixture.sets = [];
        expect(yield* obj.retryForAuthor(42, 7, HEAD, "main", 5)).toBe(true);
        expect([fixture.alarm, fixture.sets]).toEqual([NOW + ALARM_FLOOR_MS, []]);
      }),
    ),
  );

  it.effect(
    "a handler whose first commit fails is no longer running: an overdue alarm outside it is not moved later",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          const repoStore = Context.get(stores, Store.RepoStore);
          yield* TestClock.setTime(NOW);
          // The queue's commit sets the limit's time: the set fails, the handler with it.
          yield* repoStore.setMeta("rate_limit_until", String(NOW + 60_000));
          yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
          fixture.answer = Effect.succeed({ next: Option.none(), limitedUntil: Option.none() });
          fixture.alarm = NOW;
          fixture.setFails = true;
          const ran = yield* Effect.exit(obj.alarm());
          fixture.setFails = false;
          fixture.answer = undefined;
          expect(ran._tag).toBe("Failure");
          yield* failedReview(Context.get(stores, Store.ReviewStore));
          fixture.alarm = NOW - 5_000;
          fixture.sets = [];
          expect(yield* obj.retryForAuthor(42, 7, HEAD, "main", 5)).toBe(true);
          expect([fixture.alarm, fixture.sets]).toEqual([NOW - 5_000, []]);
        }),
      ),
  );

  it.effect(
    "a set that fails while the alarm runs does not count as set: the firing alarm's own time still gives way",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          const repoStore = Context.get(stores, Store.RepoStore);
          yield* TestClock.setTime(NOW);
          yield* failedReview(Context.get(stores, Store.ReviewStore));
          yield* repoStore.setMeta("rate_limit_until", String(NOW + 60_000));
          yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
          fixture.answer = Effect.succeed({ next: Option.none(), limitedUntil: Option.none() });
          // A retry while the queue's steps run, its alarm's set failing: the retry not kept.
          fixture.afterRan = Effect.gen(function* () {
            fixture.setFails = true;
            const retried = yield* Effect.exit(obj.retryForAuthor(42, 7, HEAD, "main", 5));
            fixture.setFails = false;
            expect(retried._tag).toBe("Failure");
          });
          fixture.alarm = NOW;
          yield* obj.alarm();
          fixture.afterRan = undefined;
          fixture.answer = undefined;
          // The queue's commit sets its own time over the firing alarm's.
          expect(fixture.alarm).toBe(NOW + 60_000);
        }),
      ),
  );

  it.effect(
    "an alarm the queue's commit kept stands through the review's wake, though the clock passes it: a delivery's later retry does not move it",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          const { named, deliveries } = yield* awaiting(obj, stores, false);
          const failed = { kind: "failed", why: "the runner restarted" } as const;
          fixture.answer = Effect.gen(function* () {
            yield* TestClock.adjust(10_000);
            yield* deliveries.reviewed(named, failed, HEAD, keptOf(failed, "main", null, []));
            return { next: Option.none(), limitedUntil: Option.none() };
          });
          // A later alarm pending as the alarm runs: the queue's commit keeps it, setting nothing.
          fixture.alarm = NOW + 5_000;
          fixture.sets = [];
          yield* obj.alarm();
          fixture.answer = undefined;
          expect([fixture.alarm, fixture.sets]).toEqual([NOW + 5_000, []]);
        }),
      ),
  );

  it.effect(
    "what one alarm's commit kept is forgotten by the next: a retry while it runs, on a quiet repo, still leaves an alarm",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          const quiet = { next: Option.none(), limitedUntil: Option.none() };
          yield* TestClock.setTime(NOW);
          // The first alarm keeps a later one pending, setting nothing.
          fixture.answer = Effect.succeed(quiet);
          fixture.alarm = NOW + 5_000;
          yield* obj.alarm();
          expect(fixture.alarm).toBe(NOW + 5_000);
          // That one fires; a retry lands as the review's wake runs.
          yield* TestClock.setTime(NOW + 5_000);
          yield* failedReview(Context.get(stores, Store.ReviewStore));
          fixture.answer = Effect.as(obj.retryForAuthor(42, 7, HEAD, "main", 5), quiet);
          fixture.sets = [];
          yield* obj.alarm();
          fixture.answer = undefined;
          expect(fixture.alarm).toBe(NOW + 5_000 + ALARM_FLOOR_MS);
        }),
      ),
  );

  /** The queue's next wake-up alone at `at`: its lane's, no other. */
  const queueNextAt = (stores: Context.Context<Store.QueueStore>, at: number) =>
    Effect.gen(function* () {
      const queue = Context.get(stores, Store.QueueStore);
      yield* queue.disarm("wake");
      yield* queue.disarm("lane:main");
      yield* queue.armBy("lane:main", at);
    });
  /** A webhook the object has heard already: it hands the queue nothing new. */
  const again = (obj: Obj) => Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));

  it.effect(
    "a webhook's wake-up keeps a review's alarm that stands: overdue outside the alarm, or armed while it runs and since passed",
    () =>
      Effect.gen(function* () {
        // Outside the alarm: a review's alarm overdue, the webhook told again.
        yield* objectWith(ON, (obj, stores) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(NOW);
            yield* again(obj);
            yield* queueNextAt(stores, NOW + 600_000);
            yield* failedReview(Context.get(stores, Store.ReviewStore));
            fixture.alarm = NOW - 4_000;
            expect(yield* obj.retryForAuthor(42, 7, HEAD, "main", 5)).toBe(true);
            yield* again(obj);
            expect(fixture.alarm).toBe(NOW - 4_000);
          }),
        );
        // While the alarm runs: a retry arms it, the clock passes that time, the webhook again.
        yield* objectWith(ON, (obj, stores) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(NOW);
            yield* again(obj);
            yield* queueNextAt(stores, NOW + 600_000);
            yield* failedReview(Context.get(stores, Store.ReviewStore));
            fixture.answer = Effect.gen(function* () {
              yield* obj.retryForAuthor(42, 7, HEAD, "main", 5);
              yield* TestClock.adjust(5_000);
              yield* again(obj);
              return { next: Option.none(), limitedUntil: Option.none() };
            });
            fixture.alarm = NOW;
            yield* obj.alarm();
            fixture.answer = undefined;
            expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
          }),
        );
      }),
  );

  it.effect(
    "the queue alone: an overdue alarm a webhook meets outside the alarm is kept; it runs once, finds nothing, and sets the queue's later time",
    () =>
      objectWith(OFF, (obj, stores) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          yield* again(obj);
          yield* queueNextAt(stores, NOW + 600_000);
          fixture.alarm = NOW - 4_000;
          fixture.sets = [];
          yield* again(obj);
          // Kept, where it once gave way to the queue's later time.
          expect([fixture.alarm, fixture.sets]).toEqual([NOW - 4_000, []]);
          // It fires: one run, and the queue's later time set.
          yield* obj.alarm();
          expect(fixture.alarm).toBe(NOW + 600_000);
          // Not again: no alarm at or before now remains.
          expect(fixture.alarm).toBeGreaterThan(NOW);
        }),
      ),
  );

  it.effect(
    "the queue alone: a time a webhook set while the alarm ran, since passed, is kept over a second's later one; it runs once and sets the queue's later time",
    () =>
      objectWith(OFF, (obj, stores) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          yield* again(obj);
          yield* queueNextAt(stores, NOW + 1_000);
          fixture.afterRan = Effect.gen(function* () {
            yield* again(obj);
            expect(fixture.alarm).toBe(NOW + 1_000);
            yield* TestClock.adjust(5_000);
            yield* queueNextAt(stores, NOW + 600_000);
            yield* again(obj);
          });
          fixture.alarm = NOW;
          yield* obj.alarm();
          fixture.afterRan = undefined;
          // Kept, though passed, where the second once set the queue's later time over it.
          expect(fixture.alarm).toBe(NOW + 1_000);
          // It fires: one run, and the queue's later time set.
          yield* obj.alarm();
          expect(fixture.alarm).toBe(NOW + 600_000);
          // Not again: no alarm at or before now remains.
          expect(fixture.alarm).toBeGreaterThan(NOW + 5_000);
        }),
      ),
  );

  it.effect(
    "a job's fact keeps the alarm that stands: an overdue one is not pushed to the queue's later time",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          fixture.port = undefined;
          yield* Effect.ignore(obj.notice("{}"));
          yield* TestClock.setTime(NOW);
          yield* again(obj);
          yield* queueNextAt(stores, NOW + 600_000);
          const port = fixture.port as {
            readonly extended: (id: string, until: number) => Effect.Effect<void, unknown>;
          };
          fixture.alarm = NOW - 4_000;
          fixture.sets = [];
          // A runner's lease extended, for a job the queue does not hold: the fact changes nothing.
          yield* port.extended("no-such-job", NOW + 3_600_000);
          expect([fixture.alarm, fixture.sets]).toEqual([NOW - 4_000, []]);
          // With no alarm pending, the queue's next.
          fixture.alarm = null;
          yield* port.extended("no-such-job", NOW + 3_600_000);
          expect(fixture.alarm).toBe(NOW + 600_000);
        }),
      ),
  );

  it.effect(
    "a webhook, or a job's fact, that calls for nothing while the alarm runs sets nothing: the firing alarm's own time is not set again",
    () =>
      objectWith(ON, (obj, stores) =>
        Effect.gen(function* () {
          fixture.port = undefined;
          yield* Effect.ignore(obj.notice("{}"));
          const port = fixture.port as {
            readonly extended: (id: string, until: number) => Effect.Effect<void, unknown>;
          };
          yield* TestClock.setTime(NOW);
          yield* again(obj);
          const queue = Context.get(stores, Store.QueueStore);
          yield* queue.disarm("wake");
          fixture.answer = Effect.gen(function* () {
            yield* again(obj);
            yield* port.extended("no-such-job", NOW + 3_600_000);
            return { next: Option.none(), limitedUntil: Option.none() };
          });
          fixture.alarm = NOW;
          fixture.sets = [];
          yield* obj.alarm();
          fixture.answer = undefined;
          expect(fixture.sets).toEqual([]);
        }),
      ),
  );
});
