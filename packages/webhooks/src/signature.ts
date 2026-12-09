// GitHub's signature of a delivery: `X-Hub-Signature-256`, `sha256=` and the hex HMAC-SHA-256 of
// the body under the webhook's secret. `signed` in `crates/web/src/webhook.rs`, on WebCrypto.
//
// Checked over the raw bytes, before anything reads them. A missing, malformed, wrong or
// other-secret signature is refused the same way, after the same work: the HMAC is computed
// whatever the header holds, and compared in constant time. The secret goes only into WebCrypto.
//
// Stricter than the Rust on purpose: the Rust reads each byte with `u8::from_str_radix`, which
// takes a leading `+`, so `+a` read as `0a`. Only hex digits are read here.
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { NoSecret, SignatureUnavailable } from "./errors.ts";

const PREFIX = "sha256=";
const SIZE = 32;

/** The 32 bytes a signature names, or `undefined` when it is not one. */
const parse = (signature: string | undefined): Uint8Array | undefined => {
  if (signature === undefined || !signature.startsWith(PREFIX)) return undefined;
  const hex = signature.slice(PREFIX.length);
  if (hex.length !== SIZE * 2 || !/^[0-9a-fA-F]+$/.test(hex)) return undefined;
  const out = new Uint8Array(SIZE);
  for (let i = 0; i < SIZE; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/** Whether `a` and `b` hold the same bytes, in time that depends on their length alone. */
export const constantTimeEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
};

/**
 * The HMAC-SHA-256 of `body` under `secret`. An empty secret is refused here, whatever gave it:
 * GitHub signs nothing without a secret, and anybody can make an HMAC under the empty key.
 */
export const hmac = (
  secret: Redacted.Redacted<string>,
  body: Uint8Array,
): Effect.Effect<Uint8Array, SignatureUnavailable | NoSecret> =>
  Redacted.value(secret) === ""
    ? Effect.fail(new NoSecret())
    : Effect.tryPromise({
        // WebCrypto's own message, which names no key material.
        catch: (e) =>
          new SignatureUnavailable({ reason: e instanceof Error ? e.name : "WebCrypto failed" }),
        try: async () => {
          const key = await crypto.subtle.importKey(
            "raw",
            new TextEncoder().encode(Redacted.value(secret)),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
          );
          return new Uint8Array(
            await crypto.subtle.sign("HMAC", key, body as Uint8Array<ArrayBuffer>),
          );
        },
      });

/** Whether `signature`, the header as it came or `undefined`, signs `body` under `secret`. */
export const signed = (
  secret: Redacted.Redacted<string>,
  body: Uint8Array,
  signature: string | undefined,
): Effect.Effect<boolean, SignatureUnavailable | NoSecret> =>
  Effect.map(hmac(secret, body), (expected) => {
    const given = parse(signature);
    // Compared against itself when the header is no signature: the same work either way.
    return constantTimeEqual(expected, given ?? expected) && given !== undefined;
  });

/** The header GitHub sends for `body` under `secret`, as the Rust tests' `sign`. */
export const sign = (
  secret: Redacted.Redacted<string>,
  body: Uint8Array,
): Effect.Effect<string, SignatureUnavailable | NoSecret> =>
  Effect.map(
    hmac(secret, body),
    (mac) => `${PREFIX}${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`,
  );
