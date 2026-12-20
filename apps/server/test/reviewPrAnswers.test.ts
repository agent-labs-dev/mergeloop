// A person's review of the PR answering MergeLoop's review, end to end through a repository's
// real object, as `reviewEndToEnd.test.ts` drives it: its own stores real, the workspace's stores
// and vault real on SQLite, the queue's world real, the review's live wake real; GitHub and the
// runners scripted; the clock the test's. A review that failed is released by a maintainer's
// approval at the head reviewed; an approval of another commit tells the PR how, once.
import { generateKeyPairSync } from "node:crypto";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoConfig, RepoName } from "@mergeloop/core";
import { GitHub, GitHubBudgetExceeded, GitHubRateLimited, RequestCount } from "@mergeloop/github";
import { InstanceDefaults, RUST_DEFAULTS } from "@mergeloop/handlers";
import { LEASE_MS, POST_RETRY_MS } from "@mergeloop/review";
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
import * as Statement from "effect/sql/Statement";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { Fake } from "../../../packages/queue/test/support/FakeGitHub.ts";
import { delivered, failure, output } from "../../../packages/requester/test/support.ts";
import { HEAD, makeWorld } from "../../../packages/review/test/support/world.ts";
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
    const scripted = makeWorld({ fail500On: failing, writers: ["maint"] });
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

/** The alarm times of a run. */
const times = (fs: ReadonlyArray<Fired>) => fs.map((f) => f.at);

/** The review work the object owes: none of it once all is cleared. */
const owed = (w: World) =>
  Effect.gen(function* () {
    const reviews = Context.get(w.context, Store.ReviewStore);
    return {
      due: yield* reviews.workDueAt(LEASE_MS, POST_RETRY_MS),
      ends: (yield* reviews.endsDue(Number.MAX_SAFE_INTEGER)).length,
      posts: (yield* reviews.postsDue).length,
    };
  });

/** A webhook: `by` reviewed PR `number` at `commit`, approving it. */
const approvedBy = (number: PrNumber, by: string, commit: string, delivery: string) =>
  Schema.encodeSync(DoorMessage)({
    delivery,
    repoId: 42,
    repo: REPO,
    installationId: 7,
    changes: [{ kind: "pr", number }],
    pushed: Option.none(),
    labeled: Option.none(),
    forkLabeled: Option.none(),
    unlabeled: Option.none(),
    labelChanged: [],
    replied: Option.some({ pr: number, by, kind: "approved", commit }),
  });

/** `by`'s review of PR 7 as GitHub has it now: their latest that approves, of `commit`. */
const standsOnGitHub = (w: World, by: string, commit: string) =>
  Effect.sync(() => {
    const pr = w.gh.state.prs.get(PR);
    if (pr === undefined) throw new Error("no PR 7");
    pr.details = {
      ...pr.details,
      latestOpinionatedReviews: [
        {
          state: "APPROVED",
          viewerDidAuthor: false,
          author: Option.some({ login: by, avatarUrl: "", typename: "User" }),
          commit: Option.some(commit),
        },
      ],
    };
  });

/** Labelled, its review's runs failed three times: the review failed, the PR held. */
const failedForGood = (w: World) =>
  Effect.gen(function* () {
    yield* Effect.orDie(w.obj.deliver(labelled(PR, "d1")));
    for (let n = 0; n < 3; n++) {
      yield* until(w, () => w.runners.asked.length > n);
      expect(yield* tell(w, n, "failed"), `${n}`).toBe("acked");
    }
    yield* until(w, () => false, 2);
    expect(yield* status(w)).toEqual(["failed", undefined]);
    expect(w.gh.state.merged).toEqual([]);
  });

const status = (w: World) =>
  Effect.map(Context.get(w.context, Store.ReviewStore).latestReview(PR), (r) =>
    Option.getOrUndefined(Option.map(r, (x) => [x.status, Option.getOrUndefined(x.answeredBy)])),
  );

describe("a person's review of the PR, through the repository's object", () => {
  it.effect(
    "a maintainer approves at the head reviewed: the failed review answered by them at once, the PR released and merged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* failedForGood(w);
          yield* standsOnGitHub(w, "maint", HEAD);
          yield* Effect.orDie(w.obj.deliver(approvedBy(PR, "maint", HEAD, "d2")));
          const answered = yield* fire(w);
          expect(yield* status(w)).toEqual(["approved", "maint"]);
          // Its reads: who may write, and the PR with its settings, for whether it is still told
          // to merge; no thread read, nothing posted.
          expect(answered.reviewHttp).toEqual(["GET /repos/o/r/collaborators/maint/permission"]);
          expect(answered.reviewCalls).toBe(2);
          expect(answered.next).toBe(answered.at + ALARM_FLOOR_MS);
          const rest = yield* until(w, () => w.gh.state.merged.length > 0);
          expect(rest[0]?.at).toBe(answered.at + ALARM_FLOOR_MS);
          expect(w.gh.state.mergedHeads).toEqual([[PR, HEAD]]);
          expect(times(rest).every((t, i) => i === 0 || t > (rest[i - 1]?.at ?? 0))).toBe(true);
          expect(yield* owed(w)).toEqual({ due: Option.none(), ends: 0, posts: 0 });
          expect(w.scripted.issueComments).toEqual([]);
          for (const f of [answered, ...rest]) {
            expect(f.queueCalls).toBeLessThanOrEqual(GITHUB_REQUESTS_PER_ALARM);
            expect(f.reviewCalls + f.reviewHttp.length).toBeLessThanOrEqual(
              REVIEW_REQUESTS_PER_ALARM,
            );
          }
        }),
      ),
  );

  it.effect(
    "an approval of another commit: the PR told, once, which commit the agent reviewed; still held",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* failedForGood(w);
          const older = "e".repeat(40);
          yield* Effect.orDie(w.obj.deliver(approvedBy(PR, "maint", older, "d2")));
          const told = yield* fire(w);
          expect(told.reviewHttp).toEqual(["POST /repos/o/r/issues/7/comments"]);
          expect(w.scripted.issueComments).toEqual([
            "@maint, MergeLoop's review still holds this PR: the agent's review failed, so it waits for a human's review. Your review is of `eeeeeee`, but the agent reviewed `bbbbbbb`, so it doesn't answer it. Approve the PR, or request changes. The PR keeps its place in the queue meanwhile.",
          ]);
          expect(yield* status(w)).toEqual(["failed", undefined]);
          // Again: not told twice.
          yield* Effect.orDie(w.obj.deliver(approvedBy(PR, "maint", older, "d3")));
          yield* until(w, () => false, 3);
          expect(w.scripted.issueComments).toHaveLength(1);
          expect(yield* status(w)).toEqual(["failed", undefined]);
          expect(w.gh.state.merged).toEqual([]);
          expect(yield* Context.get(w.context, Store.Heard).replied(10)).toEqual([]);
        }),
      ),
  );

  it.effect(
    "an approval no longer standing on GitHub when its wake comes: no answer, still held",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const w = yield* worldWith({ review: "true" });
          yield* failedForGood(w);
          // Approved, then dismissed before the wake: GitHub lists no standing review of theirs.
          yield* Effect.orDie(w.obj.deliver(approvedBy(PR, "maint", HEAD, "d2")));
          const taken = yield* fire(w);
          expect(taken.reviewHttp).toEqual(["GET /repos/o/r/collaborators/maint/permission"]);
          expect(yield* status(w)).toEqual(["failed", undefined]);
          expect(w.scripted.issueComments).toEqual([]);
          expect(yield* Context.get(w.context, Store.Heard).replied(10)).toEqual([]);
          yield* until(w, () => false, 3);
          expect(w.gh.state.merged).toEqual([]);
        }),
      ),
  );
});
