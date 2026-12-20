// A review's run the model provider would not run, end to end through a repository's real object
// with billing on: its fair-use count taken back as the Rust's `counted` takes it back, with the
// proxy's record of the run the judge. Its world is the first end-to-end file's
// (`reviewEndToEnd.test.ts`): the object over its real stores, the workspace's stores and vault
// real on SQLite, GitHub and the runners scripted, the clock the test's, and only the object's own
// entry points driven.
import { generateKeyPairSync } from "node:crypto";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoConfig, RepoName } from "@mergeloop/core";
import { GitHub, GitHubBudgetExceeded, GitHubRateLimited, RequestCount } from "@mergeloop/github";
import { InstanceDefaults, RUST_DEFAULTS } from "@mergeloop/handlers";
import { Sender } from "@mergeloop/sandbox";
import * as Store from "@mergeloop/store";
import { apiKeySecret, Scope, Vault } from "@mergeloop/vault";
import { DoorMessage } from "@mergeloop/webhooks";
import {
  Batch,
  Billing as BillingStore,
  migrate,
  primaryServices,
  Workspaces,
} from "@mergeloop/workspace";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { Scope as EffectScope } from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { Fake } from "../../../packages/queue/test/support/FakeGitHub.ts";
import { delivered, failure, output } from "../../../packages/requester/test/support.ts";
import { HEAD, makeWorld } from "../../../packages/review/test/support/world.ts";
import { REVIEW_REQUESTS_PER_ALARM } from "../src/LiveReviewWake.ts";
import type { AppNow, appClients } from "../src/QueueEnv.ts";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const fixture = vi.hoisted(() => ({
  construct: undefined as unknown,
  store: undefined as unknown,
  app: undefined as unknown,
  /** The workspace's stores and vault, one database for the whole test. */
  workspace: undefined as unknown,
  /** The App's clients the object builds, for installation 7. */
  clients: undefined as unknown,
  runners: undefined as unknown,
  alarm: null as number | null,
  sets: [] as Array<number>,
  /** Until when GitHub refuses the review's calls for its rate limit; 0 for never. */
  reviewLimitedUntil: 0,
  /** Whether the next review wake finds its request budget all but spent. */
  spendReview: false,
  /** The real `appClients`, which the object's is mocked over. */
  appClients: undefined as unknown,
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
  D1: () => Effect.succeed({}),
}));
vi.mock("../src/QueueStore.ts", async (original) => ({
  ...(await original<typeof import("../src/QueueStore.ts")>()),
  buildStore: () => Effect.sync(() => fixture.store),
}));
vi.mock("../src/Services.ts", async (original) => ({
  ...(await original<typeof import("../src/Services.ts")>()),
  storesOn: () => Layer.succeedContext(fixture.workspace as Context.Context<never>),
}));
vi.mock("../src/QueueEnv.ts", async (original) => {
  const actual = await original<typeof import("../src/QueueEnv.ts")>();
  fixture.appClients = actual.appClients;
  return {
    ...actual,
    readApp: Effect.sync(() => fixture.app as AppNow),
    appClients: (_app: unknown, installationId: number) =>
      installationId === 7
        ? Effect.sync(() => fixture.clients as never)
        : Effect.die(`no clients for installation ${installationId}`),
  };
});

import { GITHUB_REQUESTS_PER_ALARM } from "../src/RepoQueue.ts";

type Obj = {
  readonly alarm: () => Effect.Effect<void>;
  readonly deliver: (m: unknown) => Effect.Effect<unknown, unknown>;
  readonly start: (repoId: number, delayMs: number) => Effect.Effect<string, unknown>;
  readonly notice: (text: string) => Effect.Effect<string, unknown>;
  readonly retryForAuthor: (
    repoId: number,
    pr: number,
    head: string,
    max: number,
  ) => Effect.Effect<boolean, unknown>;
};

const REPO = Option.getOrThrow(RepoName.parse("o/r"));

/** Whether a call ran on the review's side: under its wake's counter, or a share of it. */
const reviewSide = (limit: number | undefined): boolean =>
  limit !== undefined && limit <= REVIEW_REQUESTS_PER_ALARM;
const PR = 7 as PrNumber;
const TRUNK = "c".repeat(40);

/** The scripted runners: each start held by its key, each result as the test tells it. */
const scriptedRunners = () => {
  const asked: Array<{ readonly key: string; readonly request: unknown }> = [];
  const results = new Map<string, unknown>();
  const acked: Array<string> = [];
  /** While on, each start is refused for now: the runner at capacity. */
  const refusing = { on: false };
  const namespace = {
    getByName: (key: string) => ({
      // The attempt it holds a result for, as a runner that ran it reports it; else none.
      status: () =>
        Effect.sync(() => {
          const held = results.get(`${key}#1`) as
            | { readonly delivered: { readonly attempt: number; readonly digest: string } }
            | undefined;
          return held === undefined
            ? undefined
            : {
                attempt: held.delivered.attempt,
                digest: held.delivered.digest,
                state: "Running:working",
              };
        }),
      start: (input: unknown) =>
        Effect.sync(() => {
          asked.push({ key, request: input });
          return refusing.on
            ? { _tag: "Refused", reason: "AtCapacity" }
            : { _tag: "Accepted", acceptedAt: 0 };
        }),
      result: (attempt: number) =>
        Effect.sync(() => results.get(`${key}#${attempt}`) ?? { _tag: "None" }),
      cancel: () => Effect.void,
      ack: (attempt: number) => Effect.sync(() => void acked.push(`${key}#${attempt}`)),
    }),
  };
  return { namespace, asked, results, acked, refusing };
};

/** The world one test runs in: GitHub, the runners, the workspace, the object. */
interface Setting {
  readonly review?: string;
  /** Stripe's bindings set: billing on. */
  readonly billing?: boolean;
  /** The repo private, as GitHub and the workspace's row have it. */
  readonly private?: boolean;
  /** The PR behind its trunk: the queue rebases it first. */
  readonly behind?: boolean;
}

const worldWith = (env: Setting) =>
  Effect.gen(function* () {
    const gh = new Fake((s) => {
      s.trunk = TRUNK;
      s.addPr(PR);
      s.push(PR, HEAD);
      s.private = env.private === true;
      if (env.behind === true) {
        // Behind its trunk, and the branch's rules ask it up to date: rebased before it merges.
        s.behind = [HEAD];
        s.strict = true;
      }
    });
    /** The review's requests GitHub answers with a 500, by name, as the test adds them. */
    const failing = new Set<string>();
    const scripted = makeWorld({ fail500On: failing });
    /** Each call the fake GitHub took: the request ceiling of the counter it ran under, and its name. */
    const calls: Array<readonly [number | undefined, string]> = [];
    const github = Context.get(
      yield* Layer.build(
        gh.layer(
          (name, _args, call) =>
            Effect.andThen(
              Effect.flatMap(Clock.currentTimeMillis, (now) =>
                RequestCount.use(
                  (c): Effect.Effect<void, GitHubBudgetExceeded | GitHubRateLimited> => {
                    calls.push([c.limit, name]);
                    // One GitHub: the PR's unresolved threads are those the review's side holds.
                    for (const [n, pr] of gh.state.prs)
                      if (n === PR)
                        pr.unresolvedThreads = scripted.threads.filter((t) => !t.isResolved).length;
                    // The review's side: its wake's counter, or the share of it its replies run under.
                    const review = reviewSide(c.limit);
                    if (review && now < fixture.reviewLimitedUntil)
                      return Effect.fail(
                        new GitHubRateLimited({
                          until: DateTime.makeUnsafe(fixture.reviewLimitedUntil),
                        }),
                      );
                    if (review && fixture.spendReview) {
                      fixture.spendReview = false;
                      c.count = Math.max(c.count, (c.limit ?? 0) - 1);
                    }
                    // Each call one request, counted as GitHub's client counts it.
                    if (c.limit !== undefined && c.count >= c.limit)
                      return Effect.fail(new GitHubBudgetExceeded(c.limit));
                    c.count += 1;
                    return Effect.void;
                  },
                ),
              ),
              call,
              // The fake's own failures and GitHub's are one: the call's error type holds both.
            ) as typeof call,
        ),
      ),
      GitHub,
    );
    const app = { creds: { id: 1, pem: Redacted.make(PEM) }, webhookSecret: true };
    const real = yield* Effect.provide(
      (fixture.appClients as typeof appClients)(app as unknown as AppNow, 7),
      scripted.http,
    );
    fixture.clients = { ...real, github };
    fixture.app = app;
    const runners = scriptedRunners();
    fixture.runners = runners.namespace;
    // The workspace: repository 42 of installation 7, on, public, a key for the review's model.
    const workspace = yield* Layer.build(
      Layer.mergeAll(
        Vault.layerFromKeys(Redacted.make(KEY)),
        Layer.succeed(InstanceDefaults, RUST_DEFAULTS),
      ).pipe(
        Layer.provideMerge(Layer.mergeAll(primaryServices, Workspaces.layer)),
        Layer.provideMerge(Layer.effectDiscard(migrate)),
        Layer.provideMerge(Batch.sqlite),
        Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      ),
    );
    fixture.workspace = workspace;
    const w = Context.get(workspace, Workspaces);
    yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(true), 0);
    yield* w.setRepoRead(7, 42, env.private === true, []);
    const [provider] = RepoConfig.agentModel(RUST_DEFAULTS.agent, "review");
    yield* Context.get(workspace, Vault).set(
      Scope.installation(7),
      apiKeySecret(provider),
      "sk-fake-review",
    );
    // The object's own stores.
    const context = yield* Layer.build(
      Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      ),
    );
    const store = Context.get(context, Store.RepoStore);
    yield* store.setMeta("door.repo_id", "42");
    fixture.alarm = null;
    fixture.sets = [];
    fixture.store = {
      context,
      store,
      alarms: {
        get: Effect.sync(() => fixture.alarm),
        set: (at: number) =>
          Effect.sync(() => {
            fixture.alarm = at;
            fixture.sets.push(at);
          }),
      },
    };
    fixture.reviewLimitedUntil = 0;
    fixture.spendReview = false;
    const self = {
      obj: yield* objectOf(env),
      gh,
      scripted,
      failing,
      runners,
      context,
      workspace,
      calls,
    };
    return self;
  });

/** The deployment's settings: the queue and the sandbox on, the review as `review` says. */
const deployment = (review: string | undefined, billing = false) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        MERGELOOP_QUEUE: "true",
        MERGELOOP_PUBLIC_URL: "https://mergeloop.example.com",
        MERGELOOP_SECRET_KEY: KEY,
        MERGELOOP_SANDBOX: "true",
        ...(review === undefined ? {} : { MERGELOOP_REVIEW: review }),
        ...(billing
          ? {
              MERGELOOP_STRIPE_SECRET_KEY: "sk_test_fake_key",
              MERGELOOP_STRIPE_WEBHOOK_SECRET: "whsec_fake_secret",
              MERGELOOP_STRIPE_PRICE: "price_fake",
            }
          : {}),
      },
    }),
  );

/** The object as the platform builds it, over the stores it had: a new activation. */
const objectOf = (env: Setting) =>
  Effect.gen(function* () {
    const initialize = fixture.construct as Effect.Effect<Effect.Effect<Obj>>;
    const outer = yield* initialize.pipe(
      Effect.provideService(Cloudflare.DurableObjectState, {} as never),
    );
    return yield* outer.pipe(Effect.provideService(RuntimeContext, {} as never));
  }).pipe(Effect.provide(deployment(env.review, env.billing === true)));

/** A webhook: PR `number` labelled for the queue. */
const labelled = (number: PrNumber, delivery: string) =>
  Schema.encodeSync(DoorMessage)({
    delivery,
    repoId: 42,
    repo: REPO,
    installationId: 7,
    changes: [],
    pushed: Option.none(),
    labeled: Option.some({ number, label: "mergeloop" }),
    forkLabeled: Option.none(),
    unlabeled: Option.none(),
    labelChanged: [],
    replied: Option.none(),
  });

type World = Effect.Success<ReturnType<typeof worldWith>>;

/** What one alarm did: when it ran, GitHub's writes, the review's requests, each side's calls. */
interface Fired {
  readonly at: number;
  readonly next: number | null;
  readonly writes: ReadonlyArray<ReadonlyArray<unknown>>;
  readonly reviewHttp: ReadonlyArray<string>;
  readonly queueCalls: number;
  readonly reviewCalls: number;
  readonly statements: number;
  readonly asked: number;
}

/** The alarm, at its time: the clock moved to it, then run, and what it did. */
const fire = (w: World) =>
  Effect.gen(function* () {
    const at = fixture.alarm;
    if (at === null) return yield* Effect.die("no alarm is set");
    yield* TestClock.setTime(Math.max(at, yield* Clock.currentTimeMillis));
    const marks = [w.gh.log.length, w.scripted.seen.length, w.calls.length, w.runners.asked.length];
    let statements = 0;
    yield* w.obj.alarm().pipe(
      Effect.provideService(Statement.CurrentTransformer, (st) =>
        Effect.sync(() => {
          statements += 1;
          return st;
        }),
      ),
    );
    const calls = w.calls.slice(marks[2]);
    const fired: Fired = {
      at: yield* Clock.currentTimeMillis,
      next: fixture.alarm,
      writes: w.gh.log.slice(marks[0]),
      reviewHttp: w.scripted.seen.slice(marks[1]),
      queueCalls: calls.filter(([limit]) => !reviewSide(limit)).length,
      reviewCalls: calls.filter(([limit]) => reviewSide(limit)).length,
      statements,
      asked: w.runners.asked.length - (marks[3] ?? 0),
    };
    return fired;
  });

/** The `n`th run the runners were asked for (from 0), told back ended as `ended`, by its notice. */
const tell = (
  w: World,
  n: number,
  ended: { readonly summary: string; readonly findings: ReadonlyArray<unknown> } | "failed",
  metered: unknown = null,
) =>
  Effect.gen(function* () {
    const ask = w.runners.asked[n];
    if (ask === undefined) return yield* Effect.die(`no run ${n} was asked`);
    const done = delivered(
      ask.request as never,
      ended === "failed"
        ? failure("Lost", "the runner restarted")
        : output((ask.request as { readonly expectedHead: string }).expectedHead),
      (ended === "failed" ? null : { outcome: { type: "done" }, events: [] }) as never,
      "review",
    );
    const told = { ...(ended === "failed" ? done : { ...done, review: ended }), metered };
    w.runners.results.set(`${ask.key}#${told.attempt}`, { _tag: "Delivered", delivered: told });
    return yield* w.obj.notice(Sender.encode({ who: told.who, attempt: told.attempt }));
  });

/** The `n`th run asked, told back as `result` with what `ran` says of it, under `tag`'s requester. */
const tellAs = (w: World, n: number, result: unknown, ran: unknown, tag: string, extra = {}) =>
  Effect.gen(function* () {
    const ask = w.runners.asked[n];
    if (ask === undefined) return yield* Effect.die(`no run ${n} was asked`);
    const told = {
      ...delivered(ask.request as never, result as never, ran as never, tag),
      ...extra,
    };
    w.runners.results.set(`${ask.key}#${told.attempt}`, { _tag: "Delivered", delivered: told });
    return yield* w.obj.notice(Sender.encode({ who: told.who, attempt: told.attempt }));
  });

/** Alarms fired until `done` holds, at most `max`: each fired. */
const until = (w: World, done: () => boolean, max = 40) =>
  Effect.gen(function* () {
    const out: Array<Fired> = [];
    for (let i = 0; i < max && !done(); i++) out.push(yield* fire(w));
    return out;
  });

/** Each write of a run, as one line: its call, then each of its plain arguments, its text last. */
const lines = (fs: ReadonlyArray<Fired>) =>
  fs.flatMap((f) =>
    f.writes.map((x) => {
      const [name, ...args] = x;
      if (name === "createLabel") return `createLabel ${(args[0] as { name: string }).name}`;
      return [name, ...args.filter((a) => typeof a === "string" || typeof a === "number")].join(
        " ",
      );
    }),
  );

/** Rows in the object's review tables, each. */
const reviewRows = (w: World) =>
  Effect.gen(function* () {
    const sql = Context.get(w.context, SqlClient.SqlClient);
    const out: Record<string, number> = {};
    for (const table of ["reviews", "review_findings", "review_questions", "review_attempts"]) {
      const [row] = yield* sql.unsafe<{ n: number }>(`SELECT count(*) AS n FROM ${table}`);
      out[table] = row?.n ?? -1;
    }
    return out;
  });

const status = (w: World) =>
  Effect.map(Context.get(w.context, Store.ReviewStore).latestReview(PR), (r) =>
    Option.getOrUndefined(Option.map(r, (x) => x.status)),
  );
const CLEAN = { summary: "it reads well", findings: [] };
const ADDED = [
  "createLabel mergeloop",
  "createLabel mergeloop:priority",
  "createLabel mergeloop:failed",
  "stickyComment 7 Added to the queue. Waiting in its place.",
];
const merged = (head: string) => [
  `merge 7 ${head} merge`,
  "removeLabel 7 mergeloop",
  "removeLabel 7 mergeloop:priority",
  "removeLabel 7 mergeloop:failed",
  "stickyComment 7 Merged as merge-7.",
];
const released = (head: string) => [
  `approve 7 ${head} MergeLoop's review approves \`${head.slice(0, 7)}\`: nothing it found holds this PR.`,
  "stickyComment 7 No longer on hold. Waiting in its place in the queue.",
  "stickyComment 7 Rebasing onto `main`.",
  `stickyComment 7 Rebased to ${head}. Waiting for checks.`,
];

/** The workspace's fair-use rows, by kind. */
const fairUse = (w: World) =>
  Effect.map(
    Context.get(w.workspace as Context.Context<SqlClient.SqlClient>, SqlClient.SqlClient).unsafe<{
      kind: string;
      n: number;
    }>("SELECT kind, count(*) AS n FROM fair_use GROUP BY kind ORDER BY kind"),
    (rows) => Object.fromEntries(rows.map((r) => [r.kind, r.n])),
  );
/** A test in `setting`: the deployment's bindings there for every call, as the platform's are. */
const inSetting = <A, E>(setting: Setting, body: Effect.Effect<A, E, EffectScope>) =>
  Effect.scoped(body).pipe(Effect.provide(deployment(setting.review, setting.billing === true)));

/** The workspace's plan for installation 7: a live subscription. */
const subscribe = (w: World) =>
  Context.get(w.workspace as Context.Context<BillingStore>, BillingStore).setSubscription(7, {
    customer: "cus_test",
    id: "sub_test",
    item: "si_test",
    status: "active",
    quantity: 1,
    trialEnd: Option.none(),
  });
/** A request's requester id, as the runner was asked. */
const requester = (w: World, n: number) =>
  (w.runners.asked[n]?.request as { readonly requesterId: string } | undefined)?.requesterId;
/** Each alarm within the queue's 900 GitHub requests and the review's 400. */
const withinBudgets = (fs: ReadonlyArray<Fired>) => {
  for (const f of fs) {
    expect(f.queueCalls, `${f.at}`).toBeLessThanOrEqual(GITHUB_REQUESTS_PER_ALARM);
    expect(f.reviewCalls + f.reviewHttp.length, `${f.at}`).toBeLessThanOrEqual(
      REVIEW_REQUESTS_PER_ALARM,
    );
  }
};
const PUBLIC = { review: "true", billing: true } as const;

/** The proxy's record of a run the provider refused and never answered. */
const REFUSED = {
  unit: "usd",
  amount: 0,
  tokens: { input: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 0 },
  model: "claude-x",
  refusals: 1,
  responses: 0,
  cut: 0,
} as const;
/** The proxy's record of a run whose model answered, after a refusal. */
const ANSWERED = { ...REFUSED, amount: 0.5, responses: 3 } as const;
/** What the runner tells of a run whose agent the provider would not run. */
const NOT_STARTED = failure("NotStarted", "the provider would not run its agent");
const UNAVAILABLE = {
  outcome: { type: "unavailable", reason: "the provider refused" },
  events: [],
};

/** Run `n` told as one the provider would not run, the proxy's record `metered`. */
const notRun = (w: World, n: number, metered: unknown = REFUSED) =>
  tellAs(w, n, NOT_STARTED, UNAVAILABLE, "review", { metered });

/** The workspace's recorded runs: each run's key and task. */
const runsKept = (w: World) =>
  Context.get(w.workspace as Context.Context<SqlClient.SqlClient>, SqlClient.SqlClient).unsafe<{
    task: string;
  }>("SELECT task FROM runs ORDER BY rowid");

describe("a review's run the provider would not run, billing on", () => {
  it.effect(
    "its count taken back as its delivery is taken, its spend recorded as the review's; told again, nothing more; its retry counted and run",
    () =>
      inSetting(
        PUBLIC,
        Effect.gen(function* () {
          const w = yield* worldWith(PUBLIC);
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          const start = yield* until(w, () => w.runners.asked.length > 0);
          expect(lines(start)).toEqual(ADDED);
          expect(yield* fairUse(w)).toEqual({ job: 1, pr: 1 });
          expect(yield* notRun(w, 0)).toBe("acked");
          expect(yield* fairUse(w)).toEqual({ pr: 1 });
          expect(yield* runsKept(w)).toEqual([{ task: "review" }]);
          // Told again: the store changes nothing, and the count, gone, is not taken twice.
          const before = yield* reviewRows(w);
          expect(yield* notRun(w, 0)).toBe("acked");
          expect(yield* fairUse(w)).toEqual({ pr: 1 });
          expect(yield* reviewRows(w)).toEqual(before);
          // Its retry: asked as an attempt of its own, counted, and run.
          const retry = yield* until(w, () => w.runners.asked.length > 1);
          expect(requester(w, 1)).toBe("r/7/1/2");
          expect(yield* fairUse(w)).toEqual({ job: 1, pr: 1 });
          expect(yield* tell(w, 1, CLEAN)).toBe("acked");
          const rest = yield* until(w, () => w.gh.state.merged.length > 0);
          // Nothing written for the run not run: the retry's review, as any other.
          expect(lines([...retry, ...rest])).toEqual([
            "dismissReviewsMarked 7 Nothing it asked for holds since the review of `bbbbbbb`.",
            ...released(HEAD),
            ...merged(HEAD),
          ]);
          expect(yield* fairUse(w)).toEqual({ job: 1, pr: 1 });
          withinBudgets([...retry, ...rest]);
        }),
      ),
  );

  it.effect(
    "given up after three runs the provider would not run: none counted, the review failed",
    () =>
      inSetting(
        PUBLIC,
        Effect.gen(function* () {
          const w = yield* worldWith(PUBLIC);
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          for (let n = 0; n < 3; n++) {
            yield* until(w, () => w.runners.asked.length > n);
            expect(yield* fairUse(w), `${n}`).toEqual({ job: 1, pr: 1 });
            expect(yield* notRun(w, n), `${n}`).toBe("acked");
            expect(yield* fairUse(w), `${n}`).toEqual({ pr: 1 });
          }
          yield* until(w, () => false, 3);
          expect(w.runners.asked.map((_, n) => requester(w, n))).toEqual([
            "r/7/1/1",
            "r/7/1/2",
            "r/7/1/3",
          ]);
          expect(yield* status(w)).toBe("failed");
          expect(yield* fairUse(w)).toEqual({ pr: 1 });
        }),
      ),
  );

  it.effect(
    "its repository's visibility not known: its notice fails and its count stands; known again, taken back",
    () =>
      inSetting(
        PUBLIC,
        Effect.gen(function* () {
          const w = yield* worldWith(PUBLIC);
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          const sql = Context.get(
            w.workspace as Context.Context<SqlClient.SqlClient>,
            SqlClient.SqlClient,
          );
          yield* sql.unsafe("UPDATE repos SET private = NULL WHERE repo_id = 42");
          expect(Exit.isFailure(yield* Effect.exit(notRun(w, 0)))).toBe(true);
          expect(yield* fairUse(w)).toEqual({ job: 1, pr: 1 });
          yield* sql.unsafe("UPDATE repos SET private = 0 WHERE repo_id = 42");
          expect(yield* notRun(w, 0)).toBe("acked");
          expect(yield* fairUse(w)).toEqual({ pr: 1 });
        }),
      ),
  );

  it.effect(
    "the runner's word alone takes nothing back: the proxy's record shows the model answered",
    () =>
      inSetting(
        PUBLIC,
        Effect.gen(function* () {
          const w = yield* worldWith(PUBLIC);
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          expect(yield* notRun(w, 0, ANSWERED)).toBe("acked");
          expect(yield* fairUse(w)).toEqual({ job: 1, pr: 1 });
          // With no record of the proxy's at all: nothing to judge by, the count stands.
          yield* until(w, () => w.runners.asked.length > 1);
          expect(yield* notRun(w, 1, null)).toBe("acked");
          expect(yield* fairUse(w)).toEqual({ job: 2, pr: 1 });
        }),
      ),
  );

  it.effect("a run that ran and failed is not taken back", () =>
    inSetting(
      PUBLIC,
      Effect.gen(function* () {
        const w = yield* worldWith(PUBLIC);
        yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
        yield* until(w, () => w.runners.asked.length > 0);
        expect(
          yield* tellAs(
            w,
            0,
            failure("Unfinished", "it failed"),
            { outcome: { type: "failed", reason: "it failed" }, events: [] },
            "review",
            { metered: ANSWERED },
          ),
        ).toBe("acked");
        expect(yield* fairUse(w)).toEqual({ job: 1, pr: 1 });
        // Its spend recorded, as any run's that ran.
        expect(yield* runsKept(w)).toEqual([{ task: "review" }]);
      }),
    ),
  );

  it.effect("a private repo's: nothing counted, its spend recorded, the review goes on", () => {
    const PRIVATE = { review: "true", billing: true, private: true } as const;
    return inSetting(
      PRIVATE,
      Effect.gen(function* () {
        const w = yield* worldWith(PRIVATE);
        yield* subscribe(w);
        yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
        yield* until(w, () => w.runners.asked.length > 0);
        expect(yield* notRun(w, 0)).toBe("acked");
        expect(yield* fairUse(w)).toEqual({});
        // Its spend recorded, as a private repo's queue job's is.
        expect(yield* runsKept(w)).toEqual([{ task: "review" }]);
        yield* until(w, () => w.runners.asked.length > 1);
        expect(requester(w, 1)).toBe("r/7/1/2");
      }),
    );
  });

  it.effect(
    "a review whose runs all ran: per alarm, the same requests and statements as before",
    () =>
      inSetting(
        PUBLIC,
        Effect.gen(function* () {
          const w = yield* worldWith(PUBLIC);
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          const all = [...(yield* until(w, () => w.runners.asked.length > 0))];
          expect(yield* tell(w, 0, CLEAN)).toBe("acked");
          all.push(...(yield* until(w, () => w.gh.state.merged.length > 0)));
          const per = all.map((f) => ({
            at: f.at,
            queue: f.queueCalls,
            review: f.reviewCalls + f.reviewHttp.length,
            statements: f.statements,
          }));
          // As on `main` before this change, measured by the same test against it, and one statement
          // more each review pass (the PRs replied on, read) and one more each wake (the replies kept
          // too long, dropped).
          expect(per).toEqual([
            { at: 1, queue: 0, review: 0, statements: 43 },
            { at: 10_000, queue: 7, review: 6, statements: 114 },
            { at: 11_000, queue: 0, review: 9, statements: 44 },
            { at: 70_000, queue: 22, review: 0, statements: 189 },
            { at: 85_000, queue: 5, review: 0, statements: 44 },
            { at: 100_000, queue: 5, review: 0, statements: 44 },
            { at: 115_000, queue: 5, review: 0, statements: 44 },
            { at: 130_000, queue: 9, review: 0, statements: 113 },
            { at: 145_000, queue: 5, review: 0, statements: 44 },
            { at: 160_000, queue: 5, review: 0, statements: 44 },
            { at: 175_000, queue: 5, review: 0, statements: 44 },
            { at: 190_000, queue: 26, review: 0, statements: 166 },
          ]);
          withinBudgets(all);
          expect(yield* fairUse(w)).toEqual({ job: 1, pr: 1 });
        }),
      ),
  );
});

/** `self`'s SQLite statements, the object's and the workspace's, counted. */
const statementsOf = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let n = 0;
    const out = yield* self.pipe(
      Effect.provideService(Statement.CurrentTransformer, (st) =>
        Effect.sync(() => {
          n += 1;
          return st;
        }),
      ),
    );
    return { out, statements: n };
  });

describe("a review's run that ran, billing on", () => {
  it.effect(
    "its spend recorded once, under its run's key, with its amount and task; told again, nothing more; no GitHub request",
    () =>
      inSetting(
        PUBLIC,
        Effect.gen(function* () {
          const w = yield* worldWith(PUBLIC);
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          const calls = [w.calls.length, w.gh.log.length, w.scripted.seen.length];
          const told = yield* statementsOf(tell(w, 0, CLEAN, ANSWERED));
          expect(told.out).toBe("acked");
          // Nothing asked of GitHub by the delivery.
          expect([w.calls.length, w.gh.log.length, w.scripted.seen.length]).toEqual(calls);
          const kept = () =>
            Context.get(
              w.workspace as Context.Context<SqlClient.SqlClient>,
              SqlClient.SqlClient,
            ).unsafe("SELECT job_key, attempt, pr, task, amount, responses FROM runs");
          expect(yield* kept()).toEqual([
            {
              job_key: expect.stringMatching(/ r\/7\/1\/1$/),
              attempt: 1,
              pr: 7,
              task: "review",
              amount: 0.5,
              responses: 3,
            },
          ]);
          // Told again: the store changes nothing, and the spend, there already, is not kept twice.
          expect(yield* tell(w, 0, CLEAN, ANSWERED)).toBe("acked");
          expect(yield* kept()).toHaveLength(1);
          expect(yield* fairUse(w)).toEqual({ job: 1, pr: 1 });
          yield* until(w, () => w.gh.state.merged.length > 0);
          expect(w.gh.state.merged).toHaveLength(1);
          // The same delivery with no record of the proxy's, in a world of its own: what the spend
          // adds to a delivery is its write alone.
          const bare = yield* worldWith(PUBLIC);
          yield* Effect.orDie(bare.obj.deliver(labelled(PR, "d1")));
          yield* until(bare, () => bare.runners.asked.length > 0);
          const plain = yield* statementsOf(tell(bare, 0, CLEAN));
          expect(plain.out).toBe("acked");
          expect([plain.statements, told.statements]).toEqual([9, 12]);
        }),
      ),
  );
});
