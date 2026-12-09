// A delivery of GitHub's webhook, from its headers and raw bytes to the status GitHub is answered:
// `receive` in `crates/web/src/webhook.rs`. Its principle holds, for the queue and for the
// workspace's records alike: a lost delivery costs time, not state. A delivery marks what it
// changed for the queue to read again, and asks for an installation or a repository to be read
// again; it writes no record itself.
//
// In order: the size, the secret, the signature over the raw bytes, the JSON's few fields, then
// the queue's door and the rereads, side by side. All of it within `BUDGET`, one deadline, so
// GitHub (which waits 10 seconds) is always answered. Success is answered only for work done:
// anything not done answers a 5xx, so GitHub shows the delivery failed and the redelivery sweep
// sends it again, which is harmless, as the door's message and the rereads are both idempotent.
//
// - The vault, or WebCrypto, fails: 500, nothing done.
// - The door fails: 503. Its marks wait for the redelivery; the queue's full read covers them,
//   but not `labeled` or `forkLabeled`, which only the redelivery brings.
// - The rereads fail: 503. The records wait for the redelivery, or the periodic scan.
// - `BUDGET` ends first, wherever: 503. The work in flight is interrupted, and not waited for.
// - The repository is unknown: nothing differs. The door takes any repository.
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { NoSecret } from "./errors.ts";
import { readPayload } from "./payload.ts";
import { type DoorMessage, QueueDoor } from "./QueueDoor.ts";
import { Rereads } from "./Rereads.ts";
import { signed } from "./signature.ts";
import { plan } from "./table.ts";
import { WebhookSecret } from "./WebhookSecret.ts";

/** GitHub's own cap on a delivery. */
export const MAX_BODY_BYTES = 25 * 1024 * 1024;

/**
 * The whole of `receive`, from the secret to the door: half of the 10 seconds GitHub waits, for
 * the Worker's own start and the answer's way back.
 */
export const BUDGET = "5 seconds";

/** What GitHub is answered, and why. */
export type Outcome =
  /** Done: the queue told, the rereads asked for. */
  | { readonly _tag: "Heard"; readonly status: 204 }
  | { readonly _tag: "NotJson"; readonly status: 400 }
  /** No signature, a malformed one, a wrong one: all the same. */
  | { readonly _tag: "BadSignature"; readonly status: 401 }
  /** No webhook secret is set, or an empty one: webhooks are off. */
  | { readonly _tag: "NotSetUp"; readonly status: 404 }
  | { readonly _tag: "TooLarge"; readonly status: 413 }
  /** The secret could not be read, or the HMAC not computed. */
  | { readonly _tag: "Failed"; readonly status: 500; readonly reason: string }
  /** Not done: the door or the rereads failed, or `BUDGET` ended. */
  | {
      readonly _tag: "Unavailable";
      readonly status: 503;
      readonly what: "queue" | "rereads" | "budget";
    };

/** A delivery's headers: `Headers` has this, case-insensitive. */
export interface HeaderReader {
  readonly get: (name: string) => string | null;
}

const failed = (reason: string): Outcome => ({ _tag: "Failed", status: 500, reason });
const unavailable = (what: "queue" | "rereads" | "budget"): Outcome => ({
  _tag: "Unavailable",
  status: 503,
  what,
});

/** Everything after the size check, without a deadline. */
const handle = (
  headers: HeaderReader,
  body: Uint8Array,
): Effect.Effect<Outcome, never, WebhookSecret | QueueDoor | Rereads> =>
  Effect.gen(function* () {
    const secret = yield* Effect.result(WebhookSecret.use((s) => s.get));
    if (Result.isFailure(secret)) return failed(secret.failure.reason);
    if (Option.isNone(secret.success)) return { _tag: "NotSetUp", status: 404 } as const;
    const ok = yield* Effect.result(
      signed(secret.success.value, body, headers.get("x-hub-signature-256") ?? undefined),
    );
    if (Result.isFailure(ok)) {
      return ok.failure instanceof NoSecret
        ? ({ _tag: "NotSetUp", status: 404 } as const)
        : failed(`the HMAC: ${ok.failure.reason}`);
    }
    if (!ok.success) return { _tag: "BadSignature", status: 401 } as const;

    const payload = readPayload(body);
    if (payload === undefined) return { _tag: "NotJson", status: 400 } as const;
    const event = headers.get("x-github-event") ?? undefined;
    const delivery = headers.get("x-github-delivery") ?? "";
    const { door, rereads } = plan(event, payload);

    const asked = rereads.length === 0 ? Effect.void : Rereads.use((r) => r.ask(rereads));
    const knocked = Option.match(door, {
      onNone: () => Effect.void,
      onSome: ({ target, ...heard }) => {
        const message: DoorMessage = {
          delivery,
          repoId: target.repoId,
          repo: target.repo,
          installationId: target.installationId,
          ...heard,
        };
        return QueueDoor.use((d) => d.deliver(message));
      },
    });
    const [a, k] = yield* Effect.all([Effect.result(asked), Effect.result(knocked)], {
      concurrency: 2,
    });
    if (Result.isFailure(k)) {
      yield* Effect.logWarning("the queue's door failed").pipe(
        Effect.annotateLogs({ event, delivery, error: k.failure.reason }),
      );
      return unavailable("queue");
    }
    if (Result.isFailure(a)) {
      yield* Effect.logWarning("the rereads failed").pipe(
        Effect.annotateLogs({ event, delivery, error: a.failure.reason }),
      );
      return unavailable("rereads");
    }
    return { _tag: "Heard", status: 204 } as const;
  });

/**
 * Answers one delivery, within `BUDGET`. Never fails: every failure is an outcome, with its
 * status. The work runs on a fiber of its own, so a dependency that will not stop (a promise
 * that ignores its interruption) cannot hold the answer past the deadline.
 */
export const receive = (
  headers: HeaderReader,
  body: Uint8Array,
): Effect.Effect<Outcome, never, WebhookSecret | QueueDoor | Rereads> =>
  Effect.gen(function* () {
    if (body.length > MAX_BODY_BYTES) return { _tag: "TooLarge", status: 413 } as const;
    const work = yield* Effect.forkDetach(handle(headers, body));
    const outcome = yield* Fiber.join(work).pipe(Effect.timeoutOption(BUDGET));
    if (Option.isSome(outcome)) return outcome.value;
    yield* Effect.forkDetach(Fiber.interrupt(work));
    yield* Effect.logWarning("a delivery ran out of time").pipe(
      Effect.annotateLogs({ budget: BUDGET }),
    );
    return unavailable("budget");
  });
