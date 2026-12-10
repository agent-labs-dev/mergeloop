// Vault service tests: every `#[sqlx::test]` from `crates/store/src/vault.rs` ported in camelCase,
// plus tests for `key_id`, legacy row upgrades, bounded `rotateSweep`, unopenable rows, best-effort
// read re-sealing, and Effect `Config` integration.
import { describe, expect, it, vi } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import {
  ANTHROPIC_API_KEY,
  CHATGPT_LOGIN,
  GITHUB_APP,
  makeInMemorySecretRows,
  parseMasterKeys,
  Scope,
  SECRET_KEY_ENV,
  SecretRowsError,
  seal,
  Vault,
} from "../src/index.ts";

const W = Scope.installation(7);
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const NEW = "HwECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const LOST = "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=";

const vaultWith = (keys: string, rows = makeInMemorySecretRows()) => ({
  rows,
  layer: Vault.layerFromKeys(Redacted.make(keys)).pipe(Layer.provide(rows.layer)),
});

const unwrapOption = (opt: Option.Option<Redacted.Redacted<string>>): string | undefined =>
  Option.isSome(opt) ? Redacted.value(opt.value) : undefined;

describe("Vault (ported from crates/store/src/vault.rs)", () => {
  it.effect("aSealedValueOpensOnlyUnderItsName", () =>
    Effect.gen(function* () {
      const vault = yield* Vault;
      const sealed = yield* vault.seal("session/a", "ghu_token");
      expect(new TextDecoder().decode(sealed.ciphertext)).not.toContain("ghu_");
      expect(Redacted.value(yield* vault.open("session/a", sealed))).toBe("ghu_token");
      const wrong = yield* Effect.exit(vault.open("session/b", sealed));
      expect(Exit.isFailure(wrong)).toBe(true);
    }).pipe(Effect.provide(vaultWith(KEY).layer)),
  );

  it.effect("roundTripAndHint", () =>
    Effect.gen(function* () {
      const { rows, layer } = vaultWith(KEY);
      yield* Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.set(W, ANTHROPIC_API_KEY, "sk-ant-secret-wxyz");
        expect(unwrapOption(yield* vault.get(W, ANTHROPIC_API_KEY))).toBe("sk-ant-secret-wxyz");

        const st = yield* vault.status(W, ANTHROPIC_API_KEY);
        expect(Option.isSome(st)).toBe(true);
        if (Option.isSome(st)) {
          expect(st.value.hint).toBe("wxyz");
        }

        const raw = rows.inspect(W, ANTHROPIC_API_KEY);
        expect(raw).toBeDefined();
        expect(new TextDecoder().decode(raw?.ciphertext)).not.toContain("sk-ant");
        expect(raw?.keyId).toBe(vault.currentKeyId);

        yield* vault.delete(W, ANTHROPIC_API_KEY);
        expect(Option.isNone(yield* vault.get(W, ANTHROPIC_API_KEY))).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("wrongKeyFailsLoudly", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows();
      yield* Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.set(W, "x", "v");
      }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

      const err = yield* Effect.flip(
        Effect.gen(function* () {
          const other = yield* Vault;
          return yield* other.get(W, "x");
        }).pipe(Effect.provide(vaultWith(NEW, rows).layer)),
      );
      expect(err._tag).toBe("VaultDecryptError");
      expect(err.message).toBe("cannot decrypt x: was MERGELOOP_SECRET_KEY changed?");
    }),
  );

  it.effect("rotateMovesEverySecretToTheNewKey", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows();

      // Seed two secrets under the old key.
      const before = yield* Effect.gen(function* () {
        const old = yield* Vault;
        yield* old.set(W, ANTHROPIC_API_KEY, "sk-ant-wxyz");
        yield* old.set(Scope.instance, GITHUB_APP, "{}");
        return Option.getOrThrow(yield* old.status(W, ANTHROPIC_API_KEY));
      }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

      // While both keys are configured, reading lazily re-seals the read row under NEW,
      // and rotateSweep re-seals the remaining row without touching hint or updatedAt.
      yield* Effect.gen(function* () {
        const both = yield* Vault;
        expect(unwrapOption(yield* both.get(W, ANTHROPIC_API_KEY))).toBe("sk-ant-wxyz");
        // Lazy re-seal on read already migrated ANTHROPIC_API_KEY to NEW.
        expect(rows.inspect(W, ANTHROPIC_API_KEY)?.keyId).toBe(both.currentKeyId);

        const sweep1 = yield* both.rotateSweep(10);
        expect(sweep1.rotated).toBe(1);
        expect(sweep1.remaining).toBe(0);
        expect(sweep1.unopenable).toEqual([]);

        const sweep2 = yield* both.rotateSweep(10);
        expect(sweep2.rotated).toBe(0);
        expect(sweep2.remaining).toBe(0);
      }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));

      // Now NEW alone decrypts both secrets; OLD alone fails; hint and updatedAt are unchanged.
      yield* Effect.gen(function* () {
        const next = yield* Vault;
        expect(unwrapOption(yield* next.get(W, ANTHROPIC_API_KEY))).toBe("sk-ant-wxyz");
        expect(unwrapOption(yield* next.get(Scope.instance, GITHUB_APP))).toBe("{}");
        const after = Option.getOrThrow(yield* next.status(W, ANTHROPIC_API_KEY));
        expect([after.hint, after.updatedAt]).toEqual([before.hint, before.updatedAt]);
      }).pipe(Effect.provide(vaultWith(NEW, rows).layer));

      const oldFail = yield* Effect.exit(
        Effect.gen(function* () {
          const old = yield* Vault;
          return yield* old.get(W, ANTHROPIC_API_KEY);
        }).pipe(Effect.provide(vaultWith(KEY, rows).layer)),
      );
      expect(Exit.isFailure(oldFail)).toBe(true);
    }),
  );

  it.effect("aSecretCannotMoveToAnotherWorkspace", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows();
      yield* Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.set(W, ANTHROPIC_API_KEY, "sk-ant-mine");
        expect(Option.isNone(yield* vault.get(Scope.installation(8), ANTHROPIC_API_KEY))).toBe(
          true,
        );

        // Copy the row to another workspace: it must not decrypt there.
        const copied = rows.inspect(W, ANTHROPIC_API_KEY);
        expect(copied).toBeDefined();
        if (copied !== undefined) {
          rows.seed({ ...copied, scope: Scope.installation(8) });
        }
        const err = yield* Effect.flip(vault.get(Scope.installation(8), ANTHROPIC_API_KEY));
        expect(err._tag).toBe("VaultDecryptError");
      }).pipe(Effect.provide(vaultWith(KEY, rows).layer));
    }),
  );
});

describe("Vault key_id, legacy rows, rotation sweep, and Worker behavior", () => {
  it.effect("records key_id on write and uses it on read without trial decryption", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows();
      const [keyOld] = yield* parseMasterKeys(Redacted.make(KEY));

      // Write with KEY; verify key_id is recorded.
      yield* Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.set(W, ANTHROPIC_API_KEY, "sk-ant-indexed");
      }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

      const stored = rows.inspect(W, ANTHROPIC_API_KEY);
      expect(stored?.keyId).toBe(keyOld.id);

      // Read with [NEW, KEY] while spying on `crypto.subtle.decrypt`:
      // because `keyId` matches `KEY`, decrypt must try `KEY` first (1 call, not 2).
      const decryptSpy = vi.spyOn(globalThis.crypto.subtle, "decrypt");
      try {
        yield* Effect.gen(function* () {
          const both = yield* Vault;
          expect(unwrapOption(yield* both.get(W, ANTHROPIC_API_KEY))).toBe("sk-ant-indexed");
        }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));
        expect(decryptSpy).toHaveBeenCalledTimes(1);
      } finally {
        decryptSpy.mockRestore();
      }
    }),
  );

  it.effect("opens a legacy row with null key_id by trial and re-seals it with key_id", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows();
      const [keyOld] = yield* parseMasterKeys(Redacted.make(KEY));
      const [keyNew] = yield* parseMasterKeys(Redacted.make(NEW));

      // Seed two legacy production rows (no key_id): one under OLD, one under NEW.
      const legacyOld = yield* seal(keyOld, W, "legacy-old", "old-secret-1234");
      rows.seed({
        scope: W,
        name: "legacy-old",
        nonce: legacyOld.nonce,
        ciphertext: legacyOld.ciphertext,
        hint: "1234",
        updatedAt: "2025-01-01T00:00:00.000Z",
        keyId: null,
      });
      const legacyNew = yield* seal(keyNew, W, "legacy-new", "new-secret-5678");
      rows.seed({
        scope: W,
        name: "legacy-new",
        nonce: legacyNew.nonce,
        ciphertext: legacyNew.ciphertext,
        hint: "5678",
        updatedAt: "2025-01-02T00:00:00.000Z",
        keyId: null,
      });

      const decryptSpy = vi.spyOn(globalThis.crypto.subtle, "decrypt");
      try {
        yield* Effect.gen(function* () {
          const both = yield* Vault;
          // Trial decryption: NEW fails, then OLD succeeds -> 2 decrypt calls.
          expect(unwrapOption(yield* both.get(W, "legacy-old"))).toBe("old-secret-1234");
          expect(decryptSpy).toHaveBeenCalledTimes(2);

          // Row is now re-sealed under NEW with key_id set, keeping hint & updatedAt.
          const afterOld = rows.inspect(W, "legacy-old");
          expect(afterOld?.keyId).toBe(keyNew.id);
          expect(afterOld?.hint).toBe("1234");
          expect(afterOld?.updatedAt).toBe("2025-01-01T00:00:00.000Z");

          // Legacy row already encrypted by NEW is also labelled with key_id on read.
          expect(unwrapOption(yield* both.get(W, "legacy-new"))).toBe("new-secret-5678");
          const afterNew = rows.inspect(W, "legacy-new");
          expect(afterNew?.keyId).toBe(keyNew.id);
          expect(afterNew?.updatedAt).toBe("2025-01-02T00:00:00.000Z");
        }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));
      } finally {
        decryptSpy.mockRestore();
      }
    }),
  );

  it.effect("best-effort re-seal on read never fails the read when write fails", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows({
        onReplaceCiphertext: () => Effect.fail(new SecretRowsError({ message: "db read-only" })),
      });
      const [keyOld] = yield* parseMasterKeys(Redacted.make(KEY));
      const sealed = yield* seal(keyOld, W, "ro-secret", "still-readable");
      rows.seed({
        scope: W,
        name: "ro-secret",
        nonce: sealed.nonce,
        ciphertext: sealed.ciphertext,
        hint: "able",
        updatedAt: "2025-01-01T00:00:00.000Z",
        keyId: keyOld.id,
      });

      yield* Effect.gen(function* () {
        const both = yield* Vault;
        expect(unwrapOption(yield* both.get(W, "ro-secret"))).toBe("still-readable");
        // Original row remains untouched because the write failed.
        expect(rows.inspect(W, "ro-secret")?.keyId).toBe(keyOld.id);
      }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));
    }),
  );

  it.effect("rotateSweep moves rows in bounded batches and reports the remainder", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows();
      yield* Effect.gen(function* () {
        const old = yield* Vault;
        for (let i = 1; i <= 5; i++) {
          yield* old.set(Scope.installation(i), ANTHROPIC_API_KEY, `sk-secret-${i}`);
        }
      }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

      const beforeTimestamps = new Map(
        rows.all().map((r) => [`${Scope.key(r.scope)}/${r.name}`, r.updatedAt]),
      );

      yield* Effect.gen(function* () {
        const both = yield* Vault;

        const peek = yield* both.rotateSweep(0);
        expect(peek.rotated).toBe(0);
        expect(peek.remaining).toBe(5);

        const b1 = yield* both.rotateSweep(2);
        expect(b1.rotated).toBe(2);
        expect(b1.remaining).toBe(3);
        expect(b1.unopenable).toEqual([]);

        const b2 = yield* both.rotateSweep(2);
        expect(b2.rotated).toBe(2);
        expect(b2.remaining).toBe(1);
        expect(b2.unopenable).toEqual([]);

        const b3 = yield* both.rotateSweep(2);
        expect(b3.rotated).toBe(1);
        expect(b3.remaining).toBe(0);
        expect(b3.unopenable).toEqual([]);

        const b4 = yield* both.rotateSweep(2);
        expect(b4.rotated).toBe(0);
        expect(b4.remaining).toBe(0);
        expect(b4.unopenable).toEqual([]);

        // Negative or non-integer limit fails cleanly.
        const badLimit = yield* Effect.flip(both.rotateSweep(-1));
        expect(badLimit._tag).toBe("VaultConfigError");
      }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));

      // All 5 rows now open under NEW alone and preserved updatedAt.
      yield* Effect.gen(function* () {
        const next = yield* Vault;
        for (let i = 1; i <= 5; i++) {
          const scope = Scope.installation(i);
          expect(unwrapOption(yield* next.get(scope, ANTHROPIC_API_KEY))).toBe(`sk-secret-${i}`);
          const st = Option.getOrThrow(yield* next.status(scope, ANTHROPIC_API_KEY));
          expect(st.updatedAt).toBe(
            beforeTimestamps.get(`${Scope.key(scope)}/${ANTHROPIC_API_KEY}`),
          );
        }
      }).pipe(Effect.provide(vaultWith(NEW, rows).layer));
    }),
  );

  it.effect(
    "rotateSweep reports unopenable rows, keeps them intact, and advances with cursor",
    () =>
      Effect.gen(function* () {
        const rows = makeInMemorySecretRows();
        const [keyLost] = yield* parseMasterKeys(Redacted.make(LOST));

        // Seed one unopenable row (sealed with LOST) and two rotatable rows (sealed with KEY).
        const lostSealed = yield* seal(keyLost, Scope.instance, "a-lost", "lost-secret-value");
        rows.seed({
          scope: Scope.instance,
          name: "a-lost",
          nonce: lostSealed.nonce,
          ciphertext: lostSealed.ciphertext,
          hint: "alue",
          updatedAt: "2025-01-01T00:00:00.000Z",
          keyId: keyLost.id,
        });

        yield* Effect.gen(function* () {
          const old = yield* Vault;
          yield* old.set(Scope.instance, "b-ok", "ok-1");
          yield* old.set(Scope.instance, "c-ok", "ok-2");
        }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

        yield* Effect.gen(function* () {
          const both = yield* Vault;

          // With limit = 1, first batch hits `a-lost` (unopenable); passing cursor advances to `b-ok`.
          const s1 = yield* both.rotateSweep(1);
          expect(s1.rotated).toBe(0);
          expect(s1.remaining).toBe(3);
          expect(s1.unopenable).toHaveLength(1);
          expect(s1.unopenable[0]?.name).toBe("a-lost");
          expect(s1.unopenable[0]?.reason).not.toContain("lost-secret-value");
          expect(Option.isSome(s1.cursor)).toBe(true);

          const s2 = yield* both.rotateSweep(1, Option.getOrUndefined(s1.cursor));
          expect(s2.rotated).toBe(1);
          expect(s2.remaining).toBe(2);
          expect(s2.unopenable).toEqual([]);

          const s3 = yield* both.rotateSweep(1, Option.getOrUndefined(s2.cursor));
          expect(s3.rotated).toBe(1);
          expect(s3.remaining).toBe(1);
          expect(s3.unopenable).toEqual([]);

          // Unopenable row is still present and unmodified in storage (never deleted).
          const kept = rows.inspect(Scope.instance, "a-lost");
          expect(kept).toBeDefined();
          expect(kept?.ciphertext).toEqual(lostSealed.ciphertext);
          expect(kept?.keyId).toBe(keyLost.id);
        }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));

        // Confirm LOST can still open the untouched unopenable row.
        yield* Effect.gen(function* () {
          const recovery = yield* Vault;
          expect(unwrapOption(yield* recovery.get(Scope.instance, "a-lost"))).toBe(
            "lost-secret-value",
          );
        }).pipe(Effect.provide(vaultWith(LOST, rows).layer));
      }),
  );

  it.effect("hasModelKey checks provider keys and OpenAI ChatGPT login", () =>
    Effect.gen(function* () {
      const vault = yield* Vault;
      expect(yield* vault.hasModelKey(W, "anthropic")).toBe(false);
      expect(yield* vault.hasModelKey(W, "openai")).toBe(false);
      expect(yield* vault.hasModelKey(W, "openrouter")).toBe(false);

      yield* vault.set(W, ANTHROPIC_API_KEY, "sk-ant-1");
      expect(yield* vault.hasModelKey(W, "anthropic")).toBe(true);
      expect(yield* vault.hasModelKey(W, "openai")).toBe(false);

      // ChatGPT login satisfies OpenAI even without openai-api-key.
      yield* vault.setWithHint(W, CHATGPT_LOGIN, '{"access_token":"t"}', "acct_1");
      expect(yield* vault.hasModelKey(W, "openai")).toBe(true);
      const st = Option.getOrThrow(yield* vault.status(W, CHATGPT_LOGIN));
      expect(st.hint).toBe("acct_1");
    }).pipe(Effect.provide(vaultWith(KEY).layer)),
  );

  it.effect("Vault.layer loads MERGELOOP_SECRET_KEY from Effect Config", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows();
      const layer = Vault.layer.pipe(
        Layer.provide(rows.layer),
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { [SECRET_KEY_ENV]: KEY } })),
        ),
      );
      yield* Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.set(Scope.instance, GITHUB_APP, '{"app_id":1}');
        expect(unwrapOption(yield* vault.get(Scope.instance, GITHUB_APP))).toBe('{"app_id":1}');
      }).pipe(Effect.provide(layer));
    }),
  );
});
