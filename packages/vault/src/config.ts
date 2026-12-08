// Master key configuration through Effect's `Config` as a redacted value.
// Mirrors `secret_key()` in `crates/mergepatrol/src/config.rs` and `Vault::new` in
// `crates/store/src/vault.rs`.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { type MasterKeyRing, parseMasterKeys, rustTrim } from "./crypto.ts";
import { VaultConfigError, type VaultCryptoError } from "./errors.ts";

/** Environment / binding name carrying the comma-separated base64 32-byte master keys. */
export const SECRET_KEY_ENV = "MERGELOOP_SECRET_KEY" as const;

const MISSING_KEY_MESSAGE =
  "MERGELOOP_SECRET_KEY is not set: generate one with `openssl rand -base64 32`, and keep it: it decrypts the stored secrets";

/** Redacted Effect `Config` descriptor for `MERGELOOP_SECRET_KEY`. */
export const secretKeyConfig: Config.Config<Redacted.Redacted<string>> =
  Config.Redacted(SECRET_KEY_ENV);

/**
 * Loads `MERGELOOP_SECRET_KEY` from the active `ConfigProvider` as a redacted string, validates it
 * with the same rules and messages as the Rust, and imports the master keys into WebCrypto.
 */
export const loadMasterKeys: Effect.Effect<MasterKeyRing, VaultConfigError | VaultCryptoError> =
  Effect.gen(function* () {
    const raw = yield* Config.option(secretKeyConfig).pipe(
      Effect.mapError(
        () => new VaultConfigError({ message: `failed to read ${SECRET_KEY_ENV} from config` }),
      ),
    );
    if (Option.isNone(raw)) {
      return yield* new VaultConfigError({ message: MISSING_KEY_MESSAGE });
    }
    const text = Redacted.value(raw.value);
    if (rustTrim(text).length === 0) {
      return yield* new VaultConfigError({ message: MISSING_KEY_MESSAGE });
    }
    return yield* parseMasterKeys(raw.value);
  });
