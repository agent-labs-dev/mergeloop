// A runner's message that a result is told, made a taken result: the requester's far side of the
// runner's sender (`Sender` of `@mergeloop/sandbox`), pure of any platform. One queue carries every
// requester's messages; whatever receives them (the Worker's queue consumer) calls `dispatch` with
// each text, and acks or retries the platform's message as it answers.
//
// The message only names who asked and the attempt. It is read strictly (`Sender.decode`): one that
// does not decode is dropped. It is handed to the requester whose front is bound to the tag it
// names, and to no other; a tag no requester has is dropped. That requester's `consume` drops one
// naming a job it never asked for (another installation's or repository's, or an id it does not
// make) unacked, and changes nothing: the runner is not asked. Otherwise the result is read through
// its own front (`RunnerPort.result`), which reaches that requester's jobs alone:
//
// - `Delivered`: handed to the adapter as a pushed delivery was (`delivered`: the loop's rules
//   decide what it means), and only once it answers "ack", acked. A hand-over that fails, or one
//   left for later ("leave"), is not acked: the runner tells it again.
// - `Gone`: no longer kept (acked and purged, or replaced by a later attempt). Dropped, unacked:
//   nothing is left to take. A queue job still waiting on it is not left waiting for ever: the
//   queue's own deadline for the job (`JOB_WAIT_MS`) ends the wait and runs it again, as the
//   Rust's ran a job whose result was lost again, as an error outside the PR.
// - `None`: not told yet, or not this runner's. Left unacked.
// - A read that fails (`JobRunner.DeliveryUnreadable`, or the runner unreachable): the failure is the caller's,
//   to try again; nothing is acked.
//
// Taking a result twice changes nothing, by the adapter's own record, not by luck: what the job
// told is recorded once per attempt's key, its spend written once per attempt, and the queue told
// only while its queue job is open and this attempt is the one it waits for (`awaited`). A copy of
// the message after the ack, one out of order with a later attempt's, or one for a queue job that
// has ended, is taken as changing nothing, and acked again.
import { Front, type JobRunner, Sender } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import type { Delivered, RunnerPort, RunnerUnavailable, Taken, Who } from "./contract.ts";

/**
 * A requester's take of a delivery of its own that changes nothing, saying why: "ack", for the
 * consumer to ack, as nothing is left to take of it. Both requesters drop by this one rule.
 */
export const dropped = (d: Delivered, why: string): Effect.Effect<"ack"> =>
  Effect.as(
    Effect.logInfo(`a delivery of ${d.who.requesterId}, attempt ${d.attempt}, dropped: ${why}`),
    "ack" as const,
  );

/** What became of a message. */
export type Consumed =
  /** Taken, and acked. */
  | "acked"
  /** Left unacked, for the runner to tell again: not told yet, or not yet taken. */
  | "left"
  /** Dropped unacked: it does not decode, or names a job no requester here started. */
  | "dropped"
  /** The result is no longer kept: dropped unacked. */
  | "gone";

/** How a message's take fails: the runner not reached, its delivery not read whole, or the take's own. */
export type ConsumeError = RunnerUnavailable | JobRunner.DeliveryUnreadable | unknown;

/** One requester's take of the runner's messages: the tag of its front, and its `consume`. */
export interface Consumer {
  readonly tag: string;
  readonly consume: (message: Sender.Message) => Effect.Effect<Consumed, ConsumeError>;
}

export interface ConsumerDeps {
  /** The requester's front: its tag, and the result and ack of its own jobs. */
  readonly runner: Pick<RunnerPort, "tag" | "result" | "ack">;
  /** The adapter's take of a delivered attempt (`adapter.delivered`). */
  readonly delivered: (d: Delivered) => Effect.Effect<Taken, unknown>;
  /** Whether `who` can be a job this adapter asked for (`adapter.started`). */
  readonly started: (who: Who) => boolean;
}

/** The requester's consumer: each message read through its front, handed over, acked once taken. */
export const consumer = (d: ConsumerDeps): Consumer => ({
  tag: d.runner.tag,
  consume: ({ who, attempt }) =>
    Effect.gen(function* () {
      if (who.requesterTag !== d.runner.tag || !d.started(who)) return "dropped" as const;
      const job = Front.jobOf(who);
      const told = yield* d.runner.result(job, attempt);
      switch (told._tag) {
        case "None":
          return "left" as const;
        case "Gone":
          return "gone" as const;
        case "Delivered": {
          if ((yield* d.delivered(told.delivered)) === "leave") return "left" as const;
          yield* d.runner.ack(job, attempt);
          return "acked" as const;
        }
      }
    }),
});

/**
 * The message `text`, read and handed to the consumer of the requester it names, by its tag; one
 * that does not decode, or names a tag no consumer has, is dropped. The consumers run in the repo's
 * object: the Worker only forwards each message there, by the repository its `who` names.
 */
export const dispatch = (consumers: ReadonlyArray<Consumer>) => {
  const byTag = new Map<string, Consumer>();
  for (const c of consumers) {
    if (byTag.has(c.tag)) throw new Error(`two consumers of the requester ${c.tag}`);
    byTag.set(c.tag, c);
  }
  return (text: string): Effect.Effect<Consumed, ConsumeError> => {
    const message = Sender.decode(text);
    const to = message === undefined ? undefined : byTag.get(message.who.requesterTag);
    return message === undefined || to === undefined
      ? Effect.succeed("dropped" as const)
      : to.consume(message);
  };
};
