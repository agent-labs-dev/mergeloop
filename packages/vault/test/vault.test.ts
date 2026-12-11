// Vault service tests: every `#[sqlx::test]` from `crates/store/src/vault.rs` ported in camelCase,
// plus tests for non-rewriting reads, deferred reseal, terminating `rotateSweep`, `Vault.open`
// key metadata, CAS lost-update prevention, invalid/out-of-range scope rows, and Effect `Config`.
import { describe, expect, it, vi } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { keyedDigest, parseMasterKeys, seal } from "../src/crypto.ts";
import {
  ANTHROPIC_API_KEY,
  CHATGPT_LOGIN,
  GITHUB_APP,
  makeInMemorySecretRows,
  Scope,
  SECRET_KEY_ENV,
  type SecretCursor,
  type SecretRead,
  SecretRowsError,
  type UnopenableSecret,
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

const readValue = (opt: Option.Option<SecretRead>): string | undefined =>
  Option.isSome(opt) ? Redacted.value(opt.value.value) : undefined;

/** Runs a full `rotateSweep` pass with `limit`, asserting termination within `maxSteps`. */
const runFullSweep = (limit: number, maxSteps = 50) =>
  Effect.gen(function* () {
    const vault = yield* Vault;
    let steps = 0;
    let totalRotated = 0;
    let totalUnopenable = 0;
    const allUnopenable: Array<UnopenableSecret> = [];
    let cursor: SecretCursor | undefined;

    for (;;) {
      steps += 1;
      expect(steps).toBeLessThanOrEqual(maxSteps);
      const res = yield* vault.rotateSweep(limit, cursor);
      totalRotated += res.rotated;
      totalUnopenable += res.unopenableCount;
      expect(res.unopenableCount).toBe(res.unopenable.length);
      allUnopenable.push(...res.unopenable);
      expect(res.done).toBe(res.remaining === 0);
      if (res.done) {
        return { steps, totalRotated, totalUnopenable, allUnopenable };
      }
      expect(Option.isSome(res.cursor)).toBe(true);
      cursor = Option.getOrUndefined(res.cursor);
    }
  });

describe("Vault (ported from crates/store/src/vault.rs)", () => {
  it.effect("aSealedValueOpensOnlyUnderItsName", () =>
    Effect.gen(function* () {
      const vault = yield* Vault;
      const sealed = yield* vault.seal("session/a", "ghu_token");
      expect(new TextDecoder().decode(sealed.ciphertext)).not.toContain("ghu_");
      const opened = yield* vault.open("session/a", sealed);
      expect(Redacted.value(opened.value)).toBe("ghu_token");
      expect(opened.keyId).toBe(vault.currentKeyId);
      expect(opened.isCurrent).toBe(true);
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
        const got = yield* vault.get(W, ANTHROPIC_API_KEY);
        expect(readValue(got)).toBe("sk-ant-secret-wxyz");
        expect(Option.isSome(got) && Option.isNone(got.value.reseal)).toBe(true);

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

      const before = yield* Effect.gen(function* () {
        const old = yield* Vault;
        yield* old.set(W, ANTHROPIC_API_KEY, "sk-ant-wxyz");
        yield* old.set(Scope.instance, GITHUB_APP, "{}");
        return Option.getOrThrow(yield* old.status(W, ANTHROPIC_API_KEY));
      }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

      // While both keys are configured, reading still decrypts without rewriting the row
      // (rotation between configured keys is `rotateSweep`'s job alone).
      yield* Effect.gen(function* () {
        const both = yield* Vault;
        const read = Option.getOrThrow(yield* both.get(W, ANTHROPIC_API_KEY));
        expect(Redacted.value(read.value)).toBe("sk-ant-wxyz");
        expect(read.isCurrent).toBe(false);
        expect(Option.isNone(read.reseal)).toBe(true);

        const sweep1 = yield* both.rotateSweep(10);
        expect(sweep1.rotated).toBe(2);
        expect(sweep1.remaining).toBe(0);
        expect(sweep1.done).toBe(true);
        expect(sweep1.unopenableCount).toBe(0);
        expect(sweep1.unopenable).toEqual([]);

        const sweep2 = yield* both.rotateSweep(10);
        expect(sweep2.rotated).toBe(0);
        expect(sweep2.remaining).toBe(0);
        expect(sweep2.done).toBe(true);
      }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));

      // Now NEW alone decrypts both secrets; OLD alone fails; hint and updatedAt are unchanged.
      yield* Effect.gen(function* () {
        const next = yield* Vault;
        expect(readValue(yield* next.get(W, ANTHROPIC_API_KEY))).toBe("sk-ant-wxyz");
        expect(readValue(yield* next.get(Scope.instance, GITHUB_APP))).toBe("{}");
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

describe("Writes of what was read", () => {
  it.effect("deleteIf and setWithHintReplacing act only on the secret as read", () =>
    Effect.gen(function* () {
      const vault = yield* Vault;
      const version = (name: string) =>
        Effect.map(vault.get(W, name), (r) => Option.getOrThrow(r).version);
      yield* vault.setWithHint(W, "device", "d1", "c1");
      const first = yield* version("device");
      yield* vault.setWithHint(W, "device", "d2", "c2");
      // Written again since: the read is stale, for a delete and for a write in its place.
      expect(yield* vault.deleteIf(W, "device", first)).toBe(false);
      expect(
        yield* vault.setWithHintReplacing(W, "login", "l1", "h1", {
          name: "device",
          version: first,
        }),
      ).toBe(false);
      expect(Option.isNone(yield* vault.status(W, "login"))).toBe(true);
      const second = yield* version("device");
      expect(
        yield* vault.setWithHintReplacing(W, "login", "l2", "h2", {
          name: "device",
          version: second,
        }),
      ).toBe(true);
      expect(readValue(yield* vault.get(W, "login"))).toBe("l2");
      expect(Option.isNone(yield* vault.status(W, "device"))).toBe(true);
      yield* vault.setWithHint(W, "device", "d3", "c3");
      expect(yield* vault.deleteIf(W, "device", yield* version("device"))).toBe(true);
      expect(Option.isNone(yield* vault.status(W, "device"))).toBe(true);
    }).pipe(Effect.provide(vaultWith(KEY).layer)),
  );

  it.effect(
    "a read's version is its own: a caller changing it changes neither the row nor its re-seal",
    () =>
      Effect.gen(function* () {
        const rows = makeInMemorySecretRows();
        const [key] = yield* parseMasterKeys(Redacted.make(KEY));
        const legacy = yield* seal(key, W, "legacy", "secret-1234");
        rows.seed({
          scope: W,
          name: "legacy",
          nonce: legacy.nonce,
          ciphertext: legacy.ciphertext,
          hint: "1234",
          updatedAt: "2025-01-01T00:00:00.000Z",
          keyId: null,
        });
        yield* Effect.gen(function* () {
          const vault = yield* Vault;
          const read = Option.getOrThrow(yield* vault.get(W, "legacy"));
          read.version[0] = (read.version[0] ?? 0) ^ 1;
          expect(rows.inspect(W, "legacy")?.nonce).toEqual(legacy.nonce);
          expect((yield* Option.getOrThrow(read.reseal))._tag).toBe("Resealed");
        }).pipe(
          Effect.provide(Vault.layerFromKeys(Redacted.make(KEY)).pipe(Layer.provide(rows.layer))),
        );
      }),
  );
});

describe("Read path: no ping-pong rewrites, deferred reseal, and key_id fallback", () => {
  it.effect("alternating reads between [NEW,KEY] and [KEY,NEW] perform zero rewrites", () =>
    Effect.gen(function* () {
      let replaceCalls = 0;
      const rows = makeInMemorySecretRows({
        onReplaceCiphertext: (_params, defaultImpl) => {
          replaceCalls += 1;
          return defaultImpl();
        },
      });

      yield* Effect.gen(function* () {
        const v = yield* Vault;
        yield* v.set(W, ANTHROPIC_API_KEY, "sk-ant-no-pingpong");
      }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

      for (let i = 0; i < 20; i++) {
        const order = i % 2 === 0 ? `${NEW}, ${KEY}` : `${KEY}, ${NEW}`;
        yield* Effect.gen(function* () {
          const v = yield* Vault;
          const got = Option.getOrThrow(yield* v.get(W, ANTHROPIC_API_KEY));
          expect(Redacted.value(got.value)).toBe("sk-ant-no-pingpong");
          expect(Option.isNone(got.reseal)).toBe(true);
        }).pipe(Effect.provide(vaultWith(order, rows).layer));
      }
      expect(replaceCalls).toBe(0);
    }),
  );

  it.effect("50 concurrent reads of a row sealed by a configured old key perform zero writes", () =>
    Effect.gen(function* () {
      let replaceCalls = 0;
      const rows = makeInMemorySecretRows({
        onReplaceCiphertext: (_params, defaultImpl) => {
          replaceCalls += 1;
          return defaultImpl();
        },
      });

      yield* Effect.gen(function* () {
        const v = yield* Vault;
        yield* v.set(W, ANTHROPIC_API_KEY, "sk-ant-concurrent");
      }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

      yield* Effect.gen(function* () {
        const both = yield* Vault;
        const reads = yield* Effect.forEach(
          Array.from({ length: 50 }, (_, i) => i),
          () => both.get(W, ANTHROPIC_API_KEY),
          { concurrency: "unbounded" },
        );
        for (const r of reads) {
          const got = Option.getOrThrow(r);
          expect(Redacted.value(got.value)).toBe("sk-ant-concurrent");
          expect(got.isCurrent).toBe(false);
          expect(Option.isNone(got.reseal)).toBe(true);
        }
      }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));

      expect(replaceCalls).toBe(0);
    }),
  );

  it.effect("records key_id on write and uses it on read without trial decryption", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows();
      const [keyOld] = yield* parseMasterKeys(Redacted.make(KEY));

      yield* Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.set(W, ANTHROPIC_API_KEY, "sk-ant-indexed");
      }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

      expect(rows.inspect(W, ANTHROPIC_API_KEY)?.keyId).toBe(keyOld.id);

      const decryptSpy = vi.spyOn(globalThis.crypto.subtle, "decrypt");
      yield* Effect.gen(function* () {
        const both = yield* Vault;
        const got = Option.getOrThrow(yield* both.get(W, ANTHROPIC_API_KEY));
        expect(Redacted.value(got.value)).toBe("sk-ant-indexed");
        expect(got.keyId).toBe(keyOld.id);
        expect(got.isCurrent).toBe(false);
        expect(Option.isNone(got.reseal)).toBe(true);
        expect(decryptSpy).toHaveBeenCalledTimes(1);
      }).pipe(
        Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer),
        Effect.ensuring(
          Effect.sync(() => {
            decryptSpy.mockRestore();
          }),
        ),
      );
    }),
  );

  it.effect(
    "opens a legacy row (null key_id) without inline write and exposes deferred reseal",
    () =>
      Effect.gen(function* () {
        let replaceCalls = 0;
        const rows = makeInMemorySecretRows({
          onReplaceCiphertext: (_params, defaultImpl) => {
            replaceCalls += 1;
            return defaultImpl();
          },
        });
        const [keyOld] = yield* parseMasterKeys(Redacted.make(KEY));
        const [keyNew] = yield* parseMasterKeys(Redacted.make(NEW));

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

        const decryptSpy = vi.spyOn(globalThis.crypto.subtle, "decrypt");
        yield* Effect.gen(function* () {
          const both = yield* Vault;
          const got = Option.getOrThrow(yield* both.get(W, "legacy-old"));
          expect(Redacted.value(got.value)).toBe("old-secret-1234");
          expect(got.keyId).toBe(keyOld.id);
          expect(got.isCurrent).toBe(false);
          // Trial decryption: NEW fails, then OLD succeeds -> 2 decrypt calls.
          expect(decryptSpy).toHaveBeenCalledTimes(2);
          // Read itself performed ZERO inline writes.
          expect(replaceCalls).toBe(0);
          expect(rows.inspect(W, "legacy-old")?.keyId).toBeNull();
          expect(Option.isSome(got.reseal)).toBe(true);

          // Caller runs the deferred reseal effect after responding.
          const outcome = yield* Option.getOrThrow(got.reseal);
          expect(outcome).toEqual({ _tag: "Resealed", keyId: keyNew.id });
          expect(replaceCalls).toBe(1);

          const after = rows.inspect(W, "legacy-old");
          expect(after?.keyId).toBe(keyNew.id);
          expect(after?.hint).toBe("1234");
          expect(after?.updatedAt).toBe("2025-01-01T00:00:00.000Z");

          // Subsequent read has no reseal effect.
          const nextRead = Option.getOrThrow(yield* both.get(W, "legacy-old"));
          expect(Option.isNone(nextRead.reseal)).toBe(true);
        }).pipe(
          Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer),
          Effect.ensuring(
            Effect.sync(() => {
              decryptSpy.mockRestore();
            }),
          ),
        );
      }),
  );

  it.effect("falls back to other configured keys when stored key_id is wrong or unconfigured", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows();
      const [keyOld] = yield* parseMasterKeys(Redacted.make(KEY));
      const [keyNew] = yield* parseMasterKeys(Redacted.make(NEW));

      // Case 1: unconfigured key_id.
      const s1 = yield* seal(keyOld, W, "unconfigured-id", "val-1");
      rows.seed({
        scope: W,
        name: "unconfigured-id",
        nonce: s1.nonce,
        ciphertext: s1.ciphertext,
        hint: "al-1",
        updatedAt: "2025-01-01T00:00:00.000Z",
        keyId: "0000000000000000",
      });

      // Case 2: configured key_id that points to the WRONG key (NEW instead of KEY).
      const s2 = yield* seal(keyOld, W, "wrong-configured-id", "val-2");
      rows.seed({
        scope: W,
        name: "wrong-configured-id",
        nonce: s2.nonce,
        ciphertext: s2.ciphertext,
        hint: "al-2",
        updatedAt: "2025-01-01T00:00:00.000Z",
        keyId: keyNew.id,
      });

      yield* Effect.gen(function* () {
        const both = yield* Vault;
        const r1 = Option.getOrThrow(yield* both.get(W, "unconfigured-id"));
        expect(Redacted.value(r1.value)).toBe("val-1");
        expect(r1.keyId).toBe(keyOld.id);
        expect(r1.isCurrent).toBe(false);
        expect(yield* Option.getOrThrow(r1.reseal)).toEqual({ _tag: "Resealed", keyId: keyNew.id });

        const r2 = Option.getOrThrow(yield* both.get(W, "wrong-configured-id"));
        expect(Redacted.value(r2.value)).toBe("val-2");
        expect(r2.keyId).toBe(keyOld.id);
        expect(r2.isCurrent).toBe(false);
        expect(yield* Option.getOrThrow(r2.reseal)).toEqual({ _tag: "Resealed", keyId: keyNew.id });
      }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));
    }),
  );

  it.effect("deferred reseal reports typed failure without failing the read", () =>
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
        keyId: null,
      });

      yield* Effect.gen(function* () {
        const both = yield* Vault;
        const got = Option.getOrThrow(yield* both.get(W, "ro-secret"));
        expect(Redacted.value(got.value)).toBe("still-readable");
        const outcome = yield* Option.getOrThrow(got.reseal);
        expect(outcome._tag).toBe("Failed");
        if (outcome._tag === "Failed") {
          expect(outcome.error._tag).toBe("SecretRowsError");
          expect(outcome.error.message).toBe("db read-only");
        }
        expect(rows.inspect(W, "ro-secret")?.keyId).toBeNull();
      }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));
    }),
  );

  it.effect(
    "compare-and-swap prevents lost updates in InMemorySecretRows, reseal, and rotateSweep",
    () =>
      Effect.gen(function* () {
        // 1. Direct CAS check on InMemorySecretRows (kills removing CAS from in-memory rows).
        const directRows = makeInMemorySecretRows();
        const [keyOld, keyNew] = yield* parseMasterKeys(Redacted.make(`${KEY}, ${NEW}`));
        const sOld = yield* seal(keyOld, W, "cas-direct", "v1");
        const sNew = yield* seal(keyNew as typeof keyOld, W, "cas-direct", "v1");
        directRows.seed({
          scope: W,
          name: "cas-direct",
          nonce: sOld.nonce,
          ciphertext: sOld.ciphertext,
          hint: "v1",
          updatedAt: "2025-01-01T00:00:00.000Z",
          keyId: keyOld.id,
        });

        const wrongCt = yield* directRows.service.replaceCiphertext({
          scope: W,
          name: "cas-direct",
          expectedNonce: sOld.nonce,
          expectedCiphertext: new Uint8Array(sOld.ciphertext.length), // wrong ciphertext
          nonce: sNew.nonce,
          ciphertext: sNew.ciphertext,
          keyId: (keyNew as typeof keyOld).id,
        });
        expect(wrongCt).toBe(false);
        expect(directRows.inspect(W, "cas-direct")?.keyId).toBe(keyOld.id);

        const wrongNonce = yield* directRows.service.replaceCiphertext({
          scope: W,
          name: "cas-direct",
          expectedNonce: new Uint8Array(12), // wrong nonce
          expectedCiphertext: sOld.ciphertext,
          nonce: sNew.nonce,
          ciphertext: sNew.ciphertext,
          keyId: (keyNew as typeof keyOld).id,
        });
        expect(wrongNonce).toBe(false);
        expect(directRows.inspect(W, "cas-direct")?.keyId).toBe(keyOld.id);

        // 2. Deferred reseal after concurrent `set` must return Skipped (no lost update).
        const rows = makeInMemorySecretRows();
        const legacy = yield* seal(keyOld, W, "raced", "old-val");
        rows.seed({
          scope: W,
          name: "raced",
          nonce: legacy.nonce,
          ciphertext: legacy.ciphertext,
          hint: "-val",
          updatedAt: "2025-01-01T00:00:00.000Z",
          keyId: null,
        });

        yield* Effect.gen(function* () {
          const both = yield* Vault;
          const read = Option.getOrThrow(yield* both.get(W, "raced"));
          expect(Redacted.value(read.value)).toBe("old-val");

          // Another writer updates the secret before deferred reseal runs.
          yield* both.set(W, "raced", "newer-val");

          const outcome = yield* Option.getOrThrow(read.reseal);
          expect(outcome).toEqual({ _tag: "Skipped" });
          expect(readValue(yield* both.get(W, "raced"))).toBe("newer-val");
        }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));

        // 3. Concurrent `set` during `rotateSweep` must not be overwritten.
        const newer = yield* seal(keyNew as typeof keyOld, W, "sweep-raced", "fresh-value");
        let racedOnce = false;
        const sweepRows = makeInMemorySecretRows({
          onReplaceCiphertext: (_params, defaultImpl) => {
            if (!racedOnce) {
              racedOnce = true;
              return Effect.gen(function* () {
                // Simulate a concurrent writer updating the row right before CAS runs.
                yield* sweepRows.service.put({
                  scope: W,
                  name: "sweep-raced",
                  nonce: newer.nonce,
                  ciphertext: newer.ciphertext,
                  hint: "alue",
                  keyId: (keyNew as typeof keyOld).id,
                });
                return yield* defaultImpl();
              });
            }
            return defaultImpl();
          },
        });
        const preSweep = yield* seal(keyOld, W, "sweep-raced", "stale-value");
        sweepRows.seed({
          scope: W,
          name: "sweep-raced",
          nonce: preSweep.nonce,
          ciphertext: preSweep.ciphertext,
          hint: "alue",
          updatedAt: "2025-01-01T00:00:00.000Z",
          keyId: keyOld.id,
        });

        yield* Effect.gen(function* () {
          const both = yield* Vault;
          const res = yield* both.rotateSweep(10);
          expect(res.rotated).toBe(0);
          expect(res.done).toBe(true);
          expect(readValue(yield* both.get(W, "sweep-raced"))).toBe("fresh-value");
        }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, sweepRows).layer));
      }),
  );
});

describe("Vault.open multi-key metadata and rotateSweep termination", () => {
  it.effect("Vault.open decrypts with a non-current key and reports keyId and isCurrent", () =>
    Effect.gen(function* () {
      const [keyOld] = yield* parseMasterKeys(Redacted.make(KEY));
      const [keyNew] = yield* parseMasterKeys(Redacted.make(NEW));

      const sealedWithOld = yield* Effect.gen(function* () {
        const old = yield* Vault;
        return yield* old.seal("session/tok1", "ghu_old_token");
      }).pipe(Effect.provide(vaultWith(KEY).layer));

      const sealedWithNew = yield* Effect.gen(function* () {
        const next = yield* Vault;
        return yield* next.seal("session/tok2", "ghu_new_token");
      }).pipe(Effect.provide(vaultWith(NEW).layer));

      yield* Effect.gen(function* () {
        const both = yield* Vault;
        const o1 = yield* both.open("session/tok1", sealedWithOld);
        expect(Redacted.value(o1.value)).toBe("ghu_old_token");
        expect(o1.keyId).toBe(keyOld.id);
        expect(o1.isCurrent).toBe(false);

        const o2 = yield* both.open("session/tok2", sealedWithNew);
        expect(Redacted.value(o2.value)).toBe("ghu_new_token");
        expect(o2.keyId).toBe(keyNew.id);
        expect(o2.isCurrent).toBe(true);
      }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`).layer));
    }),
  );

  it.effect("rotateSweep moves rows in bounded batches and reports done/remaining", () =>
    Effect.gen(function* () {
      const rows = makeInMemorySecretRows();
      yield* Effect.gen(function* () {
        const old = yield* Vault;
        for (let i = 1; i <= 5; i++) {
          yield* old.set(Scope.installation(i), ANTHROPIC_API_KEY, `sk-secret-${i}`);
        }
      }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

      const beforeTimestamps = new Map(
        rows.all().map((r) => [`${r.scopeKey}/${r.name}`, r.updatedAt]),
      );

      yield* Effect.gen(function* () {
        const both = yield* Vault;

        const peek = yield* both.rotateSweep(0);
        expect(peek.rotated).toBe(0);
        expect(peek.remaining).toBe(5);
        expect(peek.done).toBe(false);

        const b1 = yield* both.rotateSweep(2);
        expect(b1.rotated).toBe(2);
        expect(b1.remaining).toBe(3);
        expect(b1.done).toBe(false);

        const b2 = yield* both.rotateSweep(2, Option.getOrUndefined(b1.cursor));
        expect(b2.rotated).toBe(2);
        expect(b2.remaining).toBe(1);
        expect(b2.done).toBe(false);

        const b3 = yield* both.rotateSweep(2, Option.getOrUndefined(b2.cursor));
        expect(b3.rotated).toBe(1);
        expect(b3.remaining).toBe(0);
        expect(b3.done).toBe(true);

        const b4 = yield* both.rotateSweep(2);
        expect(b4.rotated).toBe(0);
        expect(b4.remaining).toBe(0);
        expect(b4.done).toBe(true);

        const badLimit = yield* Effect.flip(both.rotateSweep(-1));
        expect(badLimit._tag).toBe("VaultConfigError");
      }).pipe(Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer));

      yield* Effect.gen(function* () {
        const next = yield* Vault;
        for (let i = 1; i <= 5; i++) {
          const scope = Scope.installation(i);
          expect(readValue(yield* next.get(scope, ANTHROPIC_API_KEY))).toBe(`sk-secret-${i}`);
          const st = Option.getOrThrow(yield* next.status(scope, ANTHROPIC_API_KEY));
          expect(st.updatedAt).toBe(
            beforeTimestamps.get(`${Scope.key(scope)}/${ANTHROPIC_API_KEY}`),
          );
        }
      }).pipe(Effect.provide(vaultWith(NEW, rows).layer));
    }),
  );

  it.effect(
    "rotateSweep loop terminates with unopenable rows first, last, interleaved, and limit smaller than their count",
    () =>
      Effect.gen(function* () {
        const [keyLost] = yield* parseMasterKeys(Redacted.make(LOST));

        const scenarios: ReadonlyArray<{
          readonly label: string;
          readonly entries: ReadonlyArray<readonly [string, "ok" | "lost"]>;
          readonly limit: number;
        }> = [
          {
            label: "unopenable first (3 unopenable, limit=2)",
            entries: [
              ["01-lost", "lost"],
              ["02-lost", "lost"],
              ["03-lost", "lost"],
              ["04-ok", "ok"],
              ["05-ok", "ok"],
            ],
            limit: 2,
          },
          {
            label: "unopenable last (3 unopenable, limit=2)",
            entries: [
              ["01-ok", "ok"],
              ["02-ok", "ok"],
              ["03-lost", "lost"],
              ["04-lost", "lost"],
              ["05-lost", "lost"],
            ],
            limit: 2,
          },
          {
            label: "unopenable interleaved (4 unopenable, limit=2)",
            entries: [
              ["01-lost", "lost"],
              ["02-ok", "ok"],
              ["03-lost", "lost"],
              ["04-lost", "lost"],
              ["05-ok", "ok"],
              ["06-lost", "lost"],
            ],
            limit: 2,
          },
          {
            label: "all unopenable (3 unopenable, limit=1)",
            entries: [
              ["01-lost", "lost"],
              ["02-lost", "lost"],
              ["03-lost", "lost"],
            ],
            limit: 1,
          },
        ];

        for (const sc of scenarios) {
          const rows = makeInMemorySecretRows();
          let expectedOk = 0;
          let expectedLost = 0;

          for (const [name, kind] of sc.entries) {
            if (kind === "ok") {
              expectedOk += 1;
              yield* Effect.gen(function* () {
                const old = yield* Vault;
                yield* old.set(Scope.instance, name, `val-${name}`);
              }).pipe(Effect.provide(vaultWith(KEY, rows).layer));
            } else {
              expectedLost += 1;
              const s = yield* seal(keyLost, Scope.instance, name, `lost-${name}`);
              rows.seed({
                scope: Scope.instance,
                name,
                nonce: s.nonce,
                ciphertext: s.ciphertext,
                hint: name.slice(-4),
                updatedAt: "2025-01-01T00:00:00.000Z",
                keyId: keyLost.id,
              });
            }
          }

          const summary = yield* runFullSweep(sc.limit).pipe(
            Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer),
          );
          expect(summary.totalRotated, sc.label).toBe(expectedOk);
          expect(summary.totalUnopenable, sc.label).toBe(expectedLost);
          expect(summary.steps, sc.label).toBe(Math.ceil(sc.entries.length / sc.limit));

          // Every unopenable row is still present and readable with LOST; every ok row opens with NEW.
          for (const [name, kind] of sc.entries) {
            if (kind === "ok") {
              yield* Effect.gen(function* () {
                const next = yield* Vault;
                expect(readValue(yield* next.get(Scope.instance, name))).toBe(`val-${name}`);
              }).pipe(Effect.provide(vaultWith(NEW, rows).layer));
            } else {
              yield* Effect.gen(function* () {
                const recovery = yield* Vault;
                expect(readValue(yield* recovery.get(Scope.instance, name))).toBe(`lost-${name}`);
              }).pipe(Effect.provide(vaultWith(LOST, rows).layer));
            }
          }
        }
      }),
  );

  it.effect(
    "out-of-range (> 2^53 - 1) and invalid scope rows are reported as unopenable without stalling rotateSweep",
    () =>
      Effect.gen(function* () {
        // Scope.fromKey still refuses > 2^53 - 1 (Number.MAX_SAFE_INTEGER = 9007199254740991).
        const tooBig = yield* Effect.flip(Scope.fromKey("installation:9007199254740992"));
        expect(tooBig._tag).toBe("VaultConfigError");
        const maxU64 = yield* Effect.flip(Scope.fromKey("installation:18446744073709551615"));
        expect(maxU64._tag).toBe("VaultConfigError");

        const rows = makeInMemorySecretRows();
        const [keyOld] = yield* parseMasterKeys(Redacted.make(KEY));

        // Seed valid rows before and after an out-of-range scope row on the same page.
        yield* Effect.gen(function* () {
          const old = yield* Vault;
          yield* old.set(Scope.installation(1), ANTHROPIC_API_KEY, "sk-before");
          yield* old.set(Scope.instance, GITHUB_APP, "{}");
        }).pipe(Effect.provide(vaultWith(KEY, rows).layer));

        rows.seedRaw({
          scopeKey: "installation:9007199254740992",
          name: ANTHROPIC_API_KEY,
          nonce: new Uint8Array(12).fill(1),
          ciphertext: new Uint8Array(32).fill(2),
          hint: "big!",
          updatedAt: "2025-01-01T00:00:00.000Z",
          keyId: keyOld.id,
        });

        const summary = yield* runFullSweep(2).pipe(
          Effect.provide(vaultWith(`${NEW}, ${KEY}`, rows).layer),
        );
        expect(summary.totalRotated).toBe(2);
        expect(summary.totalUnopenable).toBe(1);
        expect(summary.allUnopenable[0]?.scopeKey).toBe("installation:9007199254740992");
        expect(rows.inspectRaw("installation:9007199254740992", ANTHROPIC_API_KEY)).toBeDefined();

        // Both valid rows were rotated to NEW.
        yield* Effect.gen(function* () {
          const next = yield* Vault;
          expect(readValue(yield* next.get(Scope.installation(1), ANTHROPIC_API_KEY))).toBe(
            "sk-before",
          );
          expect(readValue(yield* next.get(Scope.instance, GITHUB_APP))).toBe("{}");
        }).pipe(Effect.provide(vaultWith(NEW, rows).layer));
      }),
  );

  it.effect("Vault.set, Vault.setWithHint, and Vault.seal reject ill-formed UTF-16", () =>
    Effect.gen(function* () {
      const vault = yield* Vault;
      const badSet = yield* Effect.flip(vault.set(W, ANTHROPIC_API_KEY, "bad\uD800val"));
      expect(badSet._tag).toBe("VaultCryptoError");

      const badHint = yield* Effect.flip(
        vault.setWithHint(W, ANTHROPIC_API_KEY, "good-val", "bad\uDFFFhint"),
      );
      expect(badHint._tag).toBe("VaultCryptoError");

      const badSeal = yield* Effect.flip(vault.seal("session/x", "bad\uD800tok"));
      expect(badSeal._tag).toBe("VaultCryptoError");
    }).pipe(Effect.provide(vaultWith(KEY).layer)),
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

      yield* vault.setWithHint(W, CHATGPT_LOGIN, '{"access_token":"t"}', "acct_1");
      expect(yield* vault.hasModelKey(W, "openai")).toBe(true);
      const st = Option.getOrThrow(yield* vault.status(W, CHATGPT_LOGIN));
      expect(st.hint).toBe("acct_1");
    }).pipe(Effect.provide(vaultWith(KEY).layer)),
  );

  it.effect("setIfAbsentWritesOnlyTheFirstAndTwoRacersOneWins", () =>
    Effect.gen(function* () {
      const { rows, layer } = vaultWith(KEY);
      yield* Effect.gen(function* () {
        const vault = yield* Vault;
        expect(yield* vault.setIfAbsent(Scope.instance, GITHUB_APP, '{"id":1}')).toBe(true);
        expect(yield* vault.setIfAbsent(Scope.instance, GITHUB_APP, '{"id":2}')).toBe(false);
        expect(readValue(yield* vault.get(Scope.instance, GITHUB_APP))).toBe('{"id":1}');
        // Two at once: one writes, the other is told it did not, and the first stays.
        const [a, b] = yield* Effect.all(
          [
            vault.setIfAbsent(W, ANTHROPIC_API_KEY, "sk-a"),
            vault.setIfAbsent(W, ANTHROPIC_API_KEY, "sk-b"),
          ],
          { concurrency: 2 },
        );
        expect([a, b].filter(Boolean).length).toBe(1);
        expect(readValue(yield* vault.get(W, ANTHROPIC_API_KEY))).toBe(a ? "sk-a" : "sk-b");
        expect(rows.inspect(W, ANTHROPIC_API_KEY)?.keyId).toBe(vault.currentKeyId);
        expect(rows.inspect(W, ANTHROPIC_API_KEY)?.hint).toBe(a ? "sk-a" : "sk-b");
      }).pipe(Effect.provide(layer));
    }),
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
        expect(readValue(yield* vault.get(Scope.instance, GITHUB_APP))).toBe('{"app_id":1}');
      }).pipe(Effect.provide(layer));
    }),
  );
});

describe("keyedDigest", () => {
  it.effect("is the current key's, the first in the ring: a rotation moves every name", () =>
    Effect.gen(function* () {
      const [current] = yield* parseMasterKeys(Redacted.make(NEW));
      const [old] = yield* parseMasterKeys(Redacted.make(KEY));
      if (current === undefined || old === undefined) throw new Error("no key");
      const { layer } = vaultWith(`${NEW},${KEY}`);
      const d = yield* Effect.provide(
        Effect.flatMap(Vault, (v) => v.keyedDigest("label", "ghp_token")),
        layer,
      );
      expect(d).toBe(yield* keyedDigest(current, "label", "ghp_token"));
      expect(d).not.toBe(yield* keyedDigest(old, "label", "ghp_token"));
    }),
  );
});
