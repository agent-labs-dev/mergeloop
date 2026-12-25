// Typed errors for `@mergeloop/vault`. None carry key material, raw config values, or plaintext.
import * as Data from "effect/Data";

/**
 * Invalid vault configuration or caller argument: missing/malformed `MERGELOOP_SECRET_KEY`,
 * wrong key length, unknown scope key, or invalid rotation sweep limit.
 */
export class VaultConfigError extends Data.TaggedError("VaultConfigError")<{
  readonly message: string;
}> {}

/**
 * A low-level cryptographic or encoding operation failed: bad nonce length, encryption failure,
 * WebCrypto key import/digest failure, or non-UTF-8 plaintext.
 */
export class VaultCryptoError extends Data.TaggedError("VaultCryptoError")<{
  readonly message: string;
  readonly name?: string;
}> {}

/**
 * No configured master key could authenticate and decrypt a ciphertext under the expected scope
 * and name: wrong key, rotated-out key, swapped scope/name, or tampered nonce/ciphertext/tag.
 */
export class VaultDecryptError extends Data.TaggedError("VaultDecryptError")<{
  readonly message: string;
  readonly name: string;
}> {}

/** The underlying `SecretRows` storage port failed. */
export class SecretRowsError extends Data.TaggedError("SecretRowsError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Any failure raised by `Vault` or its cryptography and storage port. */
export type VaultError = VaultConfigError | VaultCryptoError | VaultDecryptError | SecretRowsError;
