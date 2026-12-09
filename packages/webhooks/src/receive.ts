// A delivery of GitHub's webhook, from its headers and raw bytes to the status GitHub is answered:
// `receive` in `crates/web/src/webhook.rs`. Its principle holds: a lost delivery costs time, not
// state, as the queue reads the whole repo again now and then.
//
// In order: the size, the secret, the signature over the raw bytes, the JSON's few fields, the
// workspace's records, then the queue's door. Per failure:
//
// - The vault, or WebCrypto, fails: 500, nothing done. GitHub shows it failed; the redelivery
//   sweep sends it again.
// - A record fails to write: 500, after the door is still knocked, as the Rust still wakes. The
//   sweep sends it again, and every record is idempotent.
// - The door fails (the object unreachable, or failing): 503. The marks are lost until the sweep
//   sends the delivery again; the queue still reads everything at its next full read. The Rust's
//   wake could not fail.
// - The door is slow, past `DOOR_TIMEOUT`: 202, as GitHub must be answered within 10 seconds and
//   a slow queue is no failed delivery. The message may or may not have landed: at worst its marks
//   wait for the queue's next full read.
// - The repository is unknown: nothing differs. The door takes any repository.
import { Retention, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { pick } from "./json.ts";
import { SHAPE } from "./payload.ts";
import { type DoorMessage, QueueDoor } from "./QueueDoor.ts";
import { signed } from "./signature.ts";
import { plan, type Record } from "./table.ts";
import { WebhookSecret } from "./WebhookSecret.ts";

/** GitHub's own cap on a delivery. */
export const MAX_BODY_BYTES = 25 * 1024 * 1024;

/** How long the door has to take a message before GitHub is answered without it. */
export const DOOR_TIMEOUT = "3 seconds";

/** Each table's rows one call of `forgetInstallation` deletes. */
export const FORGET_CHUNK = 1000;

/**
 * The most calls of `forgetInstallation` one delivery makes: past them the delivery answers 500,
 * so GitHub shows it failed and the sweep sends it again, to go on where this one stopped.
 */
export const MAX_FORGET_CALLS = 10;

/** What GitHub is answered, and why. */
export type Outcome =
  /** Done: the records written, the queue told. */
  | { readonly _tag: "Heard"; readonly status: 204 }
  /** The records written; the queue did not answer in time. */
  | { readonly _tag: "QueueSlow"; readonly status: 202 }
  | { readonly _tag: "NotJson"; readonly status: 400 }
  /** No signature, a malformed one, a wrong one: all the same. */
  | { readonly _tag: "BadSignature"; readonly status: 401 }
  /** No webhook secret is set: webhooks are off. */
  | { readonly _tag: "NotSetUp"; readonly status: 404 }
  | { readonly _tag: "TooLarge"; readonly status: 413 }
  /** The secret, the HMAC, or a record failed. */
  | { readonly _tag: "Failed"; readonly status: 500; readonly reason: string }
  /** The queue's door failed. */
  | { readonly _tag: "QueueUnavailable"; readonly status: 503 };

/** A delivery's headers: `Headers` has this, case-insensitive. */
export interface HeaderReader {
  readonly get: (name: string) => string | null;
}

const failed = (reason: string): Outcome => ({ _tag: "Failed", status: 500, reason });

/** Writes one record, through its store's contract. */
const write = (
  workspaces: Workspaces["Service"],
  retention: Retention["Service"],
  record: Record,
  now: number,
): Effect.Effect<void, { readonly message: string }> => {
  switch (record.kind) {
    case "hasConfig":
      return workspaces.setHasConfig(record.installationId, record.repo, record.has, now);
    case "rename":
      return workspaces.rename(record.installationId, record.repo, now);
    case "forget":
      return workspaces.forget(record.installationId, record.repoId, now);
    case "forgetInstallation":
      return Effect.gen(function* () {
        for (let call = 0; call < MAX_FORGET_CALLS; call++) {
          const swept = yield* retention.forgetInstallation(
            record.installationId,
            now,
            FORGET_CHUNK,
          );
          if (swept.remaining === 0) return;
        }
        return yield* Effect.fail({
          message: `installation ${record.installationId} has more to forget`,
        });
      });
  }
};

/**
 * Answers one delivery. Never fails: every failure is an outcome, with its status. `now` is read
 * once, here.
 */
export const receive = (
  headers: HeaderReader,
  body: Uint8Array,
): Effect.Effect<Outcome, never, WebhookSecret | QueueDoor | Workspaces | Retention> =>
  Effect.gen(function* () {
    if (body.length > MAX_BODY_BYTES) return { _tag: "TooLarge", status: 413 } as const;
    const secret = yield* Effect.result(WebhookSecret.use((s) => s.get));
    if (Result.isFailure(secret)) return failed(secret.failure.reason);
    if (Option.isNone(secret.success)) return { _tag: "NotSetUp", status: 404 } as const;
    const ok = yield* Effect.result(
      signed(secret.success.value, body, headers.get("x-hub-signature-256") ?? undefined),
    );
    if (Result.isFailure(ok)) return failed(`the HMAC: ${ok.failure.reason}`);
    if (!ok.success) return { _tag: "BadSignature", status: 401 } as const;

    const payload = pick(body, SHAPE);
    if (payload === undefined) return { _tag: "NotJson", status: 400 } as const;
    const event = headers.get("x-github-event") ?? undefined;
    const delivery = headers.get("x-github-delivery") ?? "";
    const now = yield* Clock.currentTimeMillis;
    const { door, records } = plan(event, payload);

    const workspaces = yield* Workspaces;
    const retention = yield* Retention;
    let recordFailure: string | undefined;
    for (const record of records) {
      const r = yield* Effect.result(write(workspaces, retention, record, now));
      if (Result.isFailure(r) && recordFailure === undefined) {
        recordFailure = r.failure.message;
        yield* Effect.logWarning("a webhook's record failed").pipe(
          Effect.annotateLogs({ event, delivery, record: record.kind, error: r.failure.message }),
        );
      }
    }

    let knocked: Outcome = { _tag: "Heard", status: 204 };
    if (Option.isSome(door)) {
      const { target, ...heard } = door.value;
      const message: DoorMessage = {
        delivery,
        repoId: target.repoId,
        repo: target.repo,
        installationId: target.installationId,
        ...heard,
      };
      const sent = yield* QueueDoor.use((d) => d.deliver(message)).pipe(
        Effect.timeoutOption(DOOR_TIMEOUT),
        Effect.result,
      );
      if (Result.isFailure(sent)) {
        yield* Effect.logWarning("the queue's door failed").pipe(
          Effect.annotateLogs({
            event,
            delivery,
            repoId: target.repoId,
            error: sent.failure.reason,
          }),
        );
        knocked = { _tag: "QueueUnavailable", status: 503 };
      } else if (Option.isNone(sent.success)) {
        yield* Effect.logWarning("the queue's door is slow").pipe(
          Effect.annotateLogs({ event, delivery, repoId: target.repoId }),
        );
        knocked = { _tag: "QueueSlow", status: 202 };
      }
    }
    // The queue reads the rest from GitHub, so it hears even when a record failed. The failure
    // still goes back, so the delivery shows as failed on GitHub, to send again.
    return recordFailure === undefined ? knocked : failed("a record failed");
  });
