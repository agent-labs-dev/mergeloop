// What the tests share: deliveries as GitHub sends them, signed; the recording door and rereads.
import { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { recordingDoor } from "../src/QueueDoor.ts";
import { recordingRereads } from "../src/Rereads.ts";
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

/** The world a delivery lands in: a secret, the recording door and rereads. */
export const world = (secret: Option.Option<string> = Option.some(SECRET)) => {
  const door = recordingDoor();
  const rereads = recordingRereads();
  const layer = Layer.mergeAll(door.layer, rereads.layer, WebhookSecret.layerOf(secret));
  return { door, rereads, layer };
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
