// What a read of the repo saw, recorded on its workspace's row (`repoReadRecorded`), as the
// Rust's `set_repo_read`: its visibility, and the agent's tasks its settings run, over the real
// workspace stores and vault on SQLite.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { RepoConfig, RepoName, ReviewSettings } from "@mergeloop/core";
import { RUST_DEFAULTS } from "@mergeloop/handlers";
import { StoreError } from "@mergeloop/store";
import { apiKeySecret, Scope, SecretRowsError, Vault } from "@mergeloop/vault";
import { Batch, migrate, primaryServices, Settings, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { agentTasks, repoReadRecorded } from "../src/QueueEnv.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const held = { repo: REPO, repoId: 42, installationId: 7 };
const T0 = Date.UTC(2026, 11, 21);
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

/** Every statement the workspace's database is sent, for a test to read. */
const sent: Array<string> = [];
const recording = Layer.succeed(Statement.CurrentTransformer, (statement) =>
  Effect.sync(() => {
    sent.push(statement.compile()[0]);
    return statement;
  }),
);

const workspace = Vault.layerFromKeys(Redacted.make(KEY)).pipe(
  Layer.provideMerge(Layer.mergeAll(primaryServices, Workspaces.layer)),
  Layer.provideMerge(Layer.effectDiscard(migrate)),
  Layer.provideMerge(Batch.sqlite),
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(recording),
);

const fixOff: RepoConfig.RepoSettings = {
  ...RUST_DEFAULTS,
  fix_ci: { enabled: false, attempts: 3 },
};

describe("the agent's tasks a repo runs, as the Rust's read records them", () => {
  it("the rebase always; the fix where it may try; the review where it is on", () => {
    const on = (s: RepoConfig.RepoSettings, review: boolean) =>
      agentTasks(s, review).map((t) => t.task);
    expect(on(RUST_DEFAULTS, true)).toEqual(["rebase", "fix", "review"]);
    expect(on(RUST_DEFAULTS, false)).toEqual(["rebase", "fix"]);
    expect(on(fixOff, true)).toEqual(["rebase", "review"]);
    expect(on(fixOff, false)).toEqual(["rebase"]);
    // One try left is a fix still.
    expect(on({ ...RUST_DEFAULTS, fix_ci: { enabled: true, attempts: 1 } }, false)).toEqual([
      "rebase",
      "fix",
    ]);
    // No tries left is no fix, as an off one.
    expect(on({ ...RUST_DEFAULTS, fix_ci: { enabled: true, attempts: 0 } }, false)).toEqual([
      "rebase",
    ]);
  });

  it("each on the provider its task's model runs on", () => {
    const settings: RepoConfig.RepoSettings = {
      ...RUST_DEFAULTS,
      agent: {
        ...RUST_DEFAULTS.agent,
        overrides: {
          rebase: Option.some({ provider: "openrouter", model: "a-rebase-model" }),
          fix: Option.some({ provider: "openai", model: "a-fix-model" }),
          review: Option.some({ provider: "openai", model: "gpt-5" }),
        },
      },
    };
    expect(agentTasks(settings, true)).toEqual([
      { task: "rebase", provider: "openrouter" },
      { task: "fix", provider: "openai" },
      { task: "review", provider: "openai" },
    ]);
    // None overridden: each on the default's.
    expect(agentTasks(RUST_DEFAULTS, true).map((t) => t.provider)).toEqual([
      RUST_DEFAULTS.agent.provider,
      RUST_DEFAULTS.agent.provider,
      RUST_DEFAULTS.agent.provider,
    ]);
  });
});

describe("what a read saw, recorded on the repo's row", () => {
  /** How many rows the database has changed since it opened. */
  const changes = Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(sql<{ n: number }>`SELECT total_changes() AS n`, (rows) => rows[0]?.n ?? 0),
  );
  const row = Effect.flatMap(Workspaces, (w) =>
    Effect.map(w.liveRepo(42), (r) => Option.getOrThrow(r)),
  );

  it.effect(
    "a row with no visibility gets it at the first read, where the review's privacy read failed before",
    () =>
      Effect.gen(function* () {
        const w = yield* Workspaces;
        // Turned on in the dashboard before discovery read it: no visibility.
        yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(true), T0);
        expect((yield* row).private).toEqual(Option.none());
        yield* repoReadRecorded(held, false, RUST_DEFAULTS);
        expect((yield* row).private).toEqual(Option.some(false));
        // No key for the review's model and nothing saved: the review off, as the gate decides.
        expect((yield* row).agent.map((t) => t.task)).toEqual(["rebase", "fix"]);
      }).pipe(Effect.provide(workspace)),
  );

  it.effect("made private, then public: each recorded at the next read", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(true), T0);
      for (const isPrivate of [false, true, false]) {
        yield* repoReadRecorded(held, isPrivate, RUST_DEFAULTS);
        expect((yield* row).private, `${isPrivate}`).toEqual(Option.some(isPrivate));
      }
    }).pipe(Effect.provide(workspace)),
  );

  it.effect("the review's key, or the workspace's saved choice, turns its task on", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(true), T0);
      const [provider] = RepoConfig.agentModel(RUST_DEFAULTS.agent, "review");
      yield* (yield* Vault).set(Scope.installation(7), apiKeySecret(provider), "sk-fake-review");
      yield* repoReadRecorded(held, false, RUST_DEFAULTS);
      expect((yield* row).agent.map((t) => t.task)).toEqual(["rebase", "fix", "review"]);
      // Saved off by the workspace: off, the key or not.
      yield* (yield* Settings).set(
        7,
        "review",
        { ...ReviewSettings.DEFAULT_SETTINGS, enabled: false },
        T0,
      );
      yield* repoReadRecorded(held, false, RUST_DEFAULTS);
      expect((yield* row).agent.map((t) => t.task)).toEqual(["rebase", "fix"]);
    }).pipe(Effect.provide(workspace)),
  );

  it.effect("a read that saw nothing new changes no row: its one write writes nothing", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(true), T0);
      yield* repoReadRecorded(held, true, fixOff);
      const before = yield* changes;
      const was = yield* row;
      sent.length = 0;
      yield* repoReadRecorded(held, true, fixOff);
      // The review's settings and its model's key, read as the gate reads them (the Rust's read
      // reads them each tick too), and its one write, which writes nothing.
      expect(sent.map((x) => x.trim().split(/\s+/).slice(0, 4).join(" "))).toEqual([
        "SELECT settings FROM workspace_settings",
        "SELECT scope, name, nonce,",
        "UPDATE repos SET private",
      ]);
      expect(yield* changes).toBe(before);
      expect(yield* row).toEqual(was);
    }).pipe(Effect.provide(workspace)),
  );

  it.effect(
    "each of its three calls failing, or throwing, is the recording's failure, for the read to say",
    () =>
      Effect.gen(function* () {
        const w = yield* Workspaces;
        yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(true), T0);
        const settings = yield* Settings;
        const vault = yield* Vault;
        const busy = new StoreError({ message: "D1 is busy" });
        for (const [name, over] of [
          [
            "the review's settings",
            Layer.succeed(Settings, { ...settings, get: () => Effect.fail(busy) }),
          ],
          [
            "the model's key",
            Layer.succeed(Vault, {
              ...vault,
              hasModelKey: () => Effect.fail(new SecretRowsError({ message: "D1 is busy" })),
            }),
          ],
          [
            "the row's write",
            Layer.succeed(Workspaces, { ...w, setRepoRead: () => Effect.fail(busy) }),
          ],
          [
            "the row's write throwing",
            Layer.succeed(Workspaces, {
              ...w,
              setRepoRead: () => Effect.die(new Error("the driver threw")),
            }),
          ],
        ] as ReadonlyArray<readonly [string, Layer.Layer<Settings | Vault | Workspaces>]>) {
          const exit = yield* Effect.exit(
            repoReadRecorded(held, false, RUST_DEFAULTS).pipe(Effect.provide(over)),
          );
          expect(exit._tag, name).toBe("Failure");
        }
        // Nothing recorded by any of them.
        expect((yield* row).private).toEqual(Option.none());
      }).pipe(Effect.provide(workspace)),
  );
});
