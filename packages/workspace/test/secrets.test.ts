// `@mergeloop/vault`'s `Vault` over this package's `SecretRows`, on SQLite held to D1's limits.
import { describe, expect, it } from "@effect/vitest";
import { RepoConfig, ReviewSettings } from "@mergeloop/core";
import { Scope, type SecretCursor, SecretRows, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { secretRows } from "../src/index.ts";
import { MAX_VALUE_BYTES } from "../src/internal.ts";
import { Settings } from "../src/Settings.ts";
import { Db, exec, Services, T0 } from "./support.ts";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const NEW = "HwECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const W = Scope.installation(7);

const Rows = secretRows.pipe(Layer.provideMerge(Db));
const vaultOn = (keys: string) =>
  Vault.layerFromKeys(Redacted.make(keys)).pipe(Layer.provideMerge(Rows));

/** Runs `self` with a vault of `keys` over the rows the context holds. */
const withKeys = <A, E, R>(keys: string, self: Effect.Effect<A, E, R | Vault>) =>
  Effect.gen(function* () {
    const rows = yield* SecretRows;
    return yield* Effect.provide(
      self,
      Vault.layerFromKeys(Redacted.make(keys)).pipe(Layer.provide(Layer.succeed(SecretRows, rows))),
    );
  });

const value = (read: Option.Option<{ readonly value: Redacted.Redacted<string> }>) =>
  Option.getOrUndefined(Option.map(read, (r) => Redacted.value(r.value)));

describe("SecretRows on the workspace database", () => {
  it.effect("theVaultSetsAndGetsThroughIt", () =>
    Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.set(W, "anthropic-api-key", "sk-ant-1234");
      const read = yield* vault.get(W, "anthropic-api-key");
      expect(value(read)).toBe("sk-ant-1234");
      expect(Option.map(read, (r) => Option.isNone(r.reseal))).toEqual(Option.some(true));
      expect(Option.map(yield* vault.status(W, "anthropic-api-key"), (s) => s.hint)).toEqual(
        Option.some("1234"),
      );
      expect(yield* vault.get(Scope.installation(8), "anthropic-api-key")).toEqual(Option.none());
      yield* vault.delete(W, "anthropic-api-key");
      expect(yield* vault.get(W, "anthropic-api-key")).toEqual(Option.none());
    }).pipe(Effect.provide(vaultOn(KEY))),
  );

  it.effect("aLegacyRowWithoutAKeyIdReadsAndIsResealed", () =>
    Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.set(W, "github-app", "{}");
      // As imported from Postgres: no key id.
      yield* exec("UPDATE secrets SET key_id = NULL");
      const read = Option.getOrThrow(yield* vault.get(W, "github-app"));
      expect(Redacted.value(read.value)).toBe("{}");
      const reseal = Option.getOrThrow(read.reseal);
      expect((yield* reseal)._tag).toBe("Resealed");
      const [row] = yield* exec("SELECT key_id, hint FROM secrets");
      expect(row?.key_id).toBe(vault.currentKeyId);
      expect(Option.isNone(Option.getOrThrow(yield* vault.get(W, "github-app")).reseal)).toBe(true);
    }).pipe(Effect.provide(vaultOn(KEY))),
  );

  it.effect("aFullRotationSweepEndsWithAnUnopenableRowPresent", () =>
    Effect.gen(function* () {
      // Sealed under the old key, then the new one goes first.
      const old = yield* withKeys(
        KEY,
        Effect.gen(function* () {
          const vault = yield* Vault;
          for (let i = 0; i < 5; i++) yield* vault.set(Scope.installation(i), "k", `value-${i}`);
          yield* vault.set(Scope.instance, "github-app", "{}");
          return vault.currentKeyId;
        }),
      );
      // A row no key opens.
      yield* exec(
        "INSERT INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at) VALUES ('installation:3', 'junk', ?, ?, 'x', NULL, 0)",
        new Uint8Array(12),
        new Uint8Array(40),
      );
      yield* withKeys(
        `${NEW},${KEY}`,
        Effect.gen(function* () {
          const vault = yield* Vault;
          expect(vault.currentKeyId).not.toBe(old);
          let cursor: SecretCursor | undefined;
          let rotated = 0;
          let unopenable = 0;
          let done = false;
          for (let step = 0; step < 10 && !done; step++) {
            const r = yield* vault.rotateSweep(2, cursor);
            rotated += r.rotated;
            unopenable += r.unopenableCount;
            done = r.done;
            cursor = Option.getOrUndefined(r.cursor);
          }
          expect([done, rotated, unopenable]).toEqual([true, 6, 1]);
          expect(value(yield* vault.get(Scope.installation(4), "k"))).toBe("value-4");
          const left = yield* exec(
            "SELECT name FROM secrets WHERE key_id IS NOT ?",
            vault.currentKeyId,
          );
          expect(left.map((r) => r.name)).toEqual(["junk"]);
        }),
      );
    }).pipe(Effect.provide(Rows)),
  );

  it.effect("listUnrotatedPagesInCodePointOrderAndCountsWhatIsLeft", () =>
    Effect.gen(function* () {
      const rows = yield* SecretRows;
      const put = (scope: Scope, name: string, keyId: string) =>
        rows.put({
          scope,
          name,
          nonce: Uint8Array.of(1),
          ciphertext: Uint8Array.of(2),
          hint: "h",
          keyId,
        });
      yield* put(Scope.installation(2), "b", "old");
      yield* put(Scope.installation(10), "a", "old");
      yield* put(Scope.instance, "z", "new");
      yield* put(Scope.instance, "é", "old");
      yield* exec("UPDATE secrets SET key_id = NULL WHERE name = 'é'");
      const page = yield* rows.listUnrotated("new", 2);
      // Code point order of the raw keys: "installation:10" before "installation:2".
      expect(page.rows.map((r) => [r.scopeKey, r.name])).toEqual([
        ["installation:10", "a"],
        ["installation:2", "b"],
      ]);
      expect(page.remaining).toBe(1);
      const last = page.rows[1];
      const next = yield* rows.listUnrotated(
        "new",
        2,
        last && { scopeKey: last.scopeKey, name: last.name },
      );
      expect([next.rows.map((r) => r.name), next.remaining]).toEqual([["é"], 0]);
      expect((yield* rows.listUnrotated("new", 0)).remaining).toBe(3);
    }).pipe(Effect.provide(Rows)),
  );

  it.effect("replaceCiphertextSwapsOnlyOverTheNonceItRead", () =>
    Effect.gen(function* () {
      const rows = yield* SecretRows;
      yield* rows.put({
        scope: W,
        name: "n",
        nonce: Uint8Array.of(1),
        ciphertext: Uint8Array.of(2),
        hint: "h",
        keyId: "old",
      });
      const swap = (expected: number) =>
        rows.replaceCiphertext({
          scope: W,
          name: "n",
          expectedNonce: Uint8Array.of(expected),
          expectedCiphertext: Uint8Array.of(2),
          nonce: Uint8Array.of(9),
          ciphertext: Uint8Array.of(9),
          keyId: "new",
        });
      expect(yield* swap(7)).toBe(false);
      expect(yield* swap(1)).toBe(true);
      expect(yield* swap(1)).toBe(false);
      const row = Option.getOrThrow(yield* rows.get(W, "n"));
      expect([row.nonce, row.keyId, row.hint]).toEqual([Uint8Array.of(9), "new", "h"]);
    }).pipe(Effect.provide(Rows)),
  );

  it.effect("deleteIfAndPutReplacingActOnlyOnTheRowRead", () =>
    Effect.gen(function* () {
      const rows = yield* SecretRows;
      const row = (name: string, n: number) => ({
        scope: W,
        name,
        nonce: Uint8Array.of(n),
        ciphertext: Uint8Array.of(n),
        hint: `h${n}`,
        keyId: "k",
      });
      yield* rows.put(row("device", 1));
      // A delete of another nonce leaves the row; of its own, removes it, once.
      expect(yield* rows.deleteIf(W, "device", Uint8Array.of(2))).toBe(false);
      expect(Option.isSome(yield* rows.get(W, "device"))).toBe(true);
      expect(yield* rows.deleteIf(W, "device", Uint8Array.of(1))).toBe(true);
      expect(yield* rows.deleteIf(W, "device", Uint8Array.of(1))).toBe(false);
      // In place of a row since replaced, or gone: nothing written, nothing deleted.
      yield* rows.put(row("device", 3));
      expect(
        yield* rows.putReplacing(row("login", 5), {
          name: "device",
          expectedNonce: Uint8Array.of(1),
        }),
      ).toBe(false);
      expect(Option.isNone(yield* rows.get(W, "login"))).toBe(true);
      expect(Option.isSome(yield* rows.get(W, "device"))).toBe(true);
      // In place of the row read: the login written, over one there, and the device gone.
      yield* rows.put(row("login", 4));
      expect(
        yield* rows.putReplacing(row("login", 5), {
          name: "device",
          expectedNonce: Uint8Array.of(3),
        }),
      ).toBe(true);
      expect(Option.getOrThrow(yield* rows.get(W, "login")).hint).toBe("h5");
      expect(Option.isNone(yield* rows.get(W, "device"))).toBe(true);
      expect(
        yield* rows.putReplacing(row("login", 6), {
          name: "device",
          expectedNonce: Uint8Array.of(3),
        }),
      ).toBe(false);
      expect(Option.getOrThrow(yield* rows.get(W, "login")).hint).toBe("h5");
      // Another workspace's row of that name is not the one read.
      const other = Scope.installation(8);
      yield* rows.put({ ...row("device", 7), scope: other });
      expect(
        yield* rows.putReplacing(row("login", 8), {
          name: "device",
          expectedNonce: Uint8Array.of(7),
        }),
      ).toBe(false);
      expect(yield* rows.deleteIf(W, "device", Uint8Array.of(7))).toBe(false);
      expect(Option.isSome(yield* rows.get(other, "device"))).toBe(true);
    }).pipe(Effect.provide(Rows)),
  );

  it.effect("putIfAbsentWritesOnlyWhenNoRowIsThere", () =>
    Effect.gen(function* () {
      const rows = yield* SecretRows;
      const row = (n: number) => ({
        scope: Scope.instance,
        name: "github-app",
        nonce: Uint8Array.of(n),
        ciphertext: Uint8Array.of(n),
        hint: `h${n}`,
        keyId: "k",
      });
      expect(yield* rows.putIfAbsent(row(1))).toBe(true);
      expect(yield* rows.putIfAbsent(row(2))).toBe(false);
      const kept = Option.getOrThrow(yield* rows.get(Scope.instance, "github-app"));
      expect([kept.nonce, kept.hint]).toEqual([Uint8Array.of(1), "h1"]);
      // Once gone, it may be written again.
      yield* rows.delete(Scope.instance, "github-app");
      expect(yield* rows.putIfAbsent(row(3))).toBe(true);
      const big = { ...row(4), name: "big", ciphertext: new Uint8Array(MAX_VALUE_BYTES + 1) };
      expect((yield* Effect.flip(rows.putIfAbsent(big)))._tag).toBe("SecretRowsError");
    }).pipe(Effect.provide(Rows)),
  );

  it.effect("theVaultSetsAnAppOnceThroughIt", () =>
    Effect.gen(function* () {
      const vault = yield* Vault;
      expect(yield* vault.setIfAbsent(Scope.instance, "github-app", "one")).toBe(true);
      expect(yield* vault.setIfAbsent(Scope.instance, "github-app", "two")).toBe(false);
      expect(value(yield* vault.get(Scope.instance, "github-app"))).toBe("one");
    }).pipe(Effect.provide(vaultOn(KEY))),
  );

  it.effect("aScopeThatWouldNotReadBackIsRefusedOnWrite", () =>
    Effect.gen(function* () {
      const rows = yield* SecretRows;
      for (const id of [-1, 1.5, 2 ** 53]) {
        const put = rows.put({
          scope: Scope.installation(id),
          name: "n",
          nonce: Uint8Array.of(1),
          ciphertext: Uint8Array.of(2),
          hint: "h",
          keyId: "k",
        });
        expect((yield* Effect.flip(put))._tag).toBe("SecretRowsError");
      }
      expect(yield* exec("SELECT * FROM secrets")).toEqual([]);
    }).pipe(Effect.provide(Rows)),
  );

  it.effect("aSecretPastTheRowLimitIsRefused", () =>
    Effect.gen(function* () {
      const rows = yield* SecretRows;
      const put = rows.put({
        scope: W,
        name: "big",
        nonce: Uint8Array.of(1),
        ciphertext: new Uint8Array(MAX_VALUE_BYTES),
        hint: "h",
        keyId: "k",
      });
      expect((yield* Effect.flip(put))._tag).toBe("SecretRowsError");
    }).pipe(Effect.provide(Rows)),
  );
});

describe("Settings", () => {
  it.effect("eachKindRoundTripsAndDefaultsToNone", () =>
    Effect.gen(function* () {
      const s = yield* Settings;
      expect(yield* s.get(1, "build")).toEqual(Option.none());
      yield* s.set(1, "build", { enabled: true }, T0);
      expect(yield* s.get(1, "build")).toEqual(Option.some({ enabled: true }));
      expect(yield* s.get(1, "review")).toEqual(Option.none());
      expect(yield* s.get(2, "build")).toEqual(Option.none());
      yield* s.set(1, "build", { enabled: false }, T0 + 1);
      expect(yield* s.get(1, "build")).toEqual(Option.some({ enabled: false }));
    }).pipe(Effect.provide(Services)),
  );

  it.effect("reviewAndRepoDefaultsRoundTripAndTheReposInheritTheDefaults", () =>
    Effect.gen(function* () {
      const s = yield* Settings;
      const review = { ...ReviewSettings.DEFAULT_SETTINGS, enabled: false, depth: "deep" as const };
      yield* s.set(1, "review", review, T0);
      expect(yield* s.get(1, "review")).toEqual(Option.some(review));

      const instance: RepoConfig.RepoSettings = {
        label: RepoConfig.DEFAULT_LABEL,
        batch_size: 8,
        agent: {
          provider: "anthropic",
          model: "claude-opus-5-5",
          effort: "medium",
          overrides: RepoConfig.NO_MODEL_OVERRIDES,
        },
        verify: ["make"],
        fix_ci: RepoConfig.FIX_CI_DEFAULT,
        branches: ["release"],
        up_to_date_paths: [],
        review: ReviewSettings.NO_OVERRIDES,
      };
      // None saved: the instance's.
      expect(yield* s.inherited(1, instance)).toEqual(instance);
      const defaults = {
        ...RepoConfig.workspaceFromSettings(instance),
        label: "queue",
        batch_size: 2,
      };
      yield* s.set(1, "repo_defaults", defaults, T0);
      expect(yield* s.get(1, "repo_defaults")).toEqual(Option.some(defaults));
      // The workspace's over the instance's; a repo's own `verify` and `branches` stay.
      expect(yield* s.inherited(1, instance)).toEqual({
        ...instance,
        label: "queue",
        batch_size: 2,
      });
      expect(yield* s.inherited(2, instance)).toEqual(instance);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("settingsPastTheRowLimitAreRefused", () =>
    Effect.gen(function* () {
      const s = yield* Settings;
      const label = "x".repeat(MAX_VALUE_BYTES);
      const e = yield* Effect.flip(
        s.set(
          1,
          "repo_defaults",
          {
            label,
            batch_size: 1,
            agent: {
              provider: "anthropic",
              model: "m",
              effort: "medium",
              overrides: RepoConfig.NO_MODEL_OVERRIDES,
            },
            fix_ci: RepoConfig.FIX_CI_DEFAULT,
          },
          T0,
        ),
      );
      expect([e._tag, e.table]).toEqual(["StoreError", "workspace_settings"]);
    }).pipe(Effect.provide(Services)),
  );
});
