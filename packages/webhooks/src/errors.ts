// How the webhook's own steps fail. None reaches GitHub as anything but a status code.
import * as Schema from "effect/Schema";

/** The App's webhook secret could not be read: the vault failed, or what it holds is no JSON. */
export class WebhookSecretUnavailable extends Schema.TaggedError<WebhookSecretUnavailable>()(
  "WebhookSecretUnavailable",
  { reason: Schema.String },
) {}

/** WebCrypto failed to compute the HMAC. Says nothing of the secret. */
export class SignatureUnavailable extends Schema.TaggedError<SignatureUnavailable>()(
  "SignatureUnavailable",
  { reason: Schema.String },
) {}

/** The secret is empty: an HMAC under the empty key is one anybody can make. */
export class NoSecret extends Schema.TaggedError<NoSecret>()("NoSecret", {}) {}
