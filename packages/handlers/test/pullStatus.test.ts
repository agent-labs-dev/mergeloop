// The read every route takes a PR's status from (`PullStatus`), against what the Rust's
// `statuses` and `RepoStatusView::read` answer (`crates/web/src/v1.rs`), over the world's stores:
// the cases of the Rust's `v1_*` tests in `lib.rs`, read here without a route.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, it } from "@effect/vitest";
import { BillingUnavailable, QueueBilling } from "@mergeloop/billing";
import { Hold, Lane, RepoName } from "@mergeloop/core";
import * as Store from "@mergeloop/store";
import { apiKeySecret, CHATGPT_LOGIN, Scope, SecretRowsError, Vault } from "@mergeloop/vault";
import { History, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect } from "vitest";
import { HOUR, T0 } from "../../auth/test/support.ts";
import { laneView } from "../src/laneViews.ts";
import {
  missingKeyMessage,
  PullStatus,
  pullStates,
  type QueueRead,
  queueEvents,
  queueOf,
  queueRead,
  repoStatus,
} from "../src/pullStatus.ts";
import { QueueLanes } from "../src/queue.ts";
import { Stripe } from "../src/Stripe.ts";
import { exitRow, known, project, REPOS } from "./seed.ts";
import { app, PUBLIC_URL } from "./support.ts";

const repo = Option.getOrThrow(RepoName.parse("o/r"));
const ID = REPOS.readable.repoId;
const decodeEntry = Schema.decodeUnknownSync(Lane.Entry);

/** A lane entry of `number`, as the Rust test's `entry` makes it: priority for #5. */
const entry = (number: number, state: Lane.EntryState, layers: Array<number> = []): Lane.Entry => ({
  ...decodeEntry({ number, priority: number === 5, state: "Waiting", layers }),
  state,
});

/** The Rust test's lane, as the queue's route shows it: #6 and #7 a stack held for #6's draft. */
const lane: Lane.Lane = {
  ...Lane.emptyLane,
  entries: [
    entry(7, { kind: "held", hold: { kind: "layer", number: 6, hold: { kind: "draft" } } }, [6, 7]),
    entry(5, { kind: "waiting" }),
    entry(4, { kind: "active" }),
  ],
  batchPr: Option.some(99),
};

const shown = Effect.runSync(
  laneView("o/r", "main", lane, {
    kinds: () => Effect.succeed([]),
    review: () => Option.none(),
  }),
);

/** The object's answer: the lane, and exits of #8 merged, #9 ejected, and #5 ejected before. */
const read: QueueRead = {
  lanes: [shown],
  exits: [
    { pr: 8, outcome: "merged", detail: "abc", at: "2026-12-01T00:00:00.000Z" },
    { pr: 9, outcome: "ejected", detail: "checks failed", at: "2026-12-01T00:01:00.000Z" },
    { pr: 5, outcome: "ejected", detail: "old", at: "2026-12-01T00:02:00.000Z" },
  ],
};

type World = ReturnType<typeof app>;

/** The read, over `a`'s stores, objects and billing. */
const statusIn =
  (a: World) =>
  (
    numbers: ReadonlyArray<number>,
    installation = Option.some(1),
    name = repo,
    repoId: number = ID,
  ) =>
    Effect.flatMap(PullStatus, (s) => s.of({ repoId, name }, installation, numbers)).pipe(
      Effect.provide(a.pullStatus),
    );

const setUp = (
  ...steps: ReadonlyArray<(w: Workspaces["Service"]) => Effect.Effect<unknown, unknown>>
) => Effect.flatMap(Workspaces, (w) => Effect.forEach(steps, (step) => step(w)));

const named = { repoId: ID, name: repo };

describe("crates/web/src/v1.rs statuses", () => {
  it.effect(
    "says where each PR is: its place, its stack, its hold, how it last left (v1_says_where_each_pr_is)",
    () => {
      const a = app({ queueRead: () => read });
      const statusOf = statusIn(a);
      return a.run(
        Effect.gen(function* () {
          yield* known(1, ID, "o/r");
          const [six] = yield* statusOf([6]);
          expect(six).toEqual({
            repo: "o/r",
            number: 6,
            url: `${PUBLIC_URL}/o/r/pull/6`,
            mergeloop: {
              state: "on",
              installed: true,
              has_config: true,
              override: null,
              config_error: null,
              hold: null,
              missing_key: null,
            },
            queue: {
              trunk: "main",
              state: "held",
              stage: null,
              hold: { reason: "draft", layer: 6, message: "#6 is not ready: the PR is a draft" },
              priority: false,
              position: 3,
              stack: { id: 7, layers: [6, 7] },
              batch_pr: null,
            },
            merged: null,
            ejected: null,
          });
          const pulls = yield* statusOf([4, 5, 8, 9, 10]);
          expect(pulls.map((p) => p.number)).toEqual([4, 5, 8, 9, 10]);
          const [four, five, eight, nine, ten] = pulls;
          expect(four?.queue).toMatchObject({ state: "running", position: 1, batch_pr: 99 });
          expect(five?.queue).toMatchObject({ state: "waiting", priority: true, batch_pr: null });
          // Ejected once, and queued again: the ejection is over.
          expect(five?.ejected).toBeNull();
          expect([eight?.queue, eight?.merged]).toEqual([
            null,
            { at: "2026-12-01T00:00:00.000Z", sha: "abc" },
          ]);
          expect([nine?.ejected?.reason, nine?.merged]).toEqual(["checks failed", null]);
          // Never queued.
          expect([ten?.queue, ten?.merged, ten?.ejected]).toEqual([null, null, null]);
        }),
      );
    },
  );

  it.effect(
    "reads the repo's object once, by the PRs asked, and never for a repo it does not know",
    () => {
      const asked: Array<ReadonlyArray<number>> = [];
      const a = app({
        queueRead: (_id, prs) => {
          asked.push(prs);
          return read;
        },
      });
      const statusOf = statusIn(a);
      return a.run(
        Effect.gen(function* () {
          yield* statusOf([1]);
          expect(asked).toEqual([]);
          yield* known(1, ID, "o/r");
          yield* statusOf([4, 5]);
          expect(asked).toEqual([[4, 5]]);
          expect(a.lanes).toEqual([ID]);
        }),
      );
    },
  );

  it.effect(
    "reads the repo by the id GitHub named, under the name asked: a renamed repo by its old name",
    () => {
      const a = app({ queueRead: () => read });
      const statusOf = statusIn(a);
      return a.run(
        Effect.gen(function* () {
          // Our row has the repo's name today; the caller asked by its old one, which GitHub follows.
          yield* known(1, ID, "o/new");
          const old = Option.getOrThrow(RepoName.parse("o/old"));
          const [four] = yield* statusOf([4], Option.some(1), old, ID);
          expect([four?.repo, four?.url, four?.mergeloop.state, four?.queue?.state]).toEqual([
            "o/old",
            `${PUBLIC_URL}/o/old/pull/4`,
            "on",
            "running",
          ]);
        }),
      );
    },
  );

  it.effect(
    "is the status of the repo GitHub names by id, never of another our rows keep under that name (differs from the Rust on purpose)",
    () => {
      const a = app({ queueRead: () => read });
      const statusOf = statusIn(a);
      return a.run(
        Effect.gen(function* () {
          // Our rows hold repo 501 at `o/r`, with a queue, a paused config, its plan and key state.
          yield* known(1, ID, "o/r");
          yield* setUp(
            (w) => w.setRepoRead(1, ID, true, [{ task: "rebase", provider: "anthropic" }]),
            (w) => w.setConfigError(1, ID, Option.some("bad yaml")),
          );
          yield* project([
            exitRow({ installationId: 1, repoId: ID }, 1, {
              pr: 8,
              outcome: "merged",
              at: T0 - HOUR,
              summary: Lane.emptyPrSummary,
            }),
          ]);
          // GitHub serves another repo, 1501, at `o/r` now.
          const pulls = yield* statusOf([6, 8, 9], Option.some(1), repo, 1501);
          expect(pulls.map((p) => p.mergeloop)).toEqual(
            Array.from({ length: 3 }, () => ({
              state: "off",
              installed: true,
              has_config: false,
              override: null,
              config_error: null,
              hold: null,
              missing_key: null,
            })),
          );
          expect(pulls.map((p) => [p.queue, p.merged, p.ejected])).toEqual(
            Array.from({ length: 3 }, () => [null, null, null]),
          );
          // The first repo's object is never asked.
          expect(a.lanes).toEqual([]);
        }),
      );
    },
  );

  it.effect(
    "asks no object for a repo whose queue does not run: how its PRs left reads from D1",
    () => {
      const a = app({ queueRead: () => read });
      const statusOf = statusIn(a);
      return a.run(
        Effect.gen(function* () {
          yield* setUp((w) => w.setHasConfig(1, { repoId: ID, name: repo }, false, 0));
          yield* project([
            exitRow({ installationId: 1, repoId: ID }, 1, {
              pr: 8,
              outcome: "merged",
              detail: "abc",
              at: T0 - HOUR,
              summary: Lane.emptyPrSummary,
            }),
          ]);
          const [eight, nine] = yield* statusOf([8, 9]);
          expect([eight?.mergeloop.state, eight?.queue, eight?.merged?.sha]).toEqual([
            "off",
            null,
            "abc",
          ]);
          expect([nine?.queue, nine?.merged, nine?.ejected]).toEqual([null, null, null]);
          expect(a.lanes).toEqual([]);
        }),
      );
    },
  );

  it.effect("fails, never answers nothing, when the repo's object cannot be read", () => {
    const a = app({ lanesDown: [ID] });
    const statusOf = statusIn(a);
    return a.run(
      Effect.gen(function* () {
        yield* known(1, ID, "o/r");
        const failed = yield* Effect.flip(statusOf([4]));
        expect(failed).toMatchObject({ _tag: "PullStatusFailed", what: "the repo's object" });
        // Its message names what failed, and why, for the log.
        expect(failed.message).toBe("the repo's object: QueueLanesFailed");
      }),
    );
  });
});

describe("a repo our rows no longer hold", () => {
  it.effect("is off, and nothing of it is read: its former exits stay unshown", () => {
    const a = app({ queueRead: () => read });
    const statusOf = statusIn(a);
    return a.run(
      Effect.gen(function* () {
        yield* known(1, ID, "o/r");
        yield* project([
          exitRow({ installationId: 1, repoId: ID }, 1, {
            pr: 8,
            outcome: "merged",
            detail: "abc",
            at: T0 - HOUR,
            summary: Lane.emptyPrSummary,
          }),
        ]);
        yield* setUp((w) => w.forget(1, ID, T0));
        const [eight] = yield* statusOf([8]);
        expect([eight?.mergeloop.state, eight?.mergeloop.installed, eight?.merged]).toEqual([
          "off",
          true,
          null,
        ]);
        expect(a.lanes).toEqual([]);
      }),
    );
  });
});

/** The read, its History's `lastExits` failing. */
const exitsDown = (a: World) =>
  statusIn(a)([8]).pipe(
    Effect.updateService(History, (h) =>
      History.of({
        ...h,
        lastExits: () => Effect.fail(new Store.StoreError({ message: "D1 is gone" })),
      }),
    ),
  );

describe("a failed read of D1's exits", () => {
  it.effect("fails the status, never reads as no exit, and says why", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* setUp((w) => w.setHasConfig(1, { repoId: ID, name: repo }, false, 0));
        const failed = yield* Effect.flip(exitsDown(a));
        expect([failed._tag, failed.message]).toEqual([
          "PullStatusFailed",
          "the exits in D1: StoreError: D1 is gone",
        ]);
      }),
    );
  });
});

describe("a failed read of D1's events", () => {
  it.effect("fails an off repo's events, never reads as none, and says why", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* setUp((w) => w.setHasConfig(1, { repoId: ID, name: repo }, false, 0));
        const failed = yield* Effect.flip(
          Effect.flatMap(PullStatus, (s) =>
            s.events({ repoId: ID, name: repo }, 1, Option.none(), 10),
          ).pipe(
            Effect.provide(a.pullStatus),
            Effect.updateService(History, (h) =>
              History.of({
                ...h,
                events: () => Effect.fail(new Store.StoreError({ message: "D1 is gone" })),
              }),
            ),
          ),
        );
        expect([failed._tag, failed.message]).toEqual([
          "PullStatusFailed",
          "the events in D1: StoreError: D1 is gone",
        ]);
      }),
    );
  });
});

describe("crates/web/src/v1.rs RepoStatusView::read", () => {
  it.effect("says whether a repo uses MergeLoop (v1_says_whether_a_repo_uses_mergeloop)", () => {
    const a = app();
    const statusOf = statusIn(a);
    return a.run(
      Effect.gen(function* () {
        const mergeloop = Effect.map(statusOf([1]), ([p]) => p?.mergeloop);
        const off = yield* Effect.map(statusOf([1], Option.none()), ([p]) => p?.mergeloop);
        expect([off?.state, off?.installed, off?.has_config]).toEqual(["off", false, false]);
        // Installed, without a config file.
        yield* setUp((w) => w.setHasConfig(1, named, false, 0));
        const noFile = yield* mergeloop;
        expect([noFile?.state, noFile?.installed, noFile?.has_config]).toEqual([
          "off",
          true,
          false,
        ]);
        yield* setUp((w) => w.setEnabled(1, named, Option.some(true), 0));
        const forced = yield* mergeloop;
        expect([forced?.state, forced?.override]).toEqual(["on", "on"]);
        yield* setUp((w) => w.setConfigError(1, ID, Option.some("bad yaml")));
        const paused = yield* mergeloop;
        expect([paused?.state, paused?.config_error]).toEqual(["paused", "bad yaml"]);
        yield* setUp((w) => w.setEnabled(1, named, Option.some(false), 0));
        const turnedOff = yield* mergeloop;
        expect([turnedOff?.state, turnedOff?.override]).toEqual(["off", "off"]);
      }),
    );
  });

  it.effect(
    "says what holds or stops a PR before it is queued (v1_says_what_holds_or_stops_a_pr_before_it_is_queued)",
    () => {
      const a = app();
      const statusOf = statusIn(a);
      return a.run(
        Effect.gen(function* () {
          const mergeloop = Effect.map(statusOf([1]), ([p]) => p?.mergeloop);
          yield* known(1, ID, "o/r");
          // Before the queue first read the repo, nothing is known to hold it.
          const unread = yield* mergeloop;
          expect([unread?.hold, unread?.missing_key]).toEqual([null, null]);
          const agent = [
            { task: "rebase", provider: "anthropic" },
            { task: "fix", provider: "anthropic" },
            { task: "review", provider: "openai" },
          ] as const;
          yield* setUp((w) => w.setRepoRead(1, ID, true, agent));
          const priv = yield* mergeloop;
          expect(priv?.state).toBe("on");
          expect(priv?.hold).toEqual({
            reason: "no_subscription",
            layer: null,
            message: "private repos need a MergeLoop subscription",
          });
          expect(priv?.missing_key).toEqual({
            tasks: [
              { task: "rebase", provider: "anthropic" },
              { task: "fix", provider: "anthropic" },
              { task: "review", provider: "openai" },
            ],
            message: `the workspace has no Anthropic API key for the agent to resolve a rebase's conflicts or fix failed checks, and no OpenAI API key or ChatGPT login for the agent to review PRs: add one in the dashboard's settings, ${PUBLIC_URL}/o/settings`,
            settings_url: `${PUBLIC_URL}/o/settings`,
          });
          // A key for Anthropic, and a ChatGPT plan for OpenAI's models.
          const vault = yield* Vault;
          const scope = Scope.installation(1);
          yield* vault.set(scope, apiKeySecret("anthropic"), "sk-ant");
          const reviewOnly = yield* mergeloop;
          expect(reviewOnly?.missing_key?.tasks).toEqual([{ task: "review", provider: "openai" }]);
          yield* vault.set(scope, CHATGPT_LOGIN, "{}");
          expect((yield* mergeloop)?.missing_key).toBeNull();
          // A public repo, under the fair-use limit, needs no subscription.
          yield* setUp((w) => w.setRepoRead(1, ID, false, agent));
          expect((yield* mergeloop)?.hold).toBeNull();
          // Nor does anything hold a PR where the queue is off.
          yield* setUp(
            (w) => w.setRepoRead(1, ID, true, agent),
            (w) => w.setEnabled(1, named, Option.some(false), 0),
          );
          expect((yield* mergeloop)?.hold).toBeNull();
        }),
      );
    },
  );

  it.effect(
    "holds nothing for a subscription without billing (v1_holds_nothing_for_a_subscription_without_billing)",
    () => {
      const a = app({ stripe: Stripe.off });
      const statusOf = statusIn(a);
      return a.run(
        Effect.gen(function* () {
          yield* known(1, ID, "o/r");
          yield* setUp((w) =>
            w.setRepoRead(1, ID, true, [{ task: "rebase", provider: "anthropic" }]),
          );
          const [p] = yield* statusOf([1]);
          // Self-hosted, a private repo queues; the workspace still needs its own key.
          expect(p?.mergeloop.hold).toBeNull();
          expect(p?.mergeloop.missing_key?.tasks[0]?.task).toBe("rebase");
        }),
      );
    },
  );
});

/** The read with its own address, billing's gate and vault over the world's: what a test changes. */
const statusWith = (o: {
  readonly publicUrl?: string;
  readonly gate?: QueueBilling["Service"]["gate"];
  readonly vault?: (v: Vault["Service"]) => Vault["Service"];
}) =>
  PullStatus.layer({ publicUrl: o.publicUrl ?? PUBLIC_URL }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          QueueBilling,
          QueueBilling.of({
            gate: o.gate ?? (() => Effect.succeedNone),
            queued: () => Effect.void,
            jobStarted: () => Effect.void,
            jobEnded: () => Effect.void,
            jobRefused: () => Effect.void,
          }),
        ),
        Layer.succeed(QueueLanes, {
          ofRepo: () => Effect.succeed([]),
          read: () => Effect.succeed({ lanes: [], exits: [] }),
          events: () => Effect.succeed([]),
          need: () =>
            Effect.succeed({
              read: { lanes: [], exits: [] },
              exit: null,
              events: [],
              enqueued: null,
            }),
          review: () => Effect.succeed(Option.none()),
          retryForAuthor: () => Effect.succeed(false),
          retryPostForAuthor: () => Effect.succeed("not queued" as const),
        }),
        Layer.effect(
          Vault,
          Effect.map(Vault, (v) => (o.vault ?? ((x) => x))(v)),
        ),
      ),
    ),
  );

const mergeloopWith = (layer: ReturnType<typeof statusWith>) =>
  Effect.map(
    Effect.flatMap(PullStatus, (s) => s.of({ repoId: ID, name: repo }, Option.some(1), [1])),
    ([p]) => p?.mergeloop,
  ).pipe(Effect.provide(layer));

describe("the repo's status, at its edges", () => {
  const privateWithAgent = Effect.gen(function* () {
    yield* known(1, ID, "o/r");
    yield* setUp((w) => w.setRepoRead(1, ID, true, [{ task: "rebase", provider: "anthropic" }]));
  });

  it.effect("of a paused repo still says what would hold a PR, and the key it lacks", () => {
    const a = app();
    const statusOf = statusIn(a);
    return a.run(
      Effect.gen(function* () {
        yield* privateWithAgent;
        yield* setUp((w) => w.setConfigError(1, ID, Option.some("bad yaml")));
        const [p] = yield* statusOf([1]);
        expect(p?.mergeloop.state).toBe("paused");
        expect(p?.mergeloop.hold?.reason).toBe("no_subscription");
        expect(p?.mergeloop.missing_key?.tasks).toEqual([
          { task: "rebase", provider: "anthropic" },
        ]);
      }),
    );
  });

  it.effect("links the settings page from the dashboard's address, however it was given", () =>
    app().run(
      Effect.gen(function* () {
        yield* privateWithAgent;
        const m = yield* mergeloopWith(statusWith({ publicUrl: `${PUBLIC_URL}/` }));
        expect(m?.missing_key?.settings_url).toBe(`${PUBLIC_URL}/o/settings`);
      }),
    ),
  );

  it.effect("fails when billing's gate fails: never read as nothing holding it", () =>
    app().run(
      Effect.gen(function* () {
        yield* privateWithAgent;
        const failed = yield* Effect.flip(
          mergeloopWith(
            statusWith({
              gate: () =>
                Effect.fail(new BillingUnavailable({ reason: "D1 is down", cause: undefined })),
            }),
          ),
        );
        expect(failed).toMatchObject({ _tag: "PullStatusFailed", what: "the workspace's plan" });
      }),
    ),
  );

  it.effect("fails when the vault fails: never read as a key it has", () =>
    app().run(
      Effect.gen(function* () {
        yield* privateWithAgent;
        const failed = yield* Effect.flip(
          mergeloopWith(
            statusWith({
              vault: (v) => ({
                ...v,
                hasModelKey: () => Effect.fail(new SecretRowsError({ message: "down" })),
              }),
            }),
          ),
        );
        expect(failed).toMatchObject({
          _tag: "PullStatusFailed",
          what: "the workspace's model keys",
        });
      }),
    ),
  );

  it("finds a PR in whichever of the repo's lanes holds it", () => {
    const other = { ...shown, trunk: "release", entries: [] };
    const second = { ...shown, trunk: "next" };
    expect(queueOf([other, second], 4)?.trunk).toBe("next");
  });
});

describe("the read's parts", () => {
  it.effect("asks billing's gate only of a repo the queue has read, as private or not", () => {
    const gated: Array<boolean> = [];
    const status = PullStatus.layer({ publicUrl: PUBLIC_URL }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            QueueBilling,
            QueueBilling.of({
              gate: (_id, _account, isPrivate) =>
                Effect.sync(() => {
                  gated.push(isPrivate);
                  return Option.some({ reason: { kind: "fair_use_limit" }, comment: "" });
                }),
              queued: () => Effect.void,
              jobStarted: () => Effect.void,
              jobEnded: () => Effect.void,
              jobRefused: () => Effect.void,
            }),
          ),
          Layer.succeed(QueueLanes, {
            ofRepo: () => Effect.succeed([]),
            read: () => Effect.succeed({ lanes: [], exits: [] }),
            events: () => Effect.succeed([]),
            need: () =>
              Effect.succeed({
                read: { lanes: [], exits: [] },
                exit: null,
                events: [],
                enqueued: null,
              }),
            review: () => Effect.succeed(Option.none()),
            retryForAuthor: () => Effect.succeed(false),
            retryPostForAuthor: () => Effect.succeed("not queued" as const),
          }),
        ),
      ),
    );
    const hold = Effect.map(
      Effect.flatMap(PullStatus, (s) => s.of({ repoId: ID, name: repo }, Option.some(1), [1])),
      ([p]) => p?.mergeloop.hold?.reason ?? null,
    ).pipe(Effect.provide(status));
    return app().run(
      Effect.gen(function* () {
        yield* known(1, ID, "o/r");
        expect(yield* hold).toBeNull();
        yield* setUp((w) => w.setRepoRead(1, ID, false, []));
        expect(yield* hold).toBe("fair_use_limit");
        expect(gated).toEqual([false]);
      }),
    );
  });

  it("tells a merge outside the queue as merged, and any other exit as neither", () => {
    const states = pullStates(
      repo,
      "https://m.test/",
      repoStatus(false, Option.none()),
      {
        lanes: [],
        exits: [
          { pr: 1, outcome: "merged-outside", detail: "def", at: "t1" },
          { pr: 2, outcome: "dequeued", detail: "removed", at: "t2" },
          { pr: 3, outcome: "cancelled", detail: "closed", at: "t3" },
        ],
      },
      [1, 2, 3],
    );
    expect(states.map((p) => [p.merged, p.ejected])).toEqual([
      [{ at: "t1", sha: "def" }, null],
      [null, null],
      [null, null],
    ]);
    // The dashboard's address, however it was given.
    expect(states[0]?.url).toBe("https://m.test/o/r/pull/1");
  });

  it("a_layer_holds_its_stack_for_its_own_reason", () => {
    const hold: Hold.Hold = { kind: "layer", number: 4, hold: { kind: "changes_requested" } };
    const view = Effect.runSync(
      laneView(
        "o/r",
        "main",
        { ...lane, entries: [entry(7, { kind: "held", hold }, [4, 7])] },
        {
          kinds: () => Effect.succeed([]),
          review: () => Option.none(),
        },
      ),
    );
    expect(queueOf([view], 4)?.hold).toEqual({
      reason: "changes_requested",
      layer: 4,
      message: Hold.display(hold),
    });
  });

  it("a repo of a suspended installation is off (unlike the Rust, which read it as on)", () => {
    const state = {
      repoId: ID,
      repo,
      installationId: 1,
      enabled: Option.some(true),
      hasConfig: true,
      configError: Option.none(),
      private: Option.none(),
      agent: [],
      suspended: true,
    };
    expect(repoStatus(true, Option.some(state)).state).toBe("off");
    expect(repoStatus(true, Option.some({ ...state, suspended: false })).state).toBe("on");
    expect(repoStatus(false, Option.some({ ...state, suspended: false })).state).toBe("off");
  });

  it("names each provider once, its tasks in their order", () => {
    expect(
      missingKeyMessage(
        [
          { task: "review", provider: "openrouter" },
          { task: "rebase", provider: "anthropic" },
          { task: "fix", provider: "openrouter" },
        ],
        "u",
      ),
    ).toBe(
      "the workspace has no OpenRouter API key for the agent to review PRs or fix failed checks, and no Anthropic API key for the agent to resolve a rebase's conflicts: add one in the dashboard's settings, u",
    );
  });
});

describe("the repository object's side of the events read", () => {
  const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

  it.effect("is its events newest first, of the PR asked or of all, at most as many as asked", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.record(4, "enqueued", "", 1_000);
      yield* store.record(5, "enqueued", "", 2_000);
      yield* store.record(4, "rebasing", "onto main", 3_000);
      const kinds = (pr: Option.Option<number>, limit: number) =>
        Effect.map(queueEvents(pr, limit), (es) => es.map((e) => `${e.pr} ${e.kind}`));
      expect(yield* kinds(Option.none(), 10)).toEqual(["4 rebasing", "5 enqueued", "4 enqueued"]);
      expect(yield* kinds(Option.some(4), 10)).toEqual(["4 rebasing", "4 enqueued"]);
      expect(yield* kinds(Option.none(), 2)).toEqual(["4 rebasing", "5 enqueued"]);
      const [first] = yield* queueEvents(Option.some(4), 1);
      expect(Object.keys(first ?? {}).sort()).toEqual(["at", "kind", "message", "pr"]);
      expect(first?.message).toBe("onto main");
    }).pipe(Effect.provide(stores)),
  );
});

describe("the repository object's side of the read", () => {
  const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

  it.effect(
    "is its lanes as the queue's route shows them, and the last exit of each PR asked",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.RepoStore;
        yield* store.saveLane("main", lane);
        const summary = Lane.emptyPrSummary;
        yield* store.recordExit("main", 8, "merged", "abc", Option.none(), summary, 1_000);
        yield* store.recordExit("main", 9, "ejected", "first", Option.none(), summary, 2_000);
        yield* store.recordExit(
          "main",
          9,
          "ejected",
          "checks failed",
          Option.none(),
          summary,
          3_000,
        );
        yield* store.recordExit("main", 11, "merged", "not asked", Option.none(), summary, 4_000);
        const got = yield* queueRead(repo, [8, 9, 10]);
        expect(got.lanes).toEqual([shown]);
        expect(
          [...got.exits].sort((a, b) => a.pr - b.pr).map((e) => [e.pr, e.outcome, e.detail]),
        ).toEqual([
          [8, "merged", "abc"],
          [9, "ejected", "checks failed"],
        ]);
        expect(Object.keys(got.exits[0] ?? {}).sort()).toEqual(["at", "detail", "outcome", "pr"]);
      }).pipe(Effect.provide(stores)),
  );
});
