// The App's webhook secret: `webhook_secret` of the App's credentials, which the vault keeps as
// JSON under `GITHUB_APP` (`app_credentials` in `crates/mergepatrol/src/queue.rs`). Only that
// field is read; the rest of the credentials never leave the vault's answer.
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { WebhookSecretUnavailable } from "./errors.ts";

interface Credentials {
  readonly webhook_secret?: string | null | undefined;
}

/** The credentials, as far as the webhook reads them: serde's `Option<String>`, absent as `null`. */
const Credentials: Schema.Codec<Credentials, Credentials> = Schema.Struct({
  webhook_secret: Schema.optional(Schema.NullOr(Schema.String)),
});

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Credentials));

/**
 * The secret a credentials JSON holds. An empty one is none: GitHub signs nothing without a
 * secret, and an HMAC under the empty key is one anybody can make. The Rust takes it as a secret;
 * this differs on purpose.
 */
export const secretOf = (
  json: string,
): Option.Option<Redacted.Redacted<string>> | WebhookSecretUnavailable => {
  const creds = decode(json);
  if (Option.isNone(creds)) {
    return new WebhookSecretUnavailable({ reason: "the App's credentials are not its JSON" });
  }
  const s = creds.value.webhook_secret;
  return typeof s === "string" && s !== ""
    ? Option.some(Redacted.make(s, { label: "webhook-secret" }))
    : Option.none();
};

export class WebhookSecret extends Context.Service<
  WebhookSecret,
  {
    /** `None`: webhooks are not set up. */
    readonly get: Effect.Effect<Option.Option<Redacted.Redacted<string>>, WebhookSecretUnavailable>;
  }
>()("@mergeloop/webhooks/WebhookSecret") {
  /** From the vault, read each call: a secret changed in the dashboard takes at once. */
  static readonly layerVault: Layer.Layer<WebhookSecret, never, Vault> = Layer.effect(
    WebhookSecret,
    Effect.gen(function* () {
      const vault = yield* Vault;
      return WebhookSecret.of({
        get: vault.get(Scope.instance, GITHUB_APP).pipe(
          // The vault's errors name the secret, never its value; their tag is enough.
          Effect.mapError((e) => new WebhookSecretUnavailable({ reason: `the vault: ${e._tag}` })),
          Effect.flatMap((read) => {
            if (Option.isNone(read)) return Effect.succeed(Option.none());
            const s = secretOf(Redacted.value(read.value.value));
            return s instanceof WebhookSecretUnavailable ? Effect.fail(s) : Effect.succeed(s);
          }),
        ),
      });
    }),
  );

  /** A fixed secret, or none, as a test or a deployment that holds it elsewhere gives it. */
  static readonly layerOf = (secret: Option.Option<string>): Layer.Layer<WebhookSecret> =>
    Layer.succeed(
      WebhookSecret,
      WebhookSecret.of({
        get: Effect.succeed(
          Option.flatMap(secret, (s) =>
            s === "" ? Option.none() : Option.some(Redacted.make(s, { label: "webhook-secret" })),
          ),
        ),
      }),
    );
}
