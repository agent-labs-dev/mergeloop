// The model providers a settings route calls out to: Anthropic's and OpenAI's APIs, to check a
// key before it is stored (`check_api_key` of `crates/resolver/src/keys.rs`), and OpenAI's device
// sign-in to a ChatGPT plan (`ChatGptAuth` of `crates/resolver/src/chatgpt.rs`). Neither is ported
// yet: the Worker binds `ModelProviders.notPorted`, under which the three routes that call out
// answer 501 where the Rust would call out, after the checks before it and before any write,
// and tests bind a fake.
import { NotImplemented } from "@mergeloop/api/errors";
import type { Provider } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/** `KeyCheck`: the provider answered, and took the key or said why not. */
export type KeyCheck =
  | { readonly _tag: "Valid" }
  | { readonly _tag: "Invalid"; readonly why: string };

/** The provider could not be asked, or its answer made no sense: the route's 502. */
export class ProviderFailed extends Data.TaggedError("ProviderFailed")<{
  /** As the Rust's `{e:#}` says it, for the user. Never holds the key or a token. */
  readonly message: string;
}> {}

/**
 * `DeviceLogin`, as the vault keeps it, in the Rust's field order: a sign-in the user has yet to
 * finish. `device_auth_id` is secret; the code and the page are shown.
 */
export const DeviceLogin = Schema.Struct({
  device_auth_id: Schema.String,
  user_code: Schema.String,
  verification_url: Schema.String,
  interval_secs: Schema.Number,
  expires_at: Schema.Number,
});
export type DeviceLogin = typeof DeviceLogin.Type;

/** A finished ChatGPT login: its JSON, as the vault keeps it, and its hint, the email or account. */
export interface ChatGptLogin {
  readonly json: Redacted.Redacted<string>;
  readonly hint: string;
}

export class ModelProviders extends Context.Service<
  ModelProviders,
  {
    /** Asks `provider` whether `key` works, with the cheapest call it has. */
    readonly checkApiKey: (
      provider: Provider.Provider,
      key: Redacted.Redacted<string>,
    ) => Effect.Effect<KeyCheck, ProviderFailed | NotImplemented>;
    /** Starts a device sign-in to a ChatGPT plan. */
    readonly startChatGpt: Effect.Effect<DeviceLogin, ProviderFailed | NotImplemented>;
    /** Asks once whether the user entered the code: the login once they have. */
    readonly pollChatGpt: (
      device: DeviceLogin,
    ) => Effect.Effect<Option.Option<ChatGptLogin>, ProviderFailed | NotImplemented>;
  }
>()("@mergeloop/handlers/ModelProviders") {
  /** No provider is called yet: each call is the route's 501. */
  static readonly notPorted: Layer.Layer<ModelProviders> = Layer.succeed(
    ModelProviders,
    ModelProviders.of({
      checkApiKey: () =>
        Effect.fail(new NotImplemented({ message: "Not implemented yet: checking a model key" })),
      startChatGpt: Effect.fail(
        new NotImplemented({ message: "Not implemented yet: the ChatGPT sign-in" }),
      ),
      pollChatGpt: () =>
        Effect.fail(new NotImplemented({ message: "Not implemented yet: the ChatGPT sign-in" })),
    }),
  );
}
