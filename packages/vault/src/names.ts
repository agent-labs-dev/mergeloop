// Well-known secret names in the `secrets` table, matching `crates/store/src/vault.rs`.
// Kept identical to the Rust strings because they are part of the stored AAD.
//
// IMPORTANT: Secret names MUST be compile-time constants chosen by code, never caller/user input.
// The vault's AAD is `"{scope.key()}/{name}"` and `Vault.seal(name, value)` binds `Scope.instance`,
// so AAD does not separate a `secrets`-table row in `Scope.instance` from an external `Vault.seal`
// value under the same `name` (this is the Rust format and cannot change without breaking stored
// data). Keeping `secrets`-table instance names (`github-app`) and external `seal` prefixes
// (`session/<hash>`, `login-code/<hash>`, `consent/<hash>`) disjoint in code prevents cross-context
// ciphertext substitution.

/** Structurally identical to `@mergeloop/core`'s `Provider`. */
export type Provider = "anthropic" | "openai" | "openrouter";

export const ANTHROPIC_API_KEY = "anthropic-api-key" as const;

/** Where a workspace's key for `provider` is kept. */
export const apiKeySecret = (provider: Provider): string => {
  switch (provider) {
    case "anthropic":
      return ANTHROPIC_API_KEY;
    case "openai":
      return "openai-api-key";
    case "openrouter":
      return "openrouter-api-key";
  }
};

/** A workspace's ChatGPT login, as JSON. Codex uses it instead of the OpenAI API key. */
export const CHATGPT_LOGIN = "chatgpt-login" as const;

/** A ChatGPT sign-in the user has yet to finish, as JSON. */
export const CHATGPT_DEVICE_LOGIN = "chatgpt-device-login" as const;

/** The self-hosted GitHub App credentials, as JSON. */
export const GITHUB_APP = "github-app" as const;
