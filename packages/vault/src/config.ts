// Master key configuration through Effect's `Config` as a redacted value.
// Mirrors `secret_key()` in `crates/mergepatrol/src/config.rs` and `Vault::new` in
// `crates/store/src/vault.rs`.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { type MasterKeyRing, parseMasterKeys, rustTrim } from "./crypto.ts";
import { VaultConfigError, type VaultCryptoError } from "./errors.ts";

/**
 * Environment / binding name carrying the comma-separated base64 32-byte master keys:
 * `<current>,<previous>,...`. The first key encrypts new values; all keys decrypt.
 *
 * Key-rotation operator rule:
 * 1. Deploy `<old>,<new>` so every running Worker can decrypt `<new>`, then deploy `<new>,<old>`
 *    so new writes use `<new>`.
 * 2. Run `Vault.rotateSweep` until `done: true` (this covers only the `secrets` table).
 * 3. Keep `<old>` in `MERGELOOP_SECRET_KEY` for at least **65 minutes (3,900 s)** after every
 *    running revision uses `<new>` first and `rotateSweep` reports `done: true`:
 *    the longest OAuth code/consent lifetime (`CONSENT = 300 s` / 5 min in `crates/web/src/oauth.rs`,
 *    vs `LOGIN_CODE = 120 s` / 2 min in `crates/web/src/auth.rs`) plus one session re-check interval
 *    (`RECHECK = 3,600 s` / 1 h in `crates/web/src/auth.rs`), because `Vault.seal` values in the
 *    sessions, login-codes, and consents tables are never visited by `rotateSweep`. Active sessions
 *    re-seal on their hourly re-check (or up to `MAX_STALE = 8 h` during a GitHub outage); idle
 *    sessions (up to `USER_SESSION = 30 d`) sign out once `<old>` is removed.
 */
export const SECRET_KEY_ENV = "MERGELOOP_SECRET_KEY" as const;

const MISSING_KEY_MESSAGE =
  "MERGELOOP_SECRET_KEY is not set: generate one with `openssl rand -base64 32`, and keep it: it decrypts the stored secrets";

/** Redacted Effect `Config` descriptor for `MERGELOOP_SECRET_KEY`. */
export const secretKeyConfig: Config.Config<Redacted.Redacted<string>> =
  Config.Redacted(SECRET_KEY_ENV);

/**
 * Loads `MERGELOOP_SECRET_KEY` from the active `ConfigProvider` as a redacted string, validates it
 * with the same rules and messages as the Rust (rejecting duplicate key ids on purpose), and
 * imports the master keys into WebCrypto.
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
