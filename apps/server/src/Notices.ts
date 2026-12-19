// The Api's consumer of the runners' notices (`JobResults`): each notice says a job of one
// repository ended (`Sender.Message`: who and which attempt, under 1 KB). The Api only forwards
// it, as its text, to that repository's object, which reads the result through the requester's
// consumer, takes it into the queue and acks it to the runner (`RepoQueue`'s `jobNotice`).
//
// - A notice the object took, left for the runner to tell again, found gone, dropped as not its
//   own, or met with no runners bound there ("off"): acked. The runner tells a job's end again
//   until its requester acks it, for a day (`Runner.NOTIFY_FOR_MS`), so nothing is lost by acking
//   a notice the object did not take. The switch off, a notice is still taken while the runners
//   are bound: the switch stops new starts, not the jobs started.
// - A notice that does not decode: acked, and logged. It never will.
// - The object not reached, or its take failed: retried, logged with the failure's tag alone, on
//   the queue's own retries (`NOTICE_RETRIES`, `NOTICE_RETRY_DELAY`). Past them the platform drops
//   it, with no dead-letter queue: the runner's next telling of the same end is the retry that
//   outlasts an outage.
import { Sender } from "@mergeloop/sandbox";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { RepoQueues } from "./RepoQueues.ts";

/** How often the queue gives one notice to the consumer before it drops it. */
export const NOTICE_RETRIES = 5;
/** How long the queue waits before it gives a failed notice again. */
export const NOTICE_RETRY_DELAY = Duration.seconds(60);

/** The tag of a failure, as code names it: never its message, which may carry what a user wrote. */
export const tagOf = (e: unknown): string => {
  const tag = typeof e === "object" && e !== null ? (e as { _tag?: unknown })._tag : undefined;
  return typeof tag === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(tag) ? tag : "untagged";
};

/** The tag of what failed in `cause`: its first failure's, else that it died or was interrupted. */
export const failureTagOf = (cause: Cause.Cause<unknown>): string => {
  const e = Cause.findErrorOption(cause);
  if (e._tag === "Some") return tagOf(e.value);
  return Cause.hasDies(cause) ? "defect" : "interrupted";
};

/** A notice, as the platform hands one over: its body, and its ack or retry. */
export interface Notice {
  readonly body: unknown;
  readonly ack: () => void;
  readonly retry: () => void;
}

/** One notice handed to its repository's object, then acked or retried as above. */
export const onNotice = (queues: RepoQueues["Service"]) => (notice: Notice) =>
  Effect.gen(function* () {
    const text = typeof notice.body === "string" ? notice.body : undefined;
    const message = text === undefined ? undefined : Sender.decode(text);
    if (text === undefined || message === undefined) {
      yield* Effect.logWarning("a runner's notice that does not decode: dropped");
      return notice.ack();
    }
    const taken = yield* Effect.result(queues.notice(message.who.repoId, text));
    if (taken._tag === "Failure") {
      yield* Effect.logWarning("a runner's notice not taken: retried").pipe(
        Effect.annotateLogs({
          repoId: message.who.repoId,
          attempt: message.attempt,
          failure: tagOf(taken.failure),
        }),
      );
      return notice.retry();
    }
    if (taken.success !== "acked")
      yield* Effect.logInfo(`a runner's notice ${taken.success}`).pipe(
        Effect.annotateLogs({ repoId: message.who.repoId, attempt: message.attempt }),
      );
    return notice.ack();
  });
