// The runner's `deliver` port (`JobRunner.ts`): the message that an attempt's result is told
// (`sender.ts`), put on the queue the requesters' consumer reads.
//
// What it answers, and why: the queue took it, `Did`. Any failure is `Unknown`, never `DidNot`: a
// send whose answer was lost may have put the message on the queue. The runner then sends it again;
// the second message is the first's bytes (who asked and which attempt), so the consumer reads the
// same result, and one already taken is `Gone`, dropped. Until the requester's ack the runner sends
// it again on its backoff in any case, so a message the queue lost is sent again too.
import * as Effect from "effect/Effect";
import * as JR from "./JobRunner.ts";
import * as S from "./sender.ts";

/**
 * The queue's producer, as the runner sends on it: the message's text, as text, so the consumer
 * reads the one encoding (`S.encode`) and not that text encoded again as JSON.
 */
export interface Queue<R = never> {
  readonly send: (
    body: string,
    options: { readonly contentType: "text" },
  ) => Effect.Effect<void, unknown, R>;
}

/** The runner's `deliver` port over `queue`. */
export const make =
  (queue: Queue): JR.Ports["deliver"] =>
  (message) =>
    Effect.catchCause(
      Effect.as(
        Effect.suspend(() => queue.send(S.encode(message), { contentType: "text" })),
        JR.Did(),
      ),
      () => Effect.succeed(JR.Unknown),
    );
