// A fork PR's pin: the heads the queue may merge. The lane's, as the Rust's `label_heads`,
// `entry.heads` and `Unpinned` (queue.rs `fork_pin`), not the membership record's.
//
// Two lifetimes:
//   labeled, labeledAt  The head a `labeled` webhook carried, and when it came: a person queued
//                       that head. Overwritten by each webhook; used up by the join it pins; and
//                       forgotten when the PR leaves, unless it came less than `settle` before the
//                       read that saw it leave (that read may not show the label yet).
//   accepted            The heads it may merge while in the lane: the one it joined at, and the
//                       queue's own pushes. Set afresh by each join, emptied by each drop or leave.
//   waitingSince        Since when it has waited for its pin, this time: emptied by a join, a drop
//                       or a leave, so each wait starts fresh.
// A fork is admitted only at a head a person queued since it last left: a head accepted before a
// drop is not accepted after it, and a force-push back to one is dropped. Without webhooks the pin
// is the head at first sight, as the Rust's. The lane deletes the pin when the PR closes.

import type { Timing } from "./Membership.ts";

export interface ForkPin {
  readonly labeled: string | null;
  readonly labeledAt: number;
  readonly accepted: ReadonlyArray<string>;
  readonly waitingSince: number | null;
}

export const NO_PIN: ForkPin = { labeled: null, labeledAt: 0, accepted: [], waitingSince: null };

export type PinVerdict =
  /** In the lane at a head it may merge. */
  | "keep"
  /** Joins the lane at this head. */
  | "join"
  /** Not yet: the pin has not come, or the pull ref does not show it. */
  | "wait"
  /** Leaves the queue: pushed off its pin, or no pin came in time. */
  | "drop";

/** The `labeled` webhook for the trigger, with the head on its payload, received at `now`. */
export const pinLabeled = (pin: ForkPin, head: string, now: number): ForkPin => ({
  ...pin,
  labeled: head,
  labeledAt: now,
});

/** The queue pushed `head` to the fork itself. */
export const pinPublished = (pin: ForkPin, head: string): ForkPin =>
  pin.accepted.includes(head) ? pin : { ...pin, accepted: [...pin.accepted, head] };

/** The PR left the lane, or a read started at `readAt` showed it not wanted. */
export const pinLeft = (pin: ForkPin, readAt: number, t: Timing): ForkPin => ({
  labeled: pin.labeled !== null && pin.labeledAt + t.settle > readAt ? pin.labeled : null,
  labeledAt: pin.labeledAt,
  accepted: [],
  waitingSince: null,
});

/** The lane's call on a fork wanted in, at the head its pull ref shows. */
export const judgePin = (
  pin: ForkPin,
  at: {
    readonly head: string;
    readonly inLane: boolean;
    readonly webhooks: boolean;
    readonly now: number;
  },
  t: Timing,
): { readonly verdict: PinVerdict; readonly pin: ForkPin } => {
  const drop = { verdict: "drop" as const, pin: { ...pin, accepted: [], waitingSince: null } };
  if (at.inLane) return pin.accepted.includes(at.head) ? { verdict: "keep", pin } : drop;
  const target = pin.labeled ?? (at.webhooks ? null : at.head);
  if (target === at.head) {
    return {
      verdict: "join",
      pin: { ...pin, labeled: null, accepted: [at.head], waitingSince: null },
    };
  }
  const since = pin.waitingSince ?? at.now;
  if (at.now - since < t.pinWait) return { verdict: "wait", pin: { ...pin, waitingSince: since } };
  return drop;
};
