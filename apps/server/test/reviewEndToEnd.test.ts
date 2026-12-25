// The review end to end through a repository's real object: its own stores real, the workspace's
// stores and vault real on SQLite, the queue's world real (`queueEnv`), the review's live wake
// real. GitHub is scripted: the queue's reads and writes and the review's PR reads by the queue's
// fake GitHub, the review's threads and reviews by the review's scripted repo. The runners are
// scripted: each start taken and held, each result told back by a runner's notice. The clock is
// the test's. Only the object's own entry points are driven: a webhook's delivery, the alarm, a
// runner's notice, an author's retry, and `start`.
import { generateKeyPairSync } from "node:crypto";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoConfig, RepoName } from "@mergeloop/core";
import { GitHub, GitHubBudgetExceeded, GitHubRateLimited, RequestCount } from "@mergeloop/github";
import { InstanceDefaults, RUST_DEFAULTS } from "@mergeloop/handlers";
import { LEASE_MS, POST_RETRY_MS, RETRY_AFTER_MS } from "@mergeloop/review";
import { Sender } from "@mergeloop/sandbox";
import * as Store from "@mergeloop/store";
import { apiKeySecret, Scope, Vault } from "@mergeloop/vault";
import { DoorMessage } from "@mergeloop/webhooks";
import { Batch, migrate, primaryServices, Workspaces } from "@mergeloop/workspace";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { Fake } from "../../../packages/queue/test/support/FakeGitHub.ts";
import { delivered, failure, output } from "../../../packages/requester/test/support.ts";
import { finding, HEAD, makeWorld } from "../../../packages/review/test/support/world.ts";
import { ALARM_FLOOR_MS } from "../src/Hosted.ts";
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

const REPO = Option.getOrThrow(RepoName.parse("o/r"));

/** Whether a call ran on the review's side: under its wake's counter, or a share of it. */
const reviewSide = (limit: number | undefined): boolean =>
  limit !== undefined && limit <= REVIEW_REQUESTS_PER_ALARM;
const PR = 7 as PrNumber;
const TRUNK = "c".repeat(40);
const NEW_HEAD = "d".repeat(40);

/** The scripted runners: each start held by its key, each result as the test tells it. */
const scriptedRunners = () => {
  const asked: Array<{ readonly key: string; readonly request: unknown }> = [];
  const results = new Map<string, unknown>();
  const acked: Array<string> = [];
  const namespace = {
    getByName: (key: string) => ({
      status: () => Effect.succeed(undefined),
      start: (input: unknown) =>
        Effect.sync(() => {
          asked.push({ key, request: input });
          return { _tag: "Accepted", acceptedAt: 0 };
        }),
      result: (attempt: number) =>
        Effect.sync(() => results.get(`${key}#${attempt}`) ?? { _tag: "None" }),
      cancel: () => Effect.void,
      ack: (attempt: number) => Effect.sync(() => void acked.push(`${key}#${attempt}`)),
    }),
  };
  return { namespace, asked, results, acked };
};

/** The world one test runs in: GitHub, the runners, the workspace, the object. */
const worldWith = (env: { readonly review?: string }) =>
  Effect.gen(function* () {
    const gh = new Fake((s) => {
      s.trunk = TRUNK;
      s.addPr(PR);
      s.push(PR, HEAD);
    });
    /** The review's requests GitHub answers with a 500, by name, as the test adds them. */
    const failing = new Set<string>();
    /** The review's writes GitHub refuses for what they ask (422), by name, as the test adds them. */
    const refusing = new Set<string>();
    const scripted = makeWorld({ fail500On: failing, fail422On: refusing });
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
    yield* w.setRepoRead(7, 42, false, []);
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
      refusing,
      runners,
      context,
      workspace,
      calls,
    };
    return self;
  });

/** The deployment's settings: the queue and the sandbox on, the review as `review` says. */
const deployment = (review: string | undefined) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        MERGELOOP_QUEUE: "true",
        MERGELOOP_PUBLIC_URL: "https://mergeloop.example.com",
        MERGELOOP_SECRET_KEY: KEY,
        MERGELOOP_SANDBOX: "true",
        ...(review === undefined ? {} : { MERGELOOP_REVIEW: review }),
      },
    }),
  );

/** The object as the platform builds it, over the stores it had: a new activation. */
const objectOf = (env: { readonly review?: string }) =>
  Effect.gen(function* () {
    const initialize = fixture.construct as Effect.Effect<Effect.Effect<Obj>>;
    const outer = yield* initialize.pipe(
      Effect.provideService(Cloudflare.DurableObjectState, {} as never),
    );
    return yield* outer.pipe(Effect.provideService(RuntimeContext, {} as never));
  }).pipe(Effect.provide(deployment(env.review)));

/** A webhook: PR `number` pushed to `head`. */
const pushed = (number: PrNumber, head: string, delivery: string) =>
  Schema.encodeSync(DoorMessage)({
    delivery,
    repoId: 42,
    repo: REPO,
    installationId: 7,
    changes: [],
    pushed: Option.some({ number, head }),
    labeled: Option.none(),
    forkLabeled: Option.none(),
    unlabeled: Option.none(),
    labelChanged: [],
    replied: Option.none(),
  });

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
    const told = ended === "failed" ? done : { ...done, review: ended };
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

/** The alarm times of a run. */
const times = (fs: ReadonlyArray<Fired>) => fs.map((f) => f.at);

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

/** The review work the object owes: none of it once all is cleared. */
const owed = (w: World) =>
  Effect.gen(function* () {
    const reviews = Context.get(w.context, Store.ReviewStore);
    return {
      due: yield* reviews.workDueAt(LEASE_MS, POST_RETRY_MS, yield* Clock.currentTimeMillis),
      ends: (yield* reviews.endsDue(Number.MAX_SAFE_INTEGER)).length,
      posts: (yield* reviews.postsDue).length,
    };
  });

const NOTHING_OWED = { due: Option.none(), ends: 0, posts: 0 };
const status = (w: World) =>
  Effect.map(Context.get(w.context, Store.ReviewStore).latestReview(PR), (r) =>
    Option.getOrUndefined(Option.map(r, (x) => x.status)),
  );
const ONE_TO_FIX = {
  summary: "one to fix",
  findings: [finding("f1", "Off by one", "src/a.ts", 10, false)],
};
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
const EJECTED =
  "stickyComment 7 Ejected: MergeLoop cannot yet review this PR with its agent: this deployment runs no agent review now. Queue it again once it does, or have a maintainer turn the review off for this repo";

describe("the review, end to end through the repository's object, the switch on", () => {
  it.effect(
    "labelled, held for review, its run started, its result told, concluded, approved, merged; nothing owed after",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          // The webhook wakes the queue at once.
          expect(fixture.alarm).toBe(1);
          const start = yield* until(w, () => w.runners.asked.length > 0);
          expect(times(start)).toEqual([1, 10_000]);
          expect(lines(start)).toEqual(ADDED);
          // The review's run asked of its runner: this head, onto the trunk.
          expect(start.at(-1)?.reviewHttp).toEqual([
            "POST /app/installations/7/access_tokens",
            "graphql threads",
            "GET /repositories/42",
          ]);
          expect(w.runners.asked[0]?.request).toMatchObject({
            prNumber: 7,
            requesterId: "r/7/1/1",
            expectedHead: HEAD,
            trunkSha: TRUNK,
          });
          expect(yield* status(w)).toBe("running");
          // Its result told: the alarm brought from the queue's next to the floor.
          expect(fixture.alarm).toBe(70_000);
          expect(yield* tell(w, 0, CLEAN)).toBe("acked");
          expect(w.runners.acked).toHaveLength(1);
          expect(fixture.alarm).toBe(10_000 + ALARM_FLOOR_MS);
          const concluded = yield* fire(w);
          expect(lines([concluded])).toEqual([
            "dismissReviewsMarked 7 Nothing it asked for holds since the review of `bbbbbbb`.",
          ]);
          expect(concluded.reviewHttp).toEqual([
            "graphql thread comments",
            "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
            "GET /repos/o/r/pulls/7/files?per_page=1",
            "GET /app",
            "graphql thread comments",
          ]);
          expect(yield* status(w)).toBe("approved");
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
          // The queue's next tick releases it; its checks pass; it merges.
          const rest = yield* until(w, () => w.gh.state.merged.length > 0);
          expect(lines(rest)).toEqual([...released(HEAD), ...merged(HEAD)]);
          expect(times(rest)).toEqual([
            70_000, 85_000, 100_000, 115_000, 130_000, 145_000, 160_000, 175_000, 190_000,
          ]);
          expect(w.gh.state.mergedHeads).toEqual([[PR, HEAD]]);
          // Nothing owed: the alarms after are the queue's own minute, with no review work in them.
          const after = yield* until(w, () => false, 3);
          expect(times(after)).toEqual([250_000, 310_000, 370_000]);
          expect(after.map((f) => [f.writes.length, f.reviewHttp.length, f.reviewCalls])).toEqual([
            [0, 0, 0],
            [0, 0, 0],
            [0, 0, 0],
          ]);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
          expect(w.runners.asked).toHaveLength(1);
        }),
      ),
  );

  it.effect(
    "a finding sent back: a thread posted, the PR held; the author pushes; the review on the new head clears it; merged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          expect(yield* tell(w, 0, ONE_TO_FIX)).toBe("acked");
          const posted = yield* fire(w);
          expect(posted.reviewHttp).toContain("POST /repos/o/r/pulls/7/reviews");
          expect(w.scripted.threads.map((t) => [t.id, t.isResolved])).toEqual([
            ["T_NEW_500", false],
          ]);
          expect(w.scripted.threads[0]?.first.body).toContain("**Sent back to the author**");
          expect(w.scripted.threads[0]?.first.body).toContain("**Off by one**");
          expect(yield* status(w)).toBe("changes");
          // Held: no approval, no merge, minute after minute.
          const held = yield* until(w, () => false, 2);
          expect(lines(held)).toEqual([]);
          expect(times(held)).toEqual([70_000, 130_000]);
          // The author pushes a fix: the webhook wakes the queue.
          w.gh.state.push(PR, NEW_HEAD);
          yield* Effect.orDie(w.obj.deliver(pushed(PR, NEW_HEAD, "d2")));
          expect(fixture.alarm).toBe(130_001);
          const restart = yield* until(w, () => w.runners.asked.length > 1);
          expect(w.runners.asked[1]?.request).toMatchObject({
            requesterId: "r/7/2/1",
            expectedHead: NEW_HEAD,
          });
          expect(yield* tell(w, 1, { summary: "fixed", findings: [] })).toBe("acked");
          expect(fixture.alarm).toBe((restart.at(-1)?.at ?? 0) + ALARM_FLOOR_MS);
          const cleared = yield* fire(w);
          expect(lines([cleared])).toEqual([
            "dismissReviewsMarked 7 Nothing it asked for holds since the review of `ddddddd`.",
          ]);
          // The thread answered and resolved, as the new head no longer has it.
          expect(cleared.reviewHttp).toEqual(
            expect.arrayContaining([
              "POST /repos/o/r/pulls/7/comments/500/replies",
              "graphql resolve T_NEW_500",
            ]),
          );
          expect(w.scripted.threads.map((t) => [t.id, t.isResolved])).toEqual([
            ["T_NEW_500", true],
          ]);
          const rest = yield* until(w, () => w.gh.state.merged.length > 0);
          expect(lines(rest)).toEqual([...released(NEW_HEAD), ...merged(NEW_HEAD)]);
          expect(w.gh.state.mergedHeads).toEqual([[PR, NEW_HEAD]]);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
        }),
      ),
  );
});

describe("the review, end to end, things going wrong: each a stated outcome, an alarm while anything is owed", () => {
  it.effect("the runner fails for now: tried again a minute on, then merged", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const w = yield* worldWith({ review: "true" });
        yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
        yield* until(w, () => w.runners.asked.length > 0);
        expect(yield* tell(w, 0, "failed")).toBe("acked");
        expect(yield* status(w)).toBe("pending");
        expect(yield* owed(w)).toEqual({
          due: Option.some(10_000 + RETRY_AFTER_MS),
          ends: 0,
          posts: 0,
        });
        expect(fixture.alarm).toBe(10_000 + RETRY_AFTER_MS);
        const again = yield* fire(w);
        expect([again.at, again.asked]).toEqual([70_000, 1]);
        expect(w.runners.asked[1]?.request).toMatchObject({ requesterId: "r/7/1/2" });
        expect(yield* tell(w, 1, CLEAN)).toBe("acked");
        yield* until(w, () => w.gh.state.merged.length > 0);
        expect(w.gh.state.mergedHeads).toEqual([[PR, HEAD]]);
        expect(yield* owed(w)).toEqual(NOTHING_OWED);
      }),
    ),
  );

  it.effect(
    "the review fails for good: held saying so; the author's retry arms it at once; merged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          for (let n = 0; n < 3; n++) {
            yield* until(w, () => w.runners.asked.length > n);
            expect(yield* tell(w, n, "failed"), `${n}`).toBe("acked");
          }
          // The third: its end due at once, armed.
          expect(fixture.alarm).toBe((yield* Clock.currentTimeMillis) + ALARM_FLOOR_MS);
          const ended = yield* until(w, () => false, 2);
          expect(lines(ended)).toEqual([
            expect.stringMatching(/^stickyComment 7 On hold: the agent's review failed/),
          ]);
          const failed = Option.getOrThrow(
            yield* Context.get(w.context, Store.ReviewStore).latestReview(PR),
          );
          expect([failed.status, failed.error]).toEqual([
            "failed",
            Option.some("the job did not run: the runner restarted"),
          ]);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
          // The author's retry: armed at the floor, not at the queue's next minute.
          const now = yield* Clock.currentTimeMillis;
          expect(yield* w.obj.retryForAuthor(42, 7, HEAD, "main", 3)).toBe(true);
          expect(fixture.alarm).toBe(now + ALARM_FLOOR_MS);
          const rerun = yield* fire(w);
          expect(rerun.asked).toBe(1);
          expect(yield* tell(w, 3, CLEAN)).toBe("acked");
          yield* until(w, () => w.gh.state.merged.length > 0);
          expect(w.gh.state.mergedHeads).toEqual([[PR, HEAD]]);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
        }),
      ),
  );

  it.effect(
    "its post given up: held saying so, once; its author's retry posts it, and the hold is the review's own, said once",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          // GitHub refuses the review for what it asks: given up at once.
          w.refusing.add("POST /repos/o/r/pulls/7/reviews");
          expect(yield* tell(w, 0, ONE_TO_FIX)).toBe("acked");
          // The alarm whose wake gives the post up asks the queue's tick at once: the next alarm,
          // the floor on, wakes the queue, whose tick comes at its least gap after its last (at
          // 10 s), not at its minute (70 s), and holds the PR as that, saying so.
          const gaveUp = yield* fire(w);
          expect(gaveUp.reviewHttp).toContain("POST /repos/o/r/pulls/7/reviews");
          const given = [gaveUp, ...(yield* until(w, () => false, 2))];
          expect(times(given)).toEqual([11_000, 11_000 + ALARM_FLOOR_MS, 10_000 + 10_000]);
          const unposted =
            "stickyComment 7 On hold: MergeLoop's review of this PR's head could not be posted in full: its author can post it again with `retry_agent_review`, or push, and it is reviewed again. It keeps its place in the queue, and goes on once GitHub would merge it.";
          expect(lines(given)).toEqual([unposted]);
          expect(lines(given.slice(2))).toEqual([unposted]);
          const r = Option.getOrThrow(
            yield* Context.get(w.context, Store.ReviewStore).latestReview(PR),
          );
          expect([r.status, r.postEnded]).toEqual(["changes", "given_up"]);
          // Held, said once: the next ticks say nothing more.
          expect(lines(yield* until(w, () => false, 2))).toEqual([]);
          // Its author posts it again; GitHub takes it now.
          w.refusing.clear();
          const asked = yield* Clock.currentTimeMillis;
          expect(yield* w.obj.retryPostForAuthor(42, 7, HEAD, "main", 3)).toBe("done");
          // The retry asks the queue's tick at once: the next alarm, the floor on, wakes the queue
          // and posts the review; its tick comes at its least gap after its last (just now), not
          // its minute, and holds the PR as its review's own.
          expect(fixture.alarm).toBe(asked + ALARM_FLOOR_MS);
          const after = yield* until(w, () => false, 2);
          expect(times(after)).toEqual([asked + ALARM_FLOOR_MS, asked + 10_000]);
          expect(lines(after.slice(1))).toContain(
            "stickyComment 7 On hold: its review sent changes back to the author: it goes on once they resolve each comment, or push and it is reviewed again. It keeps its place in the queue, and goes on once GitHub would merge it.",
          );
          expect(after.flatMap((f) => f.reviewHttp)).toContain("POST /repos/o/r/pulls/7/reviews");
          // Posted again, not run again.
          expect(w.runners.asked).toHaveLength(1);
          expect(w.scripted.threads.map((t) => [t.id, t.isResolved])).toEqual([
            ["T_NEW_500", false],
          ]);
          // The hold is the review's own now: its line said once, the one of a post given up gone.
          const said = lines(after).filter((l) => l.startsWith("stickyComment"));
          expect(said).toEqual([
            "stickyComment 7 On hold: its review sent changes back to the author: it goes on once they resolve each comment, or push and it is reviewed again. It keeps its place in the queue, and goes on once GitHub would merge it.",
          ]);
          expect(lines(yield* until(w, () => false, 2))).toEqual([]);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
        }),
      ),
  );

  it.effect(
    "GitHub's rate limit met by the review: the queue's minute already set fires once, asks GitHub nothing and sets the alarm to the limit; then the queue's step runs and the review goes on",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* fire(w);
          const lifts = 600_001;
          fixture.reviewLimitedUntil = lifts;
          const limited = yield* until(w, () => fixture.alarm === lifts, 3);
          expect(times(limited)).toEqual([10_000, 70_000]);
          // The minute the queue set before the limit was met: no request by either step, and the
          // alarm to the limit, no other before it.
          const held = limited[1];
          expect([
            held?.queueCalls,
            held?.reviewCalls,
            held?.reviewHttp.length,
            held?.next,
          ]).toEqual([0, 0, 0, lifts]);
          expect(fixture.alarm).toBe(lifts);
          expect(w.runners.asked).toHaveLength(0);
          // At the limit: the queue's own step runs, and the review's run is asked.
          const after = yield* fire(w);
          expect(after.at).toBe(lifts);
          expect(after.queueCalls).toBeGreaterThan(0);
          expect(after.asked).toBe(1);
        }),
      ),
  );

  it.effect(
    "GitHub's rate limit met by the queue's own step: the review's wake in that alarm asks GitHub nothing",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* fire(w);
          // The queue's snapshot in the next alarm meets the limit.
          const lifts = 600_001;
          w.gh.state.rateLimitNext = Option.some(["snapshot", lifts] as const);
          const limited = yield* fire(w);
          expect(limited.at).toBe(10_000);
          expect(w.gh.state.refused).toBe(1);
          expect([limited.reviewCalls, limited.reviewHttp]).toEqual([0, []]);
          expect(w.runners.asked).toEqual([]);
          expect(fixture.alarm).toBeGreaterThanOrEqual(lifts);
        }),
      ),
  );

  it.effect(
    "the review's request budget spent in one wake: its post not made then, made at the next",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          expect(yield* tell(w, 0, ONE_TO_FIX)).toBe("acked");
          fixture.spendReview = true;
          const spent = yield* fire(w);
          // Nothing of it sent: the end, or its post, still owed.
          expect(spent.reviewHttp).toEqual([]);
          expect(Option.isSome((yield* owed(w)).due)).toBe(true);
          const next = yield* fire(w);
          expect(next.at).toBe(70_000);
          expect(next.reviewHttp).toContain("POST /repos/o/r/pulls/7/reviews");
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
          expect(yield* status(w)).toBe("changes");
        }),
      ),
  );

  it.effect(
    "the object rebuilt mid-review, its alarm lost: start brings it back; the run's result told; merged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          fixture.alarm = null;
          w.obj = yield* objectOf({ review: "true" });
          expect(yield* w.obj.start(42, 0)).toBe("started");
          expect(fixture.alarm).toBe(10_000);
          expect(yield* status(w)).toBe("running");
          yield* fire(w);
          expect(yield* tell(w, 0, CLEAN)).toBe("acked");
          yield* until(w, () => w.gh.state.merged.length > 0);
          expect(w.gh.state.mergedHeads).toEqual([[PR, HEAD]]);
          expect(w.runners.asked).toHaveLength(1);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
        }),
      ),
  );
});

describe("the review end to end, the switch off", () => {
  for (const review of [undefined, "false"] as const)
    it.effect(
      `${review ?? "unset"}, the same labelled PR: told the review cannot run here, ejected; nothing of the review written, no run asked`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const w = yield* worldWith(review === undefined ? {} : { review });
            yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
            const run = yield* until(w, () => false, 4);
            expect(lines(run)).toEqual([
              "createLabel mergeloop",
              "createLabel mergeloop:priority",
              "createLabel mergeloop:failed",
              "addLabel 7 mergeloop:failed",
              "removeLabel 7 mergeloop",
              expect.stringContaining(EJECTED),
            ]);
            expect(times(run)).toEqual([1, 10_000, 70_000, 130_000]);
            expect(run.map((f) => [f.reviewHttp.length, f.reviewCalls])).toEqual([
              [0, 0],
              [0, 0],
              [0, 0],
              [0, 0],
            ]);
            expect(yield* reviewRows(w)).toEqual({
              reviews: 0,
              review_findings: 0,
              review_questions: 0,
              review_attempts: 0,
            });
            expect(w.runners.asked).toEqual([]);
            expect(w.gh.state.merged).toEqual([]);
          }),
        ),
    );
});

describe("the review end to end, the switch flipped mid-flight", () => {
  it.effect(
    "on to off with a review running: ejected; its run's result kept as an end that nothing concludes until the switch is back on, then dropped as stale",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          w.obj = yield* objectOf({});
          const off = yield* until(w, () => false, 2);
          expect(lines(off)).toEqual([
            "addLabel 7 mergeloop:failed",
            "removeLabel 7 mergeloop",
            expect.stringContaining(EJECTED),
          ]);
          expect(yield* status(w)).toBe("running");
          // The run's result still taken while the runners are bound: kept, owed, nothing arms it.
          const alarm = fixture.alarm;
          expect(yield* tell(w, 0, ONE_TO_FIX)).toBe("acked");
          expect(fixture.alarm).toBe(alarm);
          expect(yield* owed(w)).toEqual({ due: Option.some(0), ends: 1, posts: 0 });
          const still = yield* until(w, () => false, 2);
          expect(still.map((f) => [f.writes.length, f.reviewHttp.length])).toEqual([
            [0, 0],
            [0, 0],
          ]);
          expect(yield* owed(w)).toEqual({ due: Option.some(0), ends: 1, posts: 0 });
          // Back on: start brings the alarm to it; the review, its PR ejected, is dropped as stale,
          // nothing posted.
          w.obj = yield* objectOf({ review: "true" });
          const now = yield* Clock.currentTimeMillis;
          expect(yield* w.obj.start(42, 0)).toBe("armed");
          expect(fixture.alarm).toBe(now + ALARM_FLOOR_MS);
          const on = yield* until(w, () => false, 2);
          expect(on.flatMap((f) => f.reviewHttp)).not.toContain("POST /repos/o/r/pulls/7/reviews");
          expect(yield* status(w)).toBe("stale");
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
        }),
      ),
  );

  it.effect(
    "on to off with a post owed: ejected; the post stays owed while off, and is dropped once back on, nothing sent to the ejected PR",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          w.failing.add("POST /repos/o/r/pulls/7/reviews");
          expect(yield* tell(w, 0, ONE_TO_FIX)).toBe("acked");
          yield* fire(w);
          expect(yield* owed(w)).toMatchObject({ posts: 1 });
          // Its try a minute on: the review's own commit brings the alarm to its pass's gap, before
          // the queue's next minute.
          const waiting = yield* fire(w);
          expect([waiting.at, waiting.next]).toEqual([70_000, 80_000]);
          w.obj = yield* objectOf({ review: "false" });
          w.failing.clear();
          const off = yield* until(w, () => false, 3);
          expect(lines(off)).toEqual([
            "addLabel 7 mergeloop:failed",
            "removeLabel 7 mergeloop",
            expect.stringContaining(EJECTED),
          ]);
          expect(off.flatMap((f) => f.reviewHttp)).toEqual([]);
          expect(yield* owed(w)).toMatchObject({ posts: 1 });
          expect(yield* status(w)).toBe("changes");
          // Back on: its PR no longer in the queue, the owed post is dropped, said once, and
          // nothing is written to it.
          w.obj = yield* objectOf({ review: "true" });
          yield* w.obj.start(42, 0);
          const on = yield* until(w, () => false, 2);
          expect(on.flatMap((f) => f.reviewHttp)).not.toContain("POST /repos/o/r/pulls/7/reviews");
          expect(lines(on)).toEqual([]);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
          const said = yield* Context.get(w.context, Store.RepoStore).events(Option.some(PR), 20);
          expect(said.filter((e) => e.kind === "review-post-dropped")).toHaveLength(1);
        }),
      ),
  );

  it.effect(
    "off to on with PRs labelled while off: they were ejected, and stay so; one labelled again is reviewed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({});
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => false, 2);
          expect(w.gh.state.pr(PR).labels).toEqual(["mergeloop:failed"]);
          w.obj = yield* objectOf({ review: "true" });
          expect(yield* w.obj.start(42, 0)).toBe("armed");
          const on = yield* until(w, () => false, 2);
          expect(lines(on)).toEqual([]);
          expect(w.runners.asked).toEqual([]);
          expect(yield* reviewRows(w)).toMatchObject({ reviews: 0 });
          // Labelled again: held for review, its run asked.
          {
            const pr = w.gh.state.pr(PR);
            pr.labels = [...pr.labels, "mergeloop"];
          }
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d2")));
          yield* until(w, () => w.runners.asked.length > 0, 3);
          expect(w.runners.asked).toHaveLength(1);
          expect(yield* status(w)).toBe("running");
        }),
      ),
  );
});

/** PR 7 labelled for the queue again, its ejection's label gone: told by a webhook. */
const relabel = (w: World, delivery: string) =>
  Effect.gen(function* () {
    const pr = w.gh.state.pr(PR);
    pr.labels = [
      ...pr.labels.filter((l) => l !== "mergeloop:failed" && l !== "mergeloop"),
      "mergeloop",
    ];
    yield* Effect.orDie(w.obj.deliver(labelled(PR, delivery)));
  });

/** PR 7's label taken off: the queue reads it gone at its next tick. */
const unlabel = (w: World) =>
  Effect.sync(() => {
    const pr = w.gh.state.pr(PR);
    pr.labels = pr.labels.filter((l) => l !== "mergeloop");
  });

const POSTED = "POST /repos/o/r/pulls/7/reviews";

/** When GitHub's limit, met by a post, lifts: some alarms on, on the test's clock. */
const LIFTS = 400_000;

/** The post's first read: met by GitHub's limit from then, its post is left owed, unwritten. */
const limitedFromThePostsFirstRead = (w: World) => {
  const has = w.failing.has.bind(w.failing);
  w.failing.has = (name: string) => {
    if (name === "graphql thread comments" && fixture.reviewLimitedUntil === 0)
      fixture.reviewLimitedUntil = LIFTS;
    return has(name);
  };
};

/** The review's posts to GitHub in `fs`, each of its reviews written. */
const reviewsWritten = (fs: ReadonlyArray<Fired>) =>
  fs.flatMap((f) => f.reviewHttp).filter((h) => h === POSTED).length;

/** The PR's activity lines of a review's post, oldest first. */
const postLines = (w: World) =>
  Effect.map(Context.get(w.context, Store.RepoStore).events(Option.some(PR), 50), (es) =>
    es
      .filter((e) => e.kind.startsWith("review-post"))
      .map((e) => e.kind)
      .reverse(),
  );

describe("the review end to end: a post dropped as its PR left, owed again on its return", () => {
  it.effect(
    "ejected with a post owed, back on, labelled again on the same head: the same review goes out once, no run asked again",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          w.failing.add(POSTED);
          expect(yield* tell(w, 0, ONE_TO_FIX)).toBe("acked");
          yield* until(w, () => false, 2);
          w.obj = yield* objectOf({ review: "false" });
          w.failing.clear();
          yield* until(w, () => false, 3);
          w.obj = yield* objectOf({ review: "true" });
          yield* w.obj.start(42, 0);
          const dropped = yield* until(w, () => false, 2);
          expect(reviewsWritten(dropped)).toBe(0);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
          // Labelled again on the same head: the same post owed again, and sent.
          yield* relabel(w, "d2");
          const back = yield* until(w, () => false, 4);
          expect(reviewsWritten(back)).toBe(1);
          expect(w.runners.asked).toHaveLength(1);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
          expect(yield* status(w)).toBe("changes");
          expect(yield* postLines(w)).toEqual(["review-post-dropped"]);
          // Nothing more: later alarms write no review again.
          expect(reviewsWritten(yield* until(w, () => false, 3))).toBe(0);
        }),
      ),
  );

  it.effect(
    "an approved review's post dropped: owed again on its return, sent, and the PR merged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          limitedFromThePostsFirstRead(w);
          expect(yield* tell(w, 0, CLEAN)).toBe("acked");
          yield* until(w, () => false, 1);
          expect(yield* owed(w)).toMatchObject({ posts: 1 });
          // Turned off with its post owed: the PR ejected; back on after GitHub's limit lifts.
          w.obj = yield* objectOf({ review: "false" });
          yield* until(w, () => false, 3);
          yield* TestClock.setTime(LIFTS);
          w.obj = yield* objectOf({ review: "true" });
          yield* w.obj.start(42, 0);
          yield* until(w, () => false, 2);
          expect(yield* postLines(w)).toEqual(["review-post-dropped"]);
          const review = Context.get(w.context, Store.ReviewStore);
          const r = Option.getOrThrow(yield* review.latestReview(PR));
          expect([r.status, r.postEnded]).toEqual(["approved", "dropped"]);
          yield* relabel(w, "d2");
          yield* until(w, () => w.gh.state.merged.length > 0);
          expect(w.gh.state.mergedHeads).toEqual([[PR, HEAD]]);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
          const sent = Option.getOrThrow(yield* review.latestReview(PR));
          expect(sent.postEnded).toBeUndefined();
          expect(w.runners.asked).toHaveLength(1);
        }),
      ),
  );

  it.effect(
    "approved by a person while its post was dropped: owed again, it opens nothing, and the PR merged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          expect(
            yield* tell(w, 0, {
              summary: "one for a person",
              findings: [finding("f1", "Is this safe?", "src/a.ts", 10, true)],
            }),
          ).toBe("acked");
          w.failing.add(POSTED);
          yield* until(w, () => false, 1);
          w.obj = yield* objectOf({ review: "false" });
          w.failing.clear();
          yield* until(w, () => false, 3);
          w.obj = yield* objectOf({ review: "true" });
          yield* w.obj.start(42, 0);
          yield* until(w, () => false, 2);
          const review = Context.get(w.context, Store.ReviewStore);
          expect(Option.getOrThrow(yield* review.latestReview(PR)).status).toBe("asks");
          const r = Option.getOrThrow(yield* review.latestReview(PR));
          expect(
            yield* review.answerReview(
              r.id,
              { answers: new Map(), by: "mona", note: "", status: "approved" },
              yield* Clock.currentTimeMillis,
            ),
          ).toBe(true);
          yield* relabel(w, "d2");
          const back = yield* until(w, () => w.gh.state.merged.length > 0);
          // Its findings settled by the answer: no review written, no thread opened.
          expect(reviewsWritten(back)).toBe(0);
          expect(back.flatMap((f) => f.reviewHttp).filter((h) => h.startsWith("POST"))).toEqual([]);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
        }),
      ),
  );

  it.effect(
    "labels flapping: owed again a few times, then the drop at its last round gives it up, owed no more",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          yield* until(w, () => w.runners.asked.length > 0);
          // Every try of its post fails: it is owed whenever its PR leaves.
          w.failing.add(POSTED);
          expect(yield* tell(w, 0, ONE_TO_FIX)).toBe("acked");
          yield* until(w, () => false, 2);
          for (let round = 0; round <= Store.MAX_POST_ROUNDS; round++) {
            if (round > 0) {
              yield* relabel(w, `d${round + 1}`);
              yield* until(w, () => false, 2);
              expect(yield* owed(w), `${round}`).toMatchObject({ posts: 1 });
            }
            yield* unlabel(w);
            yield* until(w, () => false, 4);
            expect(yield* owed(w), `${round}`).toEqual(NOTHING_OWED);
          }
          const review = Context.get(w.context, Store.ReviewStore);
          expect(Option.getOrThrow(yield* review.latestReview(PR)).postEnded).toBe("given_up");
          // Labelled again: given up, not owed again.
          yield* relabel(w, "dz");
          yield* until(w, () => false, 3);
          expect(yield* owed(w)).toEqual(NOTHING_OWED);
          expect(yield* postLines(w)).toEqual(
            Array.from({ length: Store.MAX_POST_ROUNDS + 1 }, () => "review-post-dropped"),
          );
        }),
      ),
  );
});

describe("the review end to end: what an alarm costs", () => {
  it.effect(
    "the plain path, per alarm: GitHub's requests by side within the queue's 900 and the review's 400; an idle alarm with the switch on or off",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
          const all = [...(yield* until(w, () => w.runners.asked.length > 0))];
          yield* tell(w, 0, CLEAN);
          all.push(...(yield* until(w, () => w.gh.state.merged.length > 0)));
          const per = all.map((f) => ({
            at: f.at,
            queue: f.queueCalls,
            review: f.reviewCalls + f.reviewHttp.length,
            statements: f.statements,
          }));
          // GitHub's requests per alarm, the queue's and the review's, and SQLite's statements: each
          // review pass reads the PRs replied on, one statement, and asks GitHub nothing for none.
          expect(per).toEqual([
            { at: 1, queue: 0, review: 0, statements: 42 },
            { at: 10_000, queue: 7, review: 6, statements: 108 },
            { at: 11_000, queue: 0, review: 10, statements: 47 },
            { at: 70_000, queue: 22, review: 0, statements: 186 },
            { at: 85_000, queue: 5, review: 0, statements: 43 },
            { at: 100_000, queue: 5, review: 0, statements: 43 },
            { at: 115_000, queue: 5, review: 0, statements: 43 },
            { at: 130_000, queue: 9, review: 0, statements: 108 },
            { at: 145_000, queue: 5, review: 0, statements: 43 },
            { at: 160_000, queue: 5, review: 0, statements: 43 },
            { at: 175_000, queue: 5, review: 0, statements: 43 },
            { at: 190_000, queue: 26, review: 0, statements: 161 },
          ]);
          for (const p of per) {
            expect(p.queue, `${p.at}`).toBeLessThanOrEqual(GITHUB_REQUESTS_PER_ALARM);
            expect(p.review, `${p.at}`).toBeLessThanOrEqual(REVIEW_REQUESTS_PER_ALARM);
          }
          // Idle: no PR, an alarm from start, the switch on and off.
          const idle: Array<unknown> = [];
          for (const review of ["true", undefined] as const) {
            const i = yield* worldWith(review === undefined ? {} : { review });
            // No PR at all: idle.
            i.gh.state.prs.clear();
            yield* i.obj.start(42, 0);
            yield* fire(i);
            const f = yield* fire(i);
            expect(i.runners.asked, review ?? "unset").toEqual([]);
            expect(yield* reviewRows(i), review ?? "unset").toEqual({
              reviews: 0,
              review_findings: 0,
              review_questions: 0,
              review_attempts: 0,
            });
            idle.push({
              review: review ?? "unset",
              queue: f.queueCalls,
              review_: f.reviewCalls + f.reviewHttp.length,
              statements: f.statements,
            });
          }
          // Idle, no PR: the switch on costs 9 statements more, the review's wake reading its
          // repository's row and finding nothing, and no PR replied on; no request to GitHub.
          expect(idle).toEqual([
            { review: "true", queue: 2, review_: 0, statements: 71 },
            { review: "unset", queue: 2, review_: 0, statements: 62 },
          ]);
        }),
      ),
  );
});
