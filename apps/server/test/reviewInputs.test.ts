// What the review's pass for one repository is made from, as the object builds it in an alarm:
// the App's clients over one App (`appClients`), and the server's inputs (`reviewInputs`) over
// the real workspace stores, vault and object stores, each read when it is called, its failure
// kept as one.
import { generateKeyPairSync } from "node:crypto";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber, RepoConfig, RepoName, ReviewSettings } from "@mergeloop/core";
import { InstanceDefaults, RUST_DEFAULTS } from "@mergeloop/handlers";
import { failed, type PassAnswer, type Woke, worker } from "@mergeloop/review";
import * as Store from "@mergeloop/store";
import { apiKeySecret, CHATGPT_LOGIN, Scope, SecretRowsError, Vault } from "@mergeloop/vault";
import { Batch, migrate, primaryServices, Settings, Workspaces } from "@mergeloop/workspace";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { type AppNow, appClients } from "../src/QueueEnv.ts";
import { wakeAnswerOf } from "../src/ReviewAlarm.ts";
import { inAnyLane, PrivacyUnknown, reviewInputs } from "../src/ReviewInputs.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const held = { repo: REPO, repoId: 42, installationId: 7 };
const T0 = Date.UTC(2026, 11, 20);
const pr = (n: number) => n as PrNumber;

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const app = {
  creds: { id: 1, pem: Redacted.make(pem) },
  webhookSecret: false,
} as unknown as AppNow;

/** GitHub as one repo with one PR whose only review is the App's bot's; each request recorded. */
const gitHub = (sent: Array<string>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const path = request.url.replace("https://api.github.com", "");
      sent.push(`${request.method} ${path}`);
      const json = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          }),
        );
      if (path === "/app/installations/7/access_tokens")
        return json(
          { token: "ghs_fake_installation_token", expires_at: "2099-01-01T00:00:00Z" },
          201,
        );
      if (path === "/app") return json({ slug: "mergeloop" });
      if (path === "/repos/o/r/pulls/5/reviews?per_page=100&page=1")
        return json([
          {
            id: 1,
            user: { type: "Bot", login: "mergeloop[bot]" },
            body: "it reads well",
            state: "COMMENTED",
            commit_id: "c".repeat(40),
          },
        ]);
      return json({ message: "Not Found" }, 404);
    }),
  );

describe("the App's clients", () => {
  it.effect("read the App once for GitHub's client, the review's, and the bot's login", () => {
    const sent: Array<string> = [];
    return Effect.gen(function* () {
      const c = yield* appClients(app, 7);
      expect(yield* c.botLogin).toBe("mergeloop[bot]");
      const ours = yield* c.reviewing.ourReviews(REPO, pr(5));
      expect(ours).toEqual({ ours: ["it reads well"], others: [] });
      yield* c.github.dismissReviewsMarked(REPO, pr(5), ["<!-- mark -->"], "superseded");
      expect(yield* c.botLogin).toBe("mergeloop[bot]");
      expect(sent.filter((s) => s === "GET /app")).toEqual(["GET /app"]);
      // As the installation, its token minted once for both clients.
      expect(sent.filter((s) => s.endsWith("/access_tokens"))).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(Layer.succeed(HttpClient.HttpClient, gitHub(sent))));
  });
});

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

/** The workspace's stores on a fresh migrated database, its vault over them, the instance's defaults. */
const workspace = Layer.mergeAll(
  Vault.layerFromKeys(Redacted.make(KEY)),
  Layer.succeed(InstanceDefaults, RUST_DEFAULTS),
).pipe(
  Layer.provideMerge(Layer.mergeAll(primaryServices, Workspaces.layer)),
  Layer.provideMerge(Layer.effectDiscard(migrate)),
  Layer.provideMerge(Batch.sqlite),
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

/** The object's own stores, on a database of their own. */
const objectStores = Effect.map(
  Layer.build(Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))),
  (c) => ({
    store: Context.get(c, Store.ReviewStore),
    repoStore: Context.get(c, Store.RepoStore),
    heard: Context.get(c, Store.Heard),
  }),
);

const fakeClients = {
  github: {},
  reviewing: {},
  botLogin: Effect.succeed("mergeloop[bot]"),
} as unknown as Effect.Success<ReturnType<typeof appClients>>;

/** The inputs for `held`, over the object's stores, the run's start as given. */
const inputs = (start = () => Effect.succeed({ kind: "started" } as const)) =>
  Effect.gen(function* () {
    const o = yield* objectStores;
    return {
      o,
      i: yield* reviewInputs({
        held,
        publicUrl: "https://mergeloop.example.com",
        clients: fakeClients,
        starts: { start, answer: () => Effect.die("no answer is started here") },
        ...o,
      }),
    };
  });

const entry = (number: number, layers: ReadonlyArray<number>) => ({
  number: pr(number),
  priority: false,
  state: { kind: "waiting" } as const,
  summary: Lane.emptyPrSummary,
  layers: layers.map(pr),
  heads: [],
  recheck: Option.none(),
  gaveUp: Option.none(),
  labeled: [],
});

describe("the review's inputs for one repository", () => {
  it.effect("its privacy, as its workspace's row says at each read, never GitHub's", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const { i } = yield* inputs();
      // No workspace has it.
      expect(yield* Effect.flip(i.isPrivate)).toEqual(
        new PrivacyUnknown({ reason: "no workspace has the repository" }),
      );
      yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(true), T0);
      // Its row, its visibility not read yet.
      expect(yield* Effect.flip(i.isPrivate)).toEqual(
        new PrivacyUnknown({ reason: "the repository's visibility is not read yet" }),
      );
      yield* w.setRepoRead(7, 42, true, []);
      expect(yield* i.isPrivate).toBe(true);
      yield* w.setRepoRead(7, 42, false, []);
      expect(yield* i.isPrivate).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect("the workspace's defaults and review settings, as saved at each read", () =>
    Effect.gen(function* () {
      const s = yield* Settings;
      const { i } = yield* inputs();
      expect(yield* i.defaults).toEqual(RUST_DEFAULTS);
      expect(yield* i.workspaceReview).toEqual(Option.none());
      const defaults = { ...RepoConfig.workspaceFromSettings(RUST_DEFAULTS), label: "ship" };
      yield* s.set(7, "repo_defaults", defaults, T0);
      const review = { ...ReviewSettings.DEFAULT_SETTINGS, enabled: false };
      yield* s.set(7, "review", review, T0);
      expect((yield* i.defaults).label).toBe("ship");
      expect(yield* i.workspaceReview).toEqual(Option.some(review));
      // Another workspace's are not its own.
      yield* s.set(8, "review", { ...review, depth: "deep" as const }, T0);
      expect(yield* i.workspaceReview).toEqual(Option.some(review));
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect(
    "in a lane: any lane of the repo, alone or as a stack's layer, as saved at each read",
    () =>
      Effect.gen(function* () {
        const { i, o } = yield* inputs();
        expect(yield* i.inLane(pr(8))).toBe(false);
        // Behind another PR in its lane.
        yield* o.repoStore.saveLane("main", {
          ...Lane.emptyLane,
          entries: [entry(1, []), entry(8, [])],
        });
        yield* o.repoStore.saveLane("release", { ...Lane.emptyLane, entries: [entry(10, [2, 3])] });
        expect(yield* i.inLane(pr(8))).toBe(true);
        // A layer of a stack in the second lane.
        expect([yield* i.inLane(pr(2)), yield* i.inLane(pr(3))]).toEqual([true, true]);
        expect(yield* i.inLane(pr(9))).toBe(false);
        yield* o.repoStore.saveLane("main", Lane.emptyLane);
        expect(yield* i.inLane(pr(8))).toBe(false);
        expect(yield* i.inLane(pr(3))).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect("the model key and the plan, as the vault holds them at each read", () =>
    Effect.gen(function* () {
      const v = yield* Vault;
      const { i } = yield* inputs();
      expect([yield* i.hasKey("anthropic"), yield* i.onPlan("openai")]).toEqual([false, false]);
      yield* v.set(Scope.installation(7), apiKeySecret("anthropic"), "sk-fake-anthropic");
      expect(yield* i.hasKey("anthropic")).toBe(true);
      // A ChatGPT login: a plan for OpenAI's models, and a key as the queue's gate asks it.
      yield* v.set(Scope.installation(7), CHATGPT_LOGIN, "{}");
      expect([yield* i.onPlan("openai"), yield* i.hasKey("openai")]).toEqual([true, true]);
      expect(yield* i.onPlan("anthropic")).toBe(false);
      // Another workspace's are not its own.
      yield* v.set(Scope.installation(8), apiKeySecret("openrouter"), "sk-fake-openrouter");
      expect(yield* i.hasKey("openrouter")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect("a vault that cannot be read is a failure, never a 'no'", () =>
    Effect.gen(function* () {
      const down = new SecretRowsError({ message: "D1 is down" });
      const failing = Layer.succeed(Vault, {
        status: () => Effect.fail(down),
        hasModelKey: () => Effect.fail(down),
      } as unknown as Vault["Service"]);
      const { i } = yield* Effect.provide(inputs(), failing);
      expect(yield* Effect.flip(i.hasKey("anthropic"))).toBe(down);
      expect(yield* Effect.flip(i.onPlan("openai"))).toBe(down);
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect("its place, its stores, its start and the App's clients, as handed in", () =>
    Effect.gen(function* () {
      const asks: Array<boolean> = [];
      const answer = () => Effect.die("no answer is started here");
      const { i, o } = yield* inputs();
      const started = yield* reviewInputs({
        held,
        publicUrl: "https://mergeloop.example.com",
        clients: fakeClients,
        starts: {
          start: (_ask, isPrivate) =>
            Effect.sync(() => {
              asks.push(isPrivate);
              return { kind: "not yet", why: "the runner is busy" } as const;
            }),
          answer,
        },
        ...o,
      });
      // An answer's start is the one it was given.
      expect(started.answer).toBe(answer);
      expect(i.place).toEqual({
        installationId: 7,
        repoId: 42,
        publicUrl: "https://mergeloop.example.com",
      });
      expect([i.repo, i.store, i.repoStore]).toEqual([REPO, o.store, o.repoStore]);
      // The object's replies, read and cleared by its own store.
      expect(i.heard).toEqual({
        replied: o.heard.replied,
        replies: o.heard.replies,
        clear: o.heard.clear,
        expire: o.heard.expireReplies,
        stillReplied: o.heard.stillReplied,
        pace: o.heard.pace,
        setPace: o.heard.setPace,
      });
      expect(i.github).toBe(fakeClients.github);
      expect(i.reviewing).toBe(fakeClients.reviewing);
      expect(yield* i.botLogin).toBe("mergeloop[bot]");
      expect(yield* started.start({} as never, true)).toEqual({
        kind: "not yet",
        why: "the runner is busy",
      });
      expect(asks).toEqual([true]);
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect("a privacy it cannot tell: the worker records its reason, as a person reads it", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const { i, o } = yield* inputs();
      const recorded = (n: number) =>
        Effect.gen(function* () {
          const r = yield* o.store.startReview(
            pr(n),
            "h".repeat(40),
            "main",
            Option.none(),
            Option.none(),
            T0,
          );
          const take = worker({
            place: i.place,
            repo: i.repo.toString(),
            store: o.store,
            // As the review reads a PR: the privacy with it.
            pull: () => Effect.andThen(i.isPrivate, Effect.die("nothing read past the privacy")),
            told: () => Effect.die("not told"),
            filesChanged: () => Effect.die("no files"),
            threads: () => Effect.die("no threads"),
            headOf: () => Effect.die("no head"),
            credential: () => Effect.die("no credential"),
            start: () => Effect.die("no start"),
            failed: failed(o.store, o.repoStore),
          }).take(T0);
          yield* take;
          return Option.getOrThrow(yield* o.store.review(r.id)).error;
        });
      expect(yield* recorded(7)).toEqual(Option.some("no workspace has the repository"));
      yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(true), T0);
      expect(yield* recorded(8)).toEqual(
        Option.some("the repository's visibility is not read yet"),
      );
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect("a lane's read that fails is the store's failure", () =>
    Effect.gen(function* () {
      const down = new Store.StoreError({ message: "the object's store is busy" });
      expect(yield* Effect.flip(inAnyLane({ lanes: Effect.fail(down) }, pr(1)))).toBe(down);
    }),
  );
});

describe("a wake's answer, as the alarm takes it", () => {
  const woke = (limited: PassAnswer["limited"]): Woke => ({
    passes: [{ limited, posts: [] } as unknown as PassAnswer],
    next: Option.some(T0 + 60_000),
  });

  it("keeps GitHub's limit, and its next time", () => {
    expect(wakeAnswerOf(woke(Option.some(T0 + 5_000)))).toEqual({
      next: Option.some(T0 + 60_000),
      limitedUntil: Option.some(T0 + 5_000),
    });
  });

  it("keeps no limit for a spent request budget, or for none met", () => {
    for (const limited of [Option.none(), undefined])
      expect(wakeAnswerOf(woke(limited)).limitedUntil).toEqual(Option.none());
  });

  it("reads the last pass's limit, an earlier one's having been waited out", () => {
    expect(
      wakeAnswerOf({
        passes: [
          { limited: Option.some(T0 + 1), posts: [] } as unknown as PassAnswer,
          { limited: undefined, posts: [] } as unknown as PassAnswer,
        ],
        next: Option.none(),
      }),
    ).toEqual({ next: Option.none(), limitedUntil: Option.none() });
  });

  it("asks for the queue's tick where a pass of it gave a post up, and only there", () => {
    const pass = (kind: string) =>
      ({ limited: undefined, posts: [{ kind, review: 1 }] }) as unknown as PassAnswer;
    expect(
      wakeAnswerOf({ passes: [pass("posted"), pass("given up")], next: Option.none() }).tick,
    ).toBe(true);
    for (const kind of ["posted", "dropped", "superseded", "not owed", "left owed", "failed"])
      expect(wakeAnswerOf({ passes: [pass(kind)], next: Option.none() }).tick, kind).toBe(
        undefined,
      );
  });
});
