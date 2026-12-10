// Who a secret belongs to. Ported from `Scope` in `crates/store/src/lib.rs`.
import * as Effect from "effect/Effect";
import { VaultConfigError } from "./errors.ts";

export type Scope =
  | { readonly _tag: "Instance" }
  | { readonly _tag: "Installation"; readonly installationId: number };

const INSTANCE: Scope = { _tag: "Instance" };

/**
 * Serializes a scope into its stored key and AAD prefix (`"instance"` or `"installation:<id>"`),
 * matching Rust's `Scope::key`.
 */
const key = (scope: Scope): string =>
  scope._tag === "Instance" ? "instance" : `installation:${scope.installationId}`;

/**
 * Parses a stored scope key (`"instance"` or `"installation:<u64>"`), matching Rust's
 * `Scope::from_key`.
 */
const fromKey = (raw: string): Effect.Effect<Scope, VaultConfigError> => {
  if (raw === "instance") return Effect.succeed(INSTANCE);
  if (raw.startsWith("installation:")) {
    const rest = raw.slice("installation:".length);
    if (/^\+?[0-9]+$/.test(rest)) {
      const id = Number(rest);
      if (Number.isSafeInteger(id) && id >= 0) {
        return Effect.succeed({ _tag: "Installation", installationId: id });
      }
    }
  }
  return Effect.fail(
    new VaultConfigError({ message: `unknown secret scope ${JSON.stringify(raw)}` }),
  );
};

const installation = (installationId: number): Scope => ({
  _tag: "Installation",
  installationId,
});

export const Scope = {
  instance: INSTANCE,
  installation,
  key,
  fromKey,
} as const;
