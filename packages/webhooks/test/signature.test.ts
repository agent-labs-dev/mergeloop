// The signature, alone. Its Rust tests run through the router, in `receive.test.ts`.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { constantTimeEqual, sign, signed } from "../src/signature.ts";
import { bytes } from "./support.ts";

const secret = Redacted.make("hush");
const body = bytes('{"action":"labeled"}');

describe("signature", () => {
  // GitHub's own example (docs.github.com, "Validating webhook deliveries").
  it.effect("matchesGitHubsExample", () =>
    Effect.gen(function* () {
      const s = yield* sign(Redacted.make("It's a Secret to Everybody"), bytes("Hello, World!"));
      expect(s).toBe("sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17");
    }),
  );

  it.effect("aSignatureOfTheBodyUnderTheSecretIsTaken", () =>
    Effect.gen(function* () {
      const s = yield* sign(secret, body);
      expect(yield* signed(secret, body, s)).toBe(true);
      // GitHub writes lowercase hex; uppercase is the same bytes, as the Rust reads it.
      expect(yield* signed(secret, body, `sha256=${s.slice(7).toUpperCase()}`)).toBe(true);
    }),
  );

  it.effect("everyOtherSignatureIsRefused", () =>
    Effect.gen(function* () {
      const s = yield* sign(secret, body);
      const hex = s.slice(7);
      const flipped = `${hex.slice(0, -1)}${hex.endsWith("0") ? "1" : "0"}`;
      const refused = [
        undefined,
        "",
        hex,
        `sha1=${hex}`,
        `SHA256=${hex}`,
        `sha256=${flipped}`,
        `sha256=${hex.slice(0, -2)}`,
        `sha256=${hex}00`,
        `sha256=${hex.slice(0, -1)}`,
        `sha256=${hex.slice(0, -2)}zz`,
        ` sha256=${hex}`,
        `sha256=${hex} `,
        yield* sign(Redacted.make("guess"), body),
        yield* sign(secret, bytes('{"action":"labeled" }')),
      ];
      for (const r of refused) expect(yield* signed(secret, body, r), String(r)).toBe(false);
    }),
  );

  // Differs from the Rust on purpose: its `u8::from_str_radix` read `+a` as `0a`.
  it.effect("aPlusSignIsNoHexDigit", () =>
    Effect.gen(function* () {
      let tried = 0;
      for (let k = 0; k < 20; k++) {
        const b = bytes(`{"n":${k}}`);
        const hex = (yield* sign(secret, b)).slice(7);
        // A byte under 0x10, written `+x`: the Rust took it.
        const i = (hex.match(/../g) ?? []).findIndex((x) => x.startsWith("0"));
        if (i < 0) continue;
        tried++;
        const plus = `${hex.slice(0, i * 2)}+${hex.slice(i * 2 + 1)}`;
        expect(yield* signed(secret, b, `sha256=${plus}`)).toBe(false);
      }
      expect(tried).toBeGreaterThan(0);
    }),
  );

  // An empty secret is refused where the HMAC is made, whatever gave it.
  it.effect("anEmptySecretSignsNothing", () =>
    Effect.gen(function* () {
      const empty = Redacted.make("");
      expect((yield* Effect.flip(sign(empty, body)))._tag).toBe("NoSecret");
      expect((yield* Effect.flip(signed(empty, body, `sha256=${"0".repeat(64)}`)))._tag).toBe(
        "NoSecret",
      );
    }),
  );

  it("comparesEveryByte", () => {
    const a = Uint8Array.from([1, 2, 3]);
    expect(constantTimeEqual(a, Uint8Array.from([1, 2, 3]))).toBe(true);
    expect(constantTimeEqual(a, Uint8Array.from([0, 2, 3]))).toBe(false);
    expect(constantTimeEqual(a, Uint8Array.from([1, 2, 4]))).toBe(false);
    expect(constantTimeEqual(a, Uint8Array.from([1, 2]))).toBe(false);
  });
});
