export { loadMasterKeys, SECRET_KEY_ENV, secretKeyConfig } from "./config.ts";
export {
  aad,
  constantTimeEqual,
  constantTimeEqualStrings,
  decodeStandardBase64,
  deriveKeyId,
  generateNonce,
  hintOf,
  importMasterKey,
  KEY_BYTES,
  type MasterKey,
  type MasterKeyRing,
  NONCE_BYTES,
  type Opened,
  open,
  parseMasterKeys,
  type Sealed,
  seal,
  sealWithNonce,
  TAG_BYTES,
} from "./crypto.ts";
export {
  SecretRowsError,
  VaultConfigError,
  VaultCryptoError,
  VaultDecryptError,
  type VaultError,
} from "./errors.ts";
export {
  ANTHROPIC_API_KEY,
  apiKeySecret,
  CHATGPT_DEVICE_LOGIN,
  CHATGPT_LOGIN,
  GITHUB_APP,
  type Provider,
} from "./names.ts";
export {
  type InMemorySecretRows,
  makeInMemorySecretRows,
  type ReplaceCiphertextParams,
  type SecretRef,
  type SecretRow,
  SecretRows,
  type SecretRowsShape,
  type SecretRowWrite,
  type UnrotatedPage,
} from "./SecretRows.ts";
export { Scope } from "./scope.ts";
export {
  type RotateSweepResult,
  type SecretStatus,
  type UnopenableSecret,
  Vault,
  type VaultShape,
} from "./Vault.ts";
