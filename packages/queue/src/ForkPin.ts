// A fork PR's pin: the heads the queue may merge. The lane's, as the Rust's `label_heads`,
// `entry.heads` and `Unpinned` (queue.rs `fork_pin`), not the membership record's. The lane keeps
// one per labeled fork PR and forgets it when the PR leaves its labeled set.

import type { Timing } from "./Membership.ts";

export interface ForkPin {
  /** The head the `labeled` webhook carried: kept whatever came first, record or not. */
  readonly labeled: string | null;
  /** The heads it may merge: the one it joined at, and the queue's own pushes. */
  readonly accepted: ReadonlyArray<string>;
  /** Since when it has waited for a pin. */
  readonly waitingSince: number | null;
}

export const NO_PIN: ForkPin = { labeled: null, accepted: [], waitingSince: null };

export type PinVerdict =
  /** In the lane at a head it may merge. */
  | "keep"
  /** Joins the lane at this head. */
  | "join"
  /** Not yet: the pin has not come, or the pull ref does not show it. */
  | "wait"
  /** Leaves the queue: pushed off its pin, or no pin came in time. */
  | "drop";

/** The `labeled` webhook for the trigger, with the head on its payload. */
export const pinLabeled = (pin: ForkPin, head: string): ForkPin => ({ ...pin, labeled: head });

/** The queue pushed `head` to the fork itself. */
export const pinPublished = (pin: ForkPin, head: string): ForkPin =>
  pin.accepted.includes(head) ? pin : { ...pin, accepted: [...pin.accepted, head] };

/**
 * The lane's call on a fork wanted in, at the head its pull ref shows. Without webhooks the pin
 * is the head at first sight, as the Rust's.
 */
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
  if (at.inLane) return { verdict: pin.accepted.includes(at.head) ? "keep" : "drop", pin };
  const target = pin.labeled ?? (at.webhooks ? null : at.head);
  if (target === at.head) {
    return { verdict: "join", pin: { ...pinPublished(pin, at.head), waitingSince: null } };
  }
  const since = pin.waitingSince ?? at.now;
  if (at.now - since < t.pinWait) return { verdict: "wait", pin: { ...pin, waitingSince: since } };
  return { verdict: "drop", pin: { ...pin, waitingSince: null } };
};
