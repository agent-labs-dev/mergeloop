// Tokens, hashes and comparisons, on WebCrypto alone: `random_token`, `Pkce`, `hash` and
// `constant_time_eq` of the Rust.
import * as Effect from "effect/Effect";

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Unpadded base64url, as the Rust's `URL_SAFE_NO_PAD` encodes. */
export const base64url = (bytes: Uint8Array): string => {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n =
      ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    out +=
      BASE64URL.charAt((n >> 18) & 63) +
      BASE64URL.charAt((n >> 12) & 63) +
      BASE64URL.charAt((n >> 6) & 63) +
      BASE64URL.charAt(n & 63);
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] as number) << 16;
    out += BASE64URL.charAt((n >> 18) & 63) + BASE64URL.charAt((n >> 12) & 63);
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    out +=
      BASE64URL.charAt((n >> 18) & 63) +
      BASE64URL.charAt((n >> 12) & 63) +
      BASE64URL.charAt((n >> 6) & 63);
  }
  return out;
};

/**
 * Strict unpadded base64url, as the Rust's `URL_SAFE_NO_PAD` decodes: only its alphabet, no
 * padding, no length a byte cannot end on, and no stray bits in the last character. `undefined`
 * for anything else.
 */
export const decodeBase64url = (s: string): Uint8Array | undefined => {
  if (s.length % 4 === 1) return undefined;
  const out: Array<number> = [];
  let acc = 0;
  let bits = 0;
  for (const c of s) {
    const v = BASE64URL.indexOf(c);
    if (v < 0 || c.length !== 1) return undefined;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  // What is left must be zero bits: a canonical encoding.
  if ((acc & ((1 << bits) - 1)) !== 0) return undefined;
  return Uint8Array.from(out);
};

/** A random URL-safe string with `bytes` bytes of entropy, from `crypto.getRandomValues`. */
export const randomToken = (bytes: number): string => {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64url(buf);
};

const sha256 = (s: string): Effect.Effect<Uint8Array> =>
  Effect.promise(
    async () => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))),
  );

/** SHA-256 of a token, in lowercase hex: what a store keeps in its stead. */
export const hash = (token: string): Effect.Effect<string> =>
  Effect.map(sha256(token), (d) => Array.from(d, (b) => b.toString(16).padStart(2, "0")).join(""));

/** S256: base64url of the verifier's SHA-256, unpadded. */
export const pkceChallenge = (verifier: string): Effect.Effect<string> =>
  Effect.map(sha256(verifier), base64url);

/** A PKCE verifier, 32 random bytes, and its S256 challenge. */
export const pkce: Effect.Effect<{ readonly verifier: string; readonly challenge: string }> =
  Effect.suspend(() => {
    const verifier = randomToken(32);
    return Effect.map(pkceChallenge(verifier), (challenge) => ({ verifier, challenge }));
  });

/**
 * Whether two strings are the same bytes of UTF-8, in time that depends on their lengths alone:
 * `constant_time_eq`. Given only values of one length: `secretsEqual` for any other.
 */
export const constantTimeEqual = (a: string, b: string): boolean => {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
};

/**
 * Whether two secrets are the same, in time that tells nothing of either: their SHA-256
 * digests, always 32 bytes, compared constant-time. Every comparison of a secret whose sides
 * may differ in length goes through here.
 */
export const secretsEqual = (a: string, b: string): Effect.Effect<boolean> =>
  Effect.map(Effect.zip(hash(a), hash(b)), ([x, y]) => constantTimeEqual(x, y));
