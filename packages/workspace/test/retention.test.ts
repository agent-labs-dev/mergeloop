import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Scope, SecretRows } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Billing } from "../src/Billing.ts";
import { Projection } from "../src/Projection.ts";
import { RETENTION_MS, Retention } from "../src/Retention.ts";
import { Settings } from "../src/Settings.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { event, exit, INSTALLATION, name, repo } from "./fixtures.ts";
import { exec, Services, T0 } from "./support.ts";

const NOW = T0 + RETENTION_MS;

const count = (table: string) =>
  Effect.map(exec(`SELECT count(*) AS n FROM ${table}`), (rows) => rows[0]?.n);

describe("Retention", () => {
  it.effect("oldHistoryGoesInBoundedChunksAndTheEdgeStays", () =>
    Effect.gen(function* () {
      const r = yield* Retention;
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        ...Array.from({ length: 5 }, (_, i) =>
          exit(1, i + 1, i + 1, "merged", { at: T0 - 1 - i, steps: { waiting: 1 } }),
        ),
        // Exactly 13 months old: kept.
        exit(1, 9, 9, "merged", { at: T0, steps: { waiting: 1 } }),
        event(1, 10, 1, "fix", "x", T0 - 1),
        event(1, 11, 1, "fix", "x", T0),
      ]);
      // Two of each kind a call: step rows, exits, the event; each row counted once.
      expect(yield* r.prune(NOW, 2)).toEqual({ deleted: 5, remaining: 6 });
      expect(yield* r.prune(NOW, 2)).toEqual({ deleted: 4, remaining: 2 });
      expect(yield* r.prune(NOW, 2)).toEqual({ deleted: 2, remaining: 0 });
      expect(yield* r.prune(NOW, 2)).toEqual({ deleted: 0, remaining: 0 });
      expect([yield* count("exits"), yield* count("exit_steps"), yield* count("events")]).toEqual([
        1, 1, 1,
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRepoGoneLongerThanRetentionGoesWithItsHistory", () =>
    Effect.gen(function* () {
      const r = yield* Retention;
      const w = yield* Workspaces;
      yield* w.setHasConfig(1, { repoId: 1, name: name("o/a") }, true, T0);
      yield* w.setHasConfig(1, { repoId: 2, name: name("o/b") }, true, T0);
      yield* (yield* Projection).apply([
        exit(1, 1, 1, "merged", { at: NOW - 10 }),
        exit(2, 1, 1, "merged", { at: NOW - 10 }),
        {
          _tag: "Lane",
          at: T0,
          installationId: INSTALLATION,
          repoId: 1,
          trunk: "main",
          lane: Option.some(Lane.emptyLane),
          version: 1,
        },
      ]);
      yield* w.forget(1, 1, T0 - 1);
      yield* w.forget(1, 2, T0);
      yield* r.prune(NOW, 1);
      while ((yield* r.prune(NOW, 1)).remaining > 0) {}
      const repos = yield* exec("SELECT repo_id FROM repos ORDER BY repo_id");
      expect(repos.map((x) => x.repo_id)).toEqual([2]);
      const exits = yield* exec("SELECT repo_id FROM exits");
      expect(exits.map((x) => x.repo_id)).toEqual([2]);
      expect([yield* count("lane_views"), yield* count("lane_entries")]).toEqual([0, 0]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("goneReposGoAChunkAtATimeAndOnlyOnceNothingRefersToThem", () =>
    Effect.gen(function* () {
      const r = yield* Retention;
      const w = yield* Workspaces;
      for (let i = 1; i <= 5; i++) {
        yield* w.setHasConfig(1, { repoId: i, name: name(`o/r${i}`) }, true, T0);
      }
      // Repo 1 has more exits than a chunk; recent ones.
      yield* (yield* Projection).apply(
        Array.from({ length: 5 }, (_, k) => exit(1, k + 1, k + 1, "merged", { at: NOW - 10 })),
      );
      for (let i = 1; i <= 5; i++) yield* w.forget(1, i, T0 - 1);
      const repos = Effect.map(exec("SELECT repo_id FROM repos ORDER BY repo_id"), (rows) =>
        rows.map((x) => x.repo_id),
      );
      // Two of the four others, and two of repo 1's exits: repo 1 stays while it has any.
      expect((yield* r.prune(NOW, 2)).deleted).toBe(4);
      expect(yield* repos).toEqual([1, 4, 5]);
      yield* r.prune(NOW, 2);
      expect(yield* repos).toEqual([1]);
      while ((yield* r.prune(NOW, 2)).remaining > 0) {}
      expect(yield* repos).toEqual([]);
      expect(yield* count("exits")).toBe(0);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aLaneTombstoneGoesWhenItsDeleteIsThatOld", () =>
    Effect.gen(function* () {
      const r = yield* Retention;
      yield* repo(1, 1, "o/a");
      const tomb = (trunk: string, at: number) => ({
        _tag: "Lane" as const,
        at,
        installationId: INSTALLATION,
        repoId: 1,
        trunk,
        lane: Option.none(),
        version: 2,
      });
      // A lane saved as long ago, and not deleted, stays: only tombstones age out.
      const saved = { ...tomb("kept", T0 - 1), lane: Option.some(Lane.emptyLane) };
      yield* (yield* Projection).apply([tomb("old", T0 - 1), tomb("new", T0), saved]);
      while ((yield* r.prune(NOW, 10)).remaining > 0) {}
      const left = yield* exec("SELECT trunk FROM lane_views ORDER BY trunk");
      expect(left.map((x) => x.trunk)).toEqual(["kept", "new"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("anUninstalledAppsRowsGoInChunksAndItsHistoryWaits", () =>
    Effect.gen(function* () {
      const r = yield* Retention;
      const w = yield* Workspaces;
      const b = yield* Billing;
      const s = yield* Settings;
      const rows = yield* SecretRows;
      yield* w.saveWorkspaces(
        [
          { installationId: 1, account: "acme", accountType: "Organization", avatarUrl: "" },
          { installationId: 2, account: "beta", accountType: "Organization", avatarUrl: "" },
        ],
        T0,
      );
      for (const i of [1, 2]) {
        yield* w.setHasConfig(i, { repoId: i, name: name(`o/r${i}`) }, true, T0);
        yield* s.set(i, "build", { enabled: true }, T0);
        yield* b.setSubscription(i, {
          customer: "c",
          id: "s",
          item: "i",
          status: "active",
          quantity: 1,
          trialEnd: Option.none(),
        });
        for (const login of ["a", "b", "c"]) yield* b.addSeat(i, login, T0);
        yield* b.recordFairUse(i, "pr", T0);
        yield* rows.put({
          scope: Scope.installation(i),
          name: "k",
          nonce: Uint8Array.of(1),
          ciphertext: Uint8Array.of(2),
          hint: "h",
          keyId: "k",
        });
      }
      yield* (yield* Projection).apply([exit(1, 1, 1, "merged", { at: T0 })]);
      // A row of each kind a call: secrets, settings, fair use, the account, the repo.
      expect(yield* r.forgetInstallation(1, T0, 1)).toEqual({ deleted: 5, remaining: 0 });
      const of = (table: string, where = "installation_id = ?") =>
        Effect.map(exec(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, 1), (x) => x[0]?.n);
      expect([
        yield* of("workspaces"),
        yield* of("workspace_settings"),
        yield* of("fair_use"),
        yield* of("secrets", "scope = 'installation:' || ?"),
        yield* of("repos", "installation_id = ? AND gone_at IS NULL"),
      ]).toEqual([0, 0, 0, 0, 0]);
      // Kept: billing and seats, as in Rust; history; the former repository; and the other
      // installation untouched.
      expect([
        yield* of("billing"),
        yield* of("seats"),
        yield* of("exits"),
        yield* of("repos"),
      ]).toEqual([1, 3, 1, 1]);
      expect(Option.isSome(yield* s.get(2, "build"))).toBe(true);
      expect((yield* b.seats(2, 10, Option.none())).rows.length).toBe(3);
      expect(Option.isSome(yield* rows.get(Scope.installation(2), "k"))).toBe(true);
      expect((yield* w.reposOf(2, 10, Option.none())).rows.length).toBe(1);
      // Retention then takes its history, 13 months on.
      while ((yield* r.prune(T0 + RETENTION_MS + 1, 10)).remaining > 0) {}
      expect([yield* of("exits"), yield* of("repos")]).toEqual([0, 0]);
    }).pipe(Effect.provide(Services)),
  );
});
