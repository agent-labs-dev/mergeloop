// WebCrypto AES-256-GCM cryptography matching `crates/store/src/vault.rs` bit for bit.
// Uses only standard WebCrypto (`crypto.subtle`, `crypto.getRandomValues`) so it runs on
// Cloudflare Workers and Node without `node:crypto` or `Buffer`.
//
// Memory-zeroing note: temporary `Uint8Array` buffers holding raw key bytes are overwritten with
// zeros after WebCrypto import/digest on a best-effort basis, and keys are imported with
// `extractable: false`. However, JavaScript strings are immutable and V8/Workers GC may copy or
// retain buffers and strings in heap memory, so zeroing sensitive memory cannot be guaranteed in
// JavaScript. Decrypted plaintexts are wrapped in `Redacted` to avoid accidental logging.
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { VaultConfigError, VaultCryptoError, VaultDecryptError } from "./errors.ts";
import { Scope } from "./scope.ts";

/** Master key length in bytes (AES-256). */
export const KEY_BYTES = 32;
/** Nonce/IV length in bytes (96-bit GCM standard nonce). */
export const NONCE_BYTES = 12;
/** GCM authentication tag length in bytes (128-bit tag appended to ciphertext). */
export const TAG_BYTES = 16;

const KEY_ID_DOMAIN = "mergeloop-vault-key-id-v1:";
const KEY_ID_BYTES = 8; // 64 bits -> 16 lowercase hex characters

const utf8Encoder = new TextEncoder();
// `fatal: true` matches Rust's `std::str::from_utf8`; `ignoreBOM: true` preserves a leading U+FEFF.
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const cryptoKeySymbol: unique symbol = Symbol("@mergeloop/vault/MasterKey");
const macKeySymbol: unique symbol = Symbol("@mergeloop/vault/MasterKey/mac");

/** The domain of the keyed digests' key: `SHA-256(this || keyBytes)` is the HMAC key. */
const MAC_DOMAIN = "mergeloop-vault-keyed-digest-v1:";

/**
 * WebCrypto's key, by what `importKey` gives: the DOM lib types `CryptoKey`, but Node's types,
 * with no DOM lib, declare it only as a value, so a package checked that way could not name it.
 */
type WebCryptoKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;

/** An imported, non-extractable AES-256-GCM master key and its non-secret `keyId`. */
export interface MasterKey {
  /** Short stable identifier derived from `SHA-256("mergeloop-vault-key-id-v1:" || keyBytes)[0..8]` as hex. */
  readonly id: string;
  readonly [cryptoKeySymbol]: WebCryptoKey;
  /** An HMAC-SHA-256 key derived from the same bytes, for `keyedDigest`: non-extractable. */
  readonly [macKeySymbol]: WebCryptoKey;
}

/** A non-empty list of master keys: index 0 encrypts, all are tried for decryption. */
export type MasterKeyRing = readonly [MasterKey, ...Array<MasterKey>];

/** A value encrypted by the vault: 12-byte nonce + ciphertext with trailing 16-byte GCM tag. */
export interface Sealed {
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

/** The result of opening a sealed value, including which key opened it. */
export interface Opened {
  readonly value: Redacted.Redacted<string>;
  /** The `keyId` of the master key that authenticated and decrypted this value. */
  readonly keyId: string;
  /** Whether the current (first) master key in the ring opened this value. */
  readonly isCurrent: boolean;
}

/**
 * Constant-time equality over byte slices. Inspects all bytes of `a` and folds length differences
 * into the accumulator without short-circuiting on the first differing byte.
 */
export const constantTimeEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  const len = a.byteLength;
  let diff = len ^ b.byteLength;
  const rhs = len === b.byteLength ? b : a;
  for (let i = 0; i < len; i++) {
    diff |= (a[i] as number) ^ (rhs[i] as number);
  }
  return diff === 0;
};

/** Constant-time equality over UTF-8 strings. */
export const constantTimeEqualStrings = (a: string, b: string): boolean =>
  constantTimeEqual(utf8Encoder.encode(a), utf8Encoder.encode(b));

/** Copies bytes into an ArrayBuffer-backed `Uint8Array` suitable for WebCrypto `BufferSource`. */
const toBufferSource = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

/** Encodes bytes as lowercase hexadecimal. */
const toHex = (bytes: Uint8Array): string => {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
};

/** Rust's `char::is_whitespace` (Unicode `White_Space`, includes U+0085, excludes U+FEFF). */
const isRustWhitespace = (cp: number): boolean =>
  (cp >= 0x09 && cp <= 0x0d) ||
  cp === 0x20 ||
  cp === 0x85 ||
  cp === 0xa0 ||
  cp === 0x1680 ||
  (cp >= 0x2000 && cp <= 0x200a) ||
  cp === 0x2028 ||
  cp === 0x2029 ||
  cp === 0x202f ||
  cp === 0x205f ||
  cp === 0x3000;

/** Rust's `str::trim`. */
export const rustTrim = (s: string): string => {
  const chars = Array.from(s);
  let start = 0;
  while (start < chars.length && isRustWhitespace(chars[start]?.codePointAt(0) ?? 0)) {
    start++;
  }
  let end = chars.length;
  while (end > start && isRustWhitespace(chars[end - 1]?.codePointAt(0) ?? 0)) {
    end--;
  }
  return chars.slice(start, end).join("");
};

const BASE64_TABLE = (() => {
  const table = new Int16Array(128).fill(-1);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i++) {
    table[alphabet.charCodeAt(i)] = i;
  }
  return table;
})();

/**
 * Strict RFC 4648 standard Base64 decoder matching Rust's `base64::engine::general_purpose::STANDARD`:
 * standard alphabet only, canonical padding (`=` only at the end, length multiple of 4),
 * no interior whitespace, and canonical zero trailing bits.
 * Returns `null` on any invalid input (never echoing input in an error).
 */
export const decodeStandardBase64 = (input: string): Uint8Array<ArrayBuffer> | null => {
  const len = input.length;
  if (len === 0) return new Uint8Array(0);
  if (len % 4 !== 0) return null;

  let pad = 0;
  if (input.charCodeAt(len - 1) === 0x3d /* '=' */) {
    pad = 1;
    if (input.charCodeAt(len - 2) === 0x3d /* '=' */) {
      pad = 2;
    }
  }

  const outLen = (len / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  const fullQuanta = pad === 0 ? len : len - 4;
  let outPos = 0;

  for (let i = 0; i < fullQuanta; i += 4) {
    const c0 = decodeBase64Char(input.charCodeAt(i));
    const c1 = decodeBase64Char(input.charCodeAt(i + 1));
    const c2 = decodeBase64Char(input.charCodeAt(i + 2));
    const c3 = decodeBase64Char(input.charCodeAt(i + 3));
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return null;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outPos++] = (triple >> 16) & 0xff;
    out[outPos++] = (triple >> 8) & 0xff;
    out[outPos++] = triple & 0xff;
  }

  if (pad === 1) {
    const c0 = decodeBase64Char(input.charCodeAt(len - 4));
    const c1 = decodeBase64Char(input.charCodeAt(len - 3));
    const c2 = decodeBase64Char(input.charCodeAt(len - 2));
    if (c0 < 0 || c1 < 0 || c2 < 0) return null;
    // Canonical RFC 4648 §3.5: the 2 unused trailing bits must be zero.
    if ((c2 & 0x03) !== 0) return null;
    const val = (c0 << 10) | (c1 << 4) | (c2 >> 2);
    out[outPos++] = (val >> 8) & 0xff;
    out[outPos++] = val & 0xff;
  } else if (pad === 2) {
    const c0 = decodeBase64Char(input.charCodeAt(len - 4));
    const c1 = decodeBase64Char(input.charCodeAt(len - 3));
    if (c0 < 0 || c1 < 0) return null;
    // Canonical RFC 4648 §3.5: the 4 unused trailing bits must be zero.
    if ((c1 & 0x0f) !== 0) return null;
    out[outPos++] = (c0 << 2) | (c1 >> 4);
  }

  return out;
};

const decodeBase64Char = (code: number): number =>
  code < 128 ? (BASE64_TABLE[code] as number) : -1;

/**
 * Computes the associated authenticated data for `(scope, name)`:
 * UTF-8 bytes of `"{scope.key()}/{name}"`, matching `aad()` in `crates/store/src/vault.rs`.
 */
export const aad = (scope: Scope, name: string): Uint8Array<ArrayBuffer> =>
  utf8Encoder.encode(`${Scope.key(scope)}/${name}`) as Uint8Array<ArrayBuffer>;

/**
 * Computes the default display hint for a secret value: its last 4 Unicode scalar values,
 * matching `value.chars().rev().take(4)...` in `crates/store/src/vault.rs`.
 */
export const hintOf = (value: string): string => Array.from(value).slice(-4).join("");

/**
 * Derives a short, stable, non-secret identifier for a 32-byte master key:
 * `hex(SHA-256(utf8("mergeloop-vault-key-id-v1:") || keyBytes)[0..8])` (16 lowercase hex chars).
 */
export const deriveKeyId = (
  keyBytes: Uint8Array,
): Effect.Effect<string, VaultConfigError | VaultCryptoError> =>
  Effect.gen(function* () {
    if (keyBytes.byteLength !== KEY_BYTES) {
      return yield* new VaultConfigError({ message: "MERGELOOP_SECRET_KEY must be 32 bytes" });
    }
    const prefix = utf8Encoder.encode(KEY_ID_DOMAIN);
    const material = new Uint8Array(prefix.byteLength + keyBytes.byteLength);
    material.set(prefix, 0);
    material.set(keyBytes, prefix.byteLength);
    const digest = yield* Effect.tryPromise({
      try: () => globalThis.crypto.subtle.digest("SHA-256", material),
      catch: () => new VaultCryptoError({ message: "failed to derive master key id" }),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          material.fill(0);
        }),
      ),
    );
    return toHex(new Uint8Array(digest, 0, KEY_ID_BYTES));
  });

/** The HMAC key of `keyBytes`: `SHA-256(MAC_DOMAIN || keyBytes)`, imported non-extractable. */
const deriveMacKey = (keyBytes: Uint8Array): Effect.Effect<WebCryptoKey, VaultCryptoError> =>
  Effect.tryPromise({
    try: async () => {
      const prefix = utf8Encoder.encode(MAC_DOMAIN);
      const material = new Uint8Array(prefix.byteLength + keyBytes.byteLength);
      material.set(prefix, 0);
      material.set(keyBytes, prefix.byteLength);
      try {
        const derived = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", material));
        try {
          return await globalThis.crypto.subtle.importKey(
            "raw",
            derived,
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
          );
        } finally {
          derived.fill(0);
        }
      } finally {
        material.fill(0);
      }
    },
    catch: () => new VaultCryptoError({ message: "failed to derive the keyed digests' key" }),
  });

/**
 * `hex(HMAC-SHA-256(key's mac key, label || 0x00 || data))[0..32]`: a name for `data` that only a
 * holder of the master key can compute, so it says nothing to anyone who sees it.
 */
export const keyedDigest = (
  key: MasterKey,
  label: string,
  data: string,
): Effect.Effect<string, VaultCryptoError> =>
  Effect.tryPromise({
    try: async () => {
      const mac = new Uint8Array(
        await globalThis.crypto.subtle.sign(
          "HMAC",
          key[macKeySymbol],
          utf8Encoder.encode(`${label}\u0000${data}`),
        ),
      );
      return toHex(mac.slice(0, 16));
    },
    catch: () => new VaultCryptoError({ message: "failed to compute a keyed digest" }),
  });

/** Imports raw 32-byte AES-256-GCM key material into a non-extractable `MasterKey`. */
export const importMasterKey = (
  keyBytes: Uint8Array,
): Effect.Effect<MasterKey, VaultConfigError | VaultCryptoError> =>
  Effect.gen(function* () {
    if (keyBytes.byteLength !== KEY_BYTES) {
      return yield* new VaultConfigError({ message: "MERGELOOP_SECRET_KEY must be 32 bytes" });
    }
    const id = yield* deriveKeyId(keyBytes);
    const macKey = yield* deriveMacKey(keyBytes);
    const raw = toBufferSource(keyBytes);
    const key = yield* Effect.tryPromise({
      try: () =>
        globalThis.crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [
          "encrypt",
          "decrypt",
        ]),
      catch: () => new VaultCryptoError({ message: "failed to import master key" }),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          raw.fill(0);
        }),
      ),
    );
    return {
      id,
      [cryptoKeySymbol]: key,
      [macKeySymbol]: macKey,
    };
  });

/**
 * Parses a comma-separated list of base64-encoded 32-byte master keys (first key current),
 * matching `Vault::new` in `crates/store/src/vault.rs`, except that duplicate `key_id`s (including
 * repeating the same key, e.g. `KEY,KEY`) are rejected on purpose so each `key_id` uniquely
 * identifies one key in the ring.
 */
export const parseMasterKeys = (
  keys: Redacted.Redacted<string> | string,
): Effect.Effect<MasterKeyRing, VaultConfigError | VaultCryptoError> =>
  Effect.gen(function* () {
    const raw = Redacted.isRedacted(keys) ? Redacted.value(keys) : keys;
    const parts = raw.split(",");
    const imported: Array<MasterKey> = [];
    for (const part of parts) {
      const decoded = decodeStandardBase64(rustTrim(part));
      if (decoded === null) {
        return yield* new VaultConfigError({ message: "MERGELOOP_SECRET_KEY is not base64" });
      }
      if (decoded.byteLength !== KEY_BYTES) {
        decoded.fill(0);
        return yield* new VaultConfigError({ message: "MERGELOOP_SECRET_KEY must be 32 bytes" });
      }
      const key = yield* importMasterKey(decoded).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            decoded.fill(0);
          }),
        ),
      );
      if (imported.some((existing) => constantTimeEqualStrings(existing.id, key.id))) {
        return yield* new VaultConfigError({
          message: "MERGELOOP_SECRET_KEY contains duplicate keys",
        });
      }
      imported.push(key);
    }
    const [first, ...rest] = imported;
    if (first === undefined) {
      return yield* new VaultConfigError({ message: "MERGELOOP_SECRET_KEY must be 32 bytes" });
    }
    return [first, ...rest] as const;
  });

/** Generates a fresh 96-bit (12-byte) random nonce using WebCrypto CSPRNG. */
export const generateNonce = (): Uint8Array<ArrayBuffer> => {
  const nonce = new Uint8Array(NONCE_BYTES);
  globalThis.crypto.getRandomValues(nonce);
  return nonce;
};

/**
 * Internal AES-256-GCM encryption with an explicit 12-byte nonce (not exported publicly).
 * Production callers must use `Vault.set` / `Vault.seal` so every encryption draws a fresh nonce.
 */
export const sealWithNonce = (
  key: MasterKey,
  scope: Scope,
  name: string,
  plaintext: string | Redacted.Redacted<string>,
  nonce: Uint8Array,
): Effect.Effect<Sealed, VaultCryptoError> =>
  Effect.gen(function* () {
    if (nonce.byteLength !== NONCE_BYTES) {
      return yield* new VaultCryptoError({ message: `bad nonce for ${name}`, name });
    }
    const plainStr = Redacted.isRedacted(plaintext) ? Redacted.value(plaintext) : plaintext;
    if (!plainStr.isWellFormed()) {
      return yield* new VaultCryptoError({
        message: `plaintext for ${name} is not well-formed UTF-16`,
        name,
      });
    }
    const iv = toBufferSource(nonce);
    const additionalData = aad(scope, name);
    const msg = utf8Encoder.encode(plainStr) as Uint8Array<ArrayBuffer>;
    const encrypted = yield* Effect.tryPromise({
      try: () =>
        globalThis.crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData, tagLength: TAG_BYTES * 8 },
          key[cryptoKeySymbol],
          msg,
        ),
      catch: () => new VaultCryptoError({ message: `encrypt ${name}`, name }),
    });
    return {
      nonce: new Uint8Array(iv),
      ciphertext: new Uint8Array(encrypted),
    };
  });

/**
 * Internal AES-256-GCM encryption with a fresh 96-bit random nonce, matching `Vault::encrypt`
 * in `crates/store/src/vault.rs` bit for bit (no version byte, 16-byte tag appended to ciphertext).
 * The nonce is drawn when the effect runs, not when it is made: one seal effect run twice, as a
 * retry or a repeat runs it, is two nonces.
 */
export const seal = (
  key: MasterKey,
  scope: Scope,
  name: string,
  plaintext: string | Redacted.Redacted<string>,
): Effect.Effect<Sealed, VaultCryptoError> =>
  Effect.suspend(() => sealWithNonce(key, scope, name, plaintext, generateNonce()));

/**
 * Orders candidate keys so a matching `keyIdHint` is tried first, avoiding trial decryption across
 * the whole ring when `key_id` is recorded, while still falling back to remaining keys if the hint
 * is stale or wrong.
 */
const candidateKeys = (
  keys: MasterKeyRing,
  keyIdHint?: string | null,
): ReadonlyArray<MasterKey> => {
  if (keyIdHint === null || keyIdHint === undefined) {
    return keys;
  }
  const preferred = keys.find((k) => constantTimeEqualStrings(k.id, keyIdHint));
  if (preferred === undefined) {
    return keys;
  }
  return [preferred, ...keys.filter((k) => k !== preferred)];
};

/**
 * Internal AES-256-GCM decryption matching `Vault::decrypt` in `crates/store/src/vault.rs` bit for
 * bit. When `keyIdHint` matches a configured key, that key is tried first; remaining keys are tried
 * as fallback.
 */
export const open = (
  keys: MasterKeyRing,
  scope: Scope,
  name: string,
  sealed: Sealed,
  keyIdHint?: string | null,
): Effect.Effect<Opened, VaultCryptoError | VaultDecryptError> =>
  Effect.gen(function* () {
    if (sealed.nonce.byteLength !== NONCE_BYTES) {
      return yield* new VaultCryptoError({ message: `bad nonce for ${name}`, name });
    }
    const iv = toBufferSource(sealed.nonce);
    const additionalData = aad(scope, name);
    const ct = toBufferSource(sealed.ciphertext);
    const currentKey = keys[0];

    for (const candidate of candidateKeys(keys, keyIdHint)) {
      const decrypted = yield* Effect.tryPromise({
        try: () =>
          globalThis.crypto.subtle.decrypt(
            { name: "AES-GCM", iv, additionalData, tagLength: TAG_BYTES * 8 },
            candidate[cryptoKeySymbol],
            ct,
          ),
        catch: () => null,
      }).pipe(Effect.option);

      if (decrypted._tag === "Some") {
        let text: string;
        try {
          text = utf8Decoder.decode(new Uint8Array(decrypted.value));
        } catch {
          return yield* new VaultCryptoError({
            message: `decrypted ${name} is not valid UTF-8`,
            name,
          });
        }
        return {
          value: Redacted.make(text),
          keyId: candidate.id,
          isCurrent:
            candidate === currentKey || constantTimeEqualStrings(candidate.id, currentKey.id),
        };
      }
    }

    return yield* new VaultDecryptError({
      message: `cannot decrypt ${name}: was MERGELOOP_SECRET_KEY changed?`,
      name,
    });
  });
