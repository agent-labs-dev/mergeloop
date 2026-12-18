// What the runner sends when an attempt's result is told: who asked and which attempt, nothing
// else. The delivery itself is read by the requester (`JobRunner.result`), never sent: a message
// only names it.
//
// What the far side does with a message: it reads the result by its asker and attempt, takes it,
// and acks it (`JobRunner.ack`); that ack is the only word the runner has that it was taken. A
// result told `Gone` (acked or purged since) is dropped, unacked: nothing is left to take. One
// told `None`, or a read that failed (`JobRunner.DeliveryUnreadable`), is left unacked too. Until
// the ack, the runner sends the message again, on its backoff, until its telling time ends
// (`R.NOTIFY_FOR_MS`); a send that fails is tried again the same.
import type * as J from "./job.ts";
import type * as R from "./runner.ts";

/** Who a job is: the parts of its request the runner's key is made of. */
export type Who = Pick<J.Request, "requesterTag" | "installationId" | "repoId" | "requesterId">;

/** The message that an attempt's result is told. */
export interface Message {
  readonly who: Who;
  readonly attempt: number;
}

/** The message for the record's attempt. */
export const messageOf = (job: R.Job): Message => ({
  who: {
    requesterTag: job.request.requesterTag,
    installationId: job.request.installationId,
    repoId: job.request.repoId,
    requesterId: job.request.requesterId,
  },
  attempt: job.attempt,
});

/** The message as sent: JSON of exactly its fields, in one order. */
export const encode = (m: Message): string =>
  JSON.stringify({
    who: {
      requesterTag: m.who.requesterTag,
      installationId: m.who.installationId,
      repoId: m.who.repoId,
      requesterId: m.who.requesterId,
    },
    attempt: m.attempt,
  });

const exactly = (o: unknown, keys: ReadonlyArray<string>): o is Record<string, unknown> =>
  typeof o === "object" &&
  o !== null &&
  !Array.isArray(o) &&
  Object.keys(o).length === keys.length &&
  keys.every((k) => Object.hasOwn(o, k));

const whole = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 1;

/** A message read back: exactly its fields, of their kinds; else none. */
export const decode = (text: string): Message | undefined => {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!exactly(o, ["who", "attempt"]) || !whole(o.attempt)) return undefined;
  const w = o.who;
  if (!exactly(w, ["requesterTag", "installationId", "repoId", "requesterId"])) return undefined;
  if (typeof w.requesterTag !== "string" || typeof w.requesterId !== "string") return undefined;
  if (!whole(w.installationId) || !whole(w.repoId)) return undefined;
  return {
    who: {
      requesterTag: w.requesterTag,
      installationId: w.installationId,
      repoId: w.repoId,
      requesterId: w.requesterId,
    },
    attempt: o.attempt,
  };
};
