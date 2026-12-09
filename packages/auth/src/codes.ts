// The one-time code an MCP client trades for its session: `login_code` and `redeem` of
// `crates/web/src/auth.rs`.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { LOGIN_CODE } from "./constants.ts";
import { hash, pkceChallenge, randomToken, secretsEqual } from "./crypto.ts";
import type { Deps } from "./deps.ts";
import { type AuthInternal, type AuthLimited, internal } from "./errors.ts";
import { codeSecret } from "./sessions.ts";

/** Seals the session `token` under a new one-time code for the client with `challenge`. */
export const loginCode = (
  d: Deps,
  token: Redacted.Redacted<string>,
  challenge: string,
  now: number,
): Effect.Effect<Redacted.Redacted<string>, AuthInternal | AuthLimited> =>
  Effect.gen(function* () {
    const code = randomToken(32);
    const codeHash = yield* hash(code);
    const sealed = yield* d.vault.seal(codeSecret(codeHash), token).pipe(Effect.mapError(internal));
    yield* d.sessions
      .createLoginCode(codeHash, {
        tokenHash: yield* hash(Redacted.value(token)),
        challenge,
        token: sealed,
        expiresAt: now + LOGIN_CODE,
      })
      .pipe(Effect.mapError(internal));
    return Redacted.make(code, { label: "login-code" });
  });

/**
 * The session token a one-time code holds, for the client with its PKCE verifier. `None` for a
 * code that expired or was used, or a verifier not the client's: whoever has the code is then
 * not the client that asked, and the session it would hand over ends.
 */
export const redeem = (
  d: Deps,
  code: string,
  verifier: string,
  now: number,
): Effect.Effect<Option.Option<Redacted.Redacted<string>>, AuthInternal | AuthLimited> =>
  Effect.gen(function* () {
    const codeHash = yield* hash(code);
    const taken = yield* d.sessions.takeLoginCode(codeHash, now).pipe(Effect.mapError(internal));
    if (taken._tag !== "Taken") return Option.none();
    // Both 43 characters, as `authorize` lets no other challenge in; compared as digests all the
    // same, as every secret is.
    if (!(yield* secretsEqual(yield* pkceChallenge(verifier), taken.value.challenge))) {
      yield* d.sessions.delete(taken.value.tokenHash).pipe(Effect.mapError(internal));
      return Option.none();
    }
    const opened = yield* d.vault
      .open(codeSecret(codeHash), taken.value.token)
      .pipe(Effect.mapError(internal));
    return Option.some(opened.value);
  });
