import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { MAX_VALUE_BYTES } from "../src/internal.ts";
import { type Scope, Secrets, scopeFromKey, scopeKey } from "../src/Secrets.ts";
import { Settings } from "../src/Settings.ts";
import { Services, T0 } from "./support.ts";

const instance: Scope = { _tag: "Instance" };
const ws = (installationId: number): Scope => ({ _tag: "Installation", installationId });

const row = (n: number, keyId: Option.Option<string>) => ({
  nonce: Uint8Array.of(n),
  ciphertext: Uint8Array.of(n, n),
  hint: `h${n}`,
  keyId,
});

describe("Secrets", () => {
  it("scopesRoundTripTheirKeys", () => {
    expect(scopeKey(ws(42))).toBe("installation:42");
    expect(scopeFromKey("installation:42")).toEqual(Option.some(ws(42)));
    expect(scopeFromKey("instance")).toEqual(Option.some(instance));
    expect(scopeFromKey("other")).toEqual(Option.none());
  });

  it.effect("aSecretRoundTripsItsBytes", () =>
    Effect.gen(function* () {
      const s = yield* Secrets;
      expect(yield* s.get(instance, "github-app")).toEqual(Option.none());
      yield* s.put(instance, "github-app", row(1, Option.some("k1")), T0);
      const got = Option.getOrThrow(yield* s.get(instance, "github-app"));
      expect([got.nonce, got.ciphertext, got.hint, got.keyId, got.updatedAt]).toEqual([
        Uint8Array.of(1),
        Uint8Array.of(1, 1),
        "h1",
        Option.some("k1"),
        "2026-12-08T12:00:00.000Z",
      ]);
      yield* s.put(instance, "github-app", row(2, Option.none()), T0 + 1);
      expect(Option.map(yield* s.get(instance, "github-app"), (r) => r.keyId)).toEqual(
        Option.some(Option.none()),
      );
      yield* s.delete(instance, "github-app");
      expect(yield* s.get(instance, "github-app")).toEqual(Option.none());
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRotationSweepsTheRowsAnotherKeyOrNoneEncrypted", () =>
    Effect.gen(function* () {
      const s = yield* Secrets;
      yield* s.put(instance, "a", row(1, Option.none()), T0);
      yield* s.put(ws(1), "b", row(2, Option.some("old")), T0);
      yield* s.put(ws(1), "c", row(3, Option.some("new")), T0);
      yield* s.put(ws(2), "d", row(4, Option.some("old")), T0);
      const page1 = yield* s.notEncryptedBy("new", Option.none(), 2);
      expect(page1.map((n) => [scopeKey(n.scope), n.name])).toEqual([
        ["installation:1", "b"],
        ["installation:2", "d"],
      ]);
      const page2 = yield* s.notEncryptedBy("new", Option.fromNullishOr(page1[1]), 2);
      expect(page2.map((n) => n.name)).toEqual(["a"]);
      // By scope key, then name.
      expect((yield* s.names).map((n) => n.name)).toEqual(["b", "c", "d", "a"]);

      // Only over the ciphertext the sweep read.
      const next = { nonce: Uint8Array.of(9), ciphertext: Uint8Array.of(9), keyId: "new" };
      expect(yield* s.replaceCiphertext(ws(1), "b", Uint8Array.of(7), next)).toBe(false);
      expect(yield* s.replaceCiphertext(ws(1), "b", Uint8Array.of(2, 2), next)).toBe(true);
      const b = Option.getOrThrow(yield* s.get(ws(1), "b"));
      expect([b.ciphertext, b.keyId, b.hint]).toEqual([Uint8Array.of(9), Option.some("new"), "h2"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aSecretPastTheRowLimitIsRefused", () =>
    Effect.gen(function* () {
      const s = yield* Secrets;
      const big = { ...row(1, Option.none()), ciphertext: new Uint8Array(MAX_VALUE_BYTES) };
      const e = yield* Effect.flip(s.put(instance, "big", big, T0));
      expect([e._tag, e.table]).toEqual(["StoreError", "secrets"]);
    }).pipe(Effect.provide(Services)),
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
});
