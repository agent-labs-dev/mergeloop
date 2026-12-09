// What the tests share: deliveries as GitHub sends them, signed; the workspace's stores on the
// in-memory SQLite their own tests use; the recording door.
import { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { Services } from "../../workspace/test/support.ts";
import { recordingDoor } from "../src/QueueDoor.ts";
import { receive } from "../src/receive.ts";
import { sign } from "../src/signature.ts";
import { WebhookSecret } from "../src/WebhookSecret.ts";

export const SECRET = "hush";

export const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

export const repo = (s: string): RepoName => Option.getOrThrow(RepoName.parse(s));

/** Headers of a delivery of `event`, signed as `signature` says. */
export const headers = (
  event: string | undefined,
  signature: string | undefined,
  delivery = "d-1",
): Headers => {
  const h = new Headers({ "x-github-delivery": delivery });
  if (event !== undefined) h.set("x-github-event", event);
  if (signature !== undefined) h.set("x-hub-signature-256", signature);
  return h;
};

/** The world a delivery lands in: the workspace's stores, a secret, the recording door. */
export const world = (secret: Option.Option<string> = Option.some(SECRET)) => {
  const door = recordingDoor();
  const layer = Layer.mergeAll(Services, door.layer, WebhookSecret.layerOf(secret));
  return { door, layer };
};

/** Delivers `body` as `event`, signed with `secret`. */
export const deliver = (event: string | undefined, body: string | Uint8Array, secret = SECRET) =>
  Effect.gen(function* () {
    const raw = typeof body === "string" ? bytes(body) : body;
    const signature = yield* sign(Redacted.make(secret), raw);
    return yield* receive(headers(event, signature), raw);
  });

/** The installation 7 and repository 42, `o/r`, as deliveries name them. */
export const BASE =
  '"installation":{"id":7},"repository":{"id":42,"full_name":"o/r","default_branch":"main"}';
