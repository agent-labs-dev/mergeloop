// The writes' and the sweeps' tenant boundaries: two installations holding the same repository id
// (a repository transferred from A to B), the same names and logins, with different content.
import { describe, expect, it } from "@effect/vitest";
import { Scope, SecretRows } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Billing } from "../src/Billing.ts";
import { Projection } from "../src/Projection.ts";
import { RETENTION_MS, Retention } from "../src/Retention.ts";
import { Settings } from "../src/Settings.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { exit, name } from "./fixtures.ts";
import { exec, Services, T0 } from "./support.ts";

const A = 1;
const B = 2;
const R = 7;

/** Repo 7 was A's as `a/r`; it moved to B as `b/r`. A keeps a live repo `o/x` of its own. */
const transferred = Effect.gen(function* () {
  const w = yield* Workspaces;
  yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0);
  yield* w.setHasConfig(A, { repoId: 8, name: name("o/x") }, true, T0);
  yield* w.setHasConfig(B, { repoId: R, name: name("b/r") }, true, T0 + 1);
  yield* w.setHasConfig(B, { repoId: 9, name: name("o/x") }, true, T0 + 1);
  return w;
});

const row = (installationId: number, repoId: number) =>
  Effect.map(
    exec(
      "SELECT name, gone_at, has_config, config_error, private FROM repos WHERE installation_id = ? AND repo_id = ?",
      installationId,
      repoId,
    ),
    (rows) => ({ ...rows[0] }),
  );

describe("writes stay in their installation", () => {
  it.effect("aWriteToTheOldInstallationsIdChangesNotTheNewOnesRow", () =>
    Effect.gen(function* () {
      const w = yield* transferred;
      const before = yield* row(B, R);
      yield* w.setConfigError(A, R, Option.some("A's error"));
      yield* w.setRepoRead(A, R, true, [{ task: "fix", provider: "anthropic" }]);
      yield* w.forget(A, R, T0 + 5);
      expect(yield* row(B, R)).toEqual(before);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("replaceHasConfigTouchesOnlyItsInstallation", () =>
    Effect.gen(function* () {
      const w = yield* transferred;
      yield* w.replaceHasConfig(A, [], T0 + 5);
      expect([(yield* row(B, R)).has_config, (yield* row(B, 9)).has_config]).toEqual([1, 1]);
      expect((yield* row(A, 8)).has_config).toBe(0);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRenameRetiresAndOwnsWithinItsInstallation", () =>
    Effect.gen(function* () {
      const w = yield* transferred;
      // A no longer holds repo 7 live: its rename of it changes nothing, A's `o/x` included.
      yield* w.rename(A, { repoId: R, name: name("o/x") }, T0 + 5);
      expect((yield* row(A, 8)).gone_at).toBe(null);
      // B renames its repo 7 to `o/y`: A's repos are not B's to retire.
      yield* w.setHasConfig(A, { repoId: 10, name: name("o/y") }, true, T0 + 5);
      yield* w.rename(B, { repoId: R, name: name("o/y") }, T0 + 6);
      expect([(yield* row(A, 10)).gone_at, (yield* row(B, R)).name]).toEqual([null, "o/y"]);
    }).pipe(Effect.provide(Services)),
  );
});

describe("sweeps stay in their installation", () => {
  it.effect("pruningATransferredReposFormerRowLeavesTheNewInstallationsHistory", () =>
    Effect.gen(function* () {
      const w = yield* transferred;
      void w;
      // Past the cut: A's row of repo 7 went at T0 + 1, its exit at T0.
      const late = T0 + RETENTION_MS + 10;
      // B's history of repo 7, recent; A's former row of it, gone long enough.
      yield* (yield* Projection).apply([
        exit(R, 1, 1, "merged", { installationId: B, steps: { waiting: 1 }, at: late }),
        exit(R, 1, 1, "merged", { installationId: A, steps: { waiting: 1 }, at: T0 }),
      ]);
      const r = yield* Retention;
      for (let i = 0; i < 10 && (yield* r.prune(late, 1)).remaining > 0; i++) {}
      const left = (table: string) =>
        Effect.map(exec(`SELECT installation_id AS i FROM ${table} ORDER BY 1`), (rows) =>
          rows.map((x) => x.i),
        );
      expect([yield* left("exits"), yield* left("exit_steps")]).toEqual([[B], [B]]);
      // A's former row went; B's live row stays.
      const repos = yield* exec("SELECT installation_id AS i FROM repos WHERE repo_id = ?", R);
      expect(repos.map((x) => x.i)).toEqual([B]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("forgettingAnInstallationKeepsEveryOtherInstallationsRows", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const b = yield* Billing;
      const st = yield* Settings;
      const secrets = yield* SecretRows;
      // Forgetting B: A's rows sort first by every key, so a delete that lost its installation
      // would take A's before B's.
      for (const i of [A, B]) {
        yield* w.saveWorkspaces(
          [{ installationId: i, account: `acct${i}`, accountType: "User", avatarUrl: "" }],
          T0,
        );
        yield* b.recordFairUse(i, "pr", T0);
        yield* b.addSeat(i, "ann", T0);
        yield* st.set(i, "build", { enabled: true }, T0);
        yield* secrets.put({
          scope: Scope.installation(i),
          name: "k",
          nonce: Uint8Array.of(1),
          ciphertext: Uint8Array.of(2),
          hint: "h",
          keyId: "k",
        });
        yield* w.setHasConfig(i, { repoId: 100 + i, name: name(`o/r${i}`) }, true, T0);
      }
      while ((yield* (yield* Retention).forgetInstallation(B, T0, 1)).remaining > 0) {}
      const of = (table: string, column = "installation_id") =>
        Effect.map(exec(`SELECT ${column} AS i FROM ${table} ORDER BY 1`), (rows) =>
          rows.map((x) => x.i),
        );
      expect([
        yield* of("workspaces"),
        yield* of("fair_use"),
        yield* of("workspace_settings"),
        yield* of("secrets", "scope"),
        yield* of("repos WHERE gone_at IS NULL"),
      ]).toEqual([[A], [A], [A], [`installation:${A}`], [A]]);
      // Seats stay, as in Rust: an uninstall touches nothing the subscription bills.
      expect(yield* of("seats")).toEqual([A, B]);
    }).pipe(Effect.provide(Services)),
  );
});

describe("billing stays in its installation", () => {
  it.effect("eachReadAndWriteIsOneInstallations", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      yield* b.setSubscription(A, {
        customer: "c",
        id: "s",
        item: "i",
        status: "active",
        quantity: 1,
        trialEnd: Option.none(),
      });
      expect(yield* b.subscription(B)).toEqual(Option.none());
      // B's first: a refund that lost its installation would take B's.
      for (const i of [B, A]) {
        yield* b.addSeat(i, "bob", T0);
        yield* b.recordFairUse(i, "job", 30);
      }
      expect(yield* b.removeSeat(A, "bob")).toBe(true);
      expect((yield* b.seats(B, 10, Option.none())).rows).toEqual(["bob"]);
      yield* b.unrecordFairUse(A, "job", 30);
      expect([yield* b.fairUseSince(A, "job", 0), yield* b.fairUseSince(B, "job", 0)]).toEqual([
        0, 1,
      ]);
    }).pipe(Effect.provide(Services)),
  );
});
