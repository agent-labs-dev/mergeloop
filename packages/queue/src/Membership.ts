// Membership: whether a PR is in the queue, and the label writes that make GitHub say so. Pure,
// not wired in.
//
// DESIGN. GitHub's labels are the truth about who asked for what, read fresh. The record keeps
// only what a fresh read cannot say:
//
//   failedAt          The head whose checks failed. GitHub has no retry mark; a person taking
//                     `failed` off (both labels read off) ends it.
//   decision.at       When the queue decided. A read, ref read or verdict started before it, or
//                     in the same instant (a step reads first, W1), is older than it (H2b, H2).
//   decision.head     The head a re-queue is for. A push before the re-queue lands takes it back.
//   decision.labels   Each label the decision writes: its value, and when its own write was
//                     answered (`landedAt`, null while pending). GitHub cannot tell the queue's
//                     write from a person's, nor a replica from the primary: until a read started
//                     `settle` after the answer, the decided value stands; after it, the read alone.
//   decision.attempts Refusals in a row, for the backoff: GitHub keeps no count.
//   decision.nextAt   No write before then: a backoff, a rate limit, or `settle` after a lost answer.
//   decision.told     What was said for this decision: said once, whatever the retries.
//
// v2 kept, and this drops: `why`/`seen` (a mirror of GitHub's labels: a fresh read is the mirror,
// and it cannot go stale), `asOf`, `decidedAt`, `changedAt`, `wroteAt`, `readUpdatedAt`,
// `hookUpdatedAt`, `knownAt` (ordering reads by GitHub's one-second `updatedAt`, which reads no
// longer carry), `head`/`headAt` (the ref head is passed in by the caller), `fork`/`pin`/
// `unpinnedSince` (the lane's, ForkPin.ts), `said`/`warned` (now `told`), and the labeled/unlabeled
// events (webhooks only wake the DO and pin forks). What each removal reopens:
//   - No `asOf`: a read older than one already applied is applied anyway. Membership is a function
//     of the newest read, so the store must apply a step's reads in the order they started (W1).
//   - No ordering by `updatedAt`: a replica lagging more than `settle` past the queue's answer is
//     taken as GitHub for that one read; the next read heals membership. The retry mark survives
//     it unless the stale read shows both labels off, which no state between an ejection's two
//     writes does (failed is written first).
//   - No record on a merged PR: a read of it, started before the merge and applied after the read
//     that saw the merge, would say "in" (W1 forbids it).
//   - No labeled/unlabeled membership: a person's change counts one read later, not at the webhook.
//
// The store's API must make three things impossible; not implemented here, the types to do it:
//   1. Writing `trigger` or `failed` outside the membership writer. `Write` values come only from
//      `writes()`; the GitHub adapter's label methods take a `MembershipWrite` brand that only the
//      writer can mint, and `Outbox.Op` loses its raw `removeLabel` for those two labels.
//   2. Applying a read out of order or across steps (H1a, H1c, NEW-9). `Observed` carries a step
//      token minted by `Queue.ts`'s serial step; the store refuses a token from an earlier step and
//      applies a step's reads sorted by `readAt`, before any decision or write of that step.
//   3. Reading membership any other way. `MembershipRecord` is opaque outside this file and the
//      store (`applyMembership(pr, event)`); callers get `inQueue`, `writes`, `nextWriteAt`,
//      `settlesAt`, `awaitsChecks`, `prunable` only, so no `hasLabel(trigger)` and no field read.
//
// Wiring requirements the module rests on: W1 above; W2 prune at the end of a step; W3 the head
// passed to `awaitsChecks`/`checksPassed`/`headRead` is the git ref's, with the time its read
// started; W4 per PR, one membership write in flight, sent in the order `writes()` gives, and
// after a lost answer the next waits for `nextWriteAt`; W5 arm the next wakeup at the earliest of
// `nextWriteAt` and `settlesAt`.

export type Role = "trigger" | "failed";
export const ROLES: ReadonlyArray<Role> = ["trigger", "failed"];

export interface Labels {
  readonly trigger: boolean;
  readonly failed: boolean;
}

/** One read of a PR, as GitHub answered it. */
export interface Observed {
  readonly labels: Labels;
  readonly state: "open" | "closed" | "merged";
  readonly base: string;
  readonly fork: boolean;
  /** When the read started, by the DO's clock. */
  readonly readAt: number;
}

/** A label the queue decided, and when its own write of it was answered. */
interface Intent {
  readonly value: boolean;
  readonly landedAt: number | null;
}

interface Decision {
  readonly at: number;
  readonly head: string | null;
  readonly labels: Partial<Record<Role, Intent>>;
  readonly attempts: number;
  readonly nextAt: number;
  readonly told: ReadonlyArray<Say>;
}

export interface MembershipRecord {
  readonly failedAt: string | null;
  readonly decision: Decision | null;
}

export type MembershipEvent =
  /** A read of the PR. Only the store's step applies it, in the order reads started (W1). */
  | { readonly kind: "observed"; readonly observed: Observed }
  /** The git ref's head, read at `readAt`. */
  | { readonly kind: "headRead"; readonly head: string; readonly readAt: number }
  /** The queue ejected it: for its checks at `checksFailedAt`, or for anything else (null). */
  | { readonly kind: "ejected"; readonly checksFailedAt: string | null }
  /** The lane let it go: a stack layer whose sibling left, or a fork off its pin. */
  | { readonly kind: "dropped" }
  /** The lane took it in as a stack layer. */
  | { readonly kind: "joined" }
  /** The re-queue pass: checks passed on `head`, its ref read at `readAt`, on the read `observed`. */
  | {
      readonly kind: "checksPassed";
      readonly head: string;
      readonly readAt: number;
      readonly observed: Observed;
    }
  /** GitHub's answer to a label write. */
  | { readonly kind: "written"; readonly role: Role; readonly value: boolean }
  | { readonly kind: "refused"; readonly role: Role; readonly value: boolean }
  /** No answer: the write may or may not have landed. */
  | { readonly kind: "lost"; readonly role: Role; readonly value: boolean }
  | { readonly kind: "limited"; readonly until: number };

export type Say =
  /** Queued again, once GitHub shows it. */
  | "requeued"
  /** GitHub keeps refusing the labels the queue decided. */
  | "refused";

export interface Write {
  readonly role: Role;
  readonly value: boolean;
}

export interface Next {
  readonly record: MembershipRecord | null;
  readonly say: ReadonlyArray<Say>;
}

export interface Timing {
  /** How long after a write's answer a read may still show what was before it. */
  readonly settle: number;
  /** The first retry after a refusal, doubling to `ceiling`. */
  readonly firstBackoff: number;
  readonly ceiling: number;
  /** After this many refusals in a row, the PR is told, once a decision. */
  readonly warnAfter: number;
  /** How long a fork waits for its pin before it leaves (ForkPin.ts): the Rust's. */
  readonly pinWait: number;
}

export const TIMING: Timing = {
  settle: 10_000,
  firstBackoff: 60_000,
  ceiling: 3_600_000,
  warnAfter: 3,
  pinWait: 300_000,
};

export const backoff = (attempts: number, t: Timing = TIMING): number =>
  Math.min(t.firstBackoff * 2 ** Math.max(0, attempts - 1), t.ceiling);

/** Refusals past which more change nothing: the backoff at its ceiling, the warning given. */
const attemptsCap = (t: Timing): number => {
  let n = 1;
  while (backoff(n, t) < t.ceiling) n += 1;
  return Math.max(n, t.warnAfter);
};

const pending = (d: Decision): boolean => ROLES.some((role) => d.labels[role]?.landedAt === null);

/**
 * Whether the decision takes the PR in: it is in only once every write of it is answered. Every
 * admission writes the trigger on and failed off, and no other decision writes either, so what
 * is left of it after the trigger is released still says so.
 */
const admits = (d: Decision | null): d is Decision =>
  d?.labels.trigger?.value === true || d?.labels.failed?.value === false;

/** The decided value of `role` a read started at `readAt` cannot overturn, if any. */
const held = (d: Decision | null, role: Role, readAt: number, t: Timing): boolean | undefined => {
  const intent = d?.labels[role];
  if (intent === undefined) return undefined;
  if (intent.landedAt === null || readAt < intent.landedAt + t.settle) return intent.value;
  return undefined;
};

const effective = (r: MembershipRecord | null, o: Observed, t: Timing): Labels => ({
  trigger: held(r?.decision ?? null, "trigger", o.readAt, t) ?? o.labels.trigger,
  failed: held(r?.decision ?? null, "failed", o.readAt, t) ?? o.labels.failed,
});

const decide = (now: number, head: string | null, want: Partial<Labels>): Decision => {
  const labels: Partial<Record<Role, Intent>> = {};
  for (const role of ROLES) {
    const value = want[role];
    if (value !== undefined) labels[role] = { value, landedAt: null };
  }
  return { at: now, head, labels, attempts: 0, nextAt: 0, told: [] };
};

/** Out of the queue, and failed on while a retry mark stands. */
const out = (now: number, failedAt: string | null): Decision =>
  decide(now, null, failedAt === null ? { trigger: false } : { trigger: false, failed: true });

const withIntent = (d: Decision, role: Role, intent: Intent | undefined): Decision => {
  const labels = { ...d.labels };
  if (intent === undefined) delete labels[role];
  else labels[role] = intent;
  return { ...d, labels };
};

/** The record after a read: what the read ends, and a person's opt-out. */
const observe = (r: MembershipRecord, o: Observed, t: Timing): MembershipRecord | null => {
  if (o.state === "merged") return null;
  let d = r.decision;
  // Closed, its writes are dropped; a read from before the decision says nothing of it.
  if (o.state === "closed" && (d === null || o.readAt > d.at)) d = null;
  // A read started `settle` after a write's answer is GitHub's word on that label from now on.
  for (const role of ROLES) {
    const intent = d?.labels[role];
    if (
      d !== null &&
      intent !== undefined &&
      intent.landedAt !== null &&
      o.readAt >= intent.landedAt + t.settle
    ) {
      d = withIntent(d, role, undefined);
    }
  }
  if (d !== null && Object.keys(d.labels).length === 0) d = null;
  // Both labels read off, neither held, nothing being taken in: a person took failed off.
  const holds = ROLES.some((role) => held(d, role, o.readAt, t) !== undefined);
  const optedOut = !admits(d) && !holds && !o.labels.failed && !o.labels.trigger;
  return { failedAt: optedOut ? null : r.failedAt, decision: d };
};

/**
 * Whether the re-queue pass reads this PR's checks at `head`: out with failed on, a retry mark
 * for another head, not a fork, and not being taken in already.
 */
export const awaitsChecks = (
  r: MembershipRecord | null,
  o: Observed,
  head: string,
  t: Timing = TIMING,
): boolean => {
  if (r === null || r.failedAt === null || o.state !== "open" || o.fork) return false;
  if (head === r.failedAt || admits(r.decision)) return false;
  const labels = effective(r, o, t);
  return labels.failed && !labels.trigger;
};

const answered = (d: Decision, role: Role, value: boolean, now: number): Decision | null => {
  const intent = d.labels[role];
  if (intent === undefined) return null;
  // The answer to an older decision's write: GitHub may now show that value, so write again.
  if (intent.value !== value) return withIntent(d, role, { value: intent.value, landedAt: null });
  if (intent.landedAt !== null) return null;
  return { ...withIntent(d, role, { value, landedAt: now }), attempts: 0, nextAt: 0 };
};

export const step = (
  record: MembershipRecord | null,
  event: MembershipEvent,
  now: number,
  t: Timing = TIMING,
): Next => {
  const r = record;
  const d = r?.decision ?? null;
  const failedAt = r?.failedAt ?? null;
  const same: Next = { record: r, say: [] };
  switch (event.kind) {
    case "observed":
      return { record: r === null ? null : observe(r, event.observed, t), say: [] };
    case "headRead": {
      // A re-queue not yet answered, and the PR pushed since: back out, failed on again.
      if (d === null || d.head === null || !pending(d)) return same;
      if (event.head === d.head || event.readAt <= d.at) return same;
      return { record: { failedAt, decision: out(now, failedAt) }, say: [] };
    }
    case "ejected":
      return {
        record: {
          failedAt: event.checksFailedAt,
          decision: decide(now, null, { trigger: false, failed: true }),
        },
        say: [],
      };
    case "dropped":
      return { record: { failedAt, decision: out(now, failedAt) }, say: [] };
    case "joined":
      return {
        record: { failedAt, decision: decide(now, null, { trigger: true, failed: false }) },
        say: [],
      };
    case "checksPassed": {
      if (!awaitsChecks(r, event.observed, event.head, t)) return same;
      if (d !== null && event.readAt <= d.at) return same;
      return {
        record: { failedAt, decision: decide(now, event.head, { trigger: true, failed: false }) },
        say: [],
      };
    }
    case "written": {
      if (r === null || d === null) return same;
      const next = answered(d, event.role, event.value, now);
      if (next === null) return same;
      // Taken in, every write answered: GitHub shows it, and the retry mark is done with.
      if (admits(next) && !pending(next)) {
        const say: Array<Say> =
          next.head !== null && !next.told.includes("requeued") ? ["requeued"] : [];
        return {
          record: { failedAt: null, decision: { ...next, told: [...next.told, ...say] } },
          say,
        };
      }
      return { record: { failedAt, decision: next }, say: [] };
    }
    case "refused": {
      const intent = d?.labels[event.role];
      if (r === null || d === null || intent?.value !== event.value || intent.landedAt !== null)
        return same;
      const attempts = Math.min(d.attempts + 1, attemptsCap(t));
      const say: Array<Say> =
        attempts >= t.warnAfter && !d.told.includes("refused") ? ["refused"] : [];
      const next = {
        ...d,
        attempts,
        nextAt: now + backoff(attempts, t),
        told: [...d.told, ...say],
      };
      return { record: { failedAt, decision: next }, say };
    }
    case "lost": {
      const intent = d?.labels[event.role];
      if (r === null || d === null || intent?.value !== event.value || intent.landedAt !== null)
        return same;
      return {
        record: { failedAt, decision: { ...d, nextAt: Math.max(d.nextAt, now + t.settle) } },
        say: [],
      };
    }
    case "limited":
      if (r === null || d === null) return same;
      return {
        record: { failedAt, decision: { ...d, nextAt: Math.max(d.nextAt, event.until) } },
        say: [],
      };
  }
};

/** The trunk the PR is in on this read, or null. A fork also needs its pin (ForkPin.ts). */
export const inQueue = (
  r: MembershipRecord | null,
  o: Observed,
  t: Timing = TIMING,
): string | null => {
  if (o.state !== "open") return null;
  const d = r?.decision ?? null;
  if (admits(d) && pending(d)) return null;
  return effective(r, o, t).trigger ? o.base : null;
};

/**
 * The writes due now, in the order to send them (W4): taking a PR out writes failed first, so no
 * state between the two shows both labels off; taking it in writes the trigger first.
 */
export const writes = (
  r: MembershipRecord | null,
  o: Observed,
  now: number,
): ReadonlyArray<Write> => {
  const d = r?.decision ?? null;
  if (d === null || o.state !== "open" || now < d.nextAt) return [];
  const order: ReadonlyArray<Role> = admits(d) ? ["trigger", "failed"] : ["failed", "trigger"];
  return order.flatMap((role) => {
    const intent = d.labels[role];
    return intent !== undefined && intent.landedAt === null ? [{ role, value: intent.value }] : [];
  });
};

/** When the next write is due, whether or not it is due now; null when none is. */
export const nextWriteAt = (
  r: MembershipRecord | null,
  o: Observed,
  now: number,
): number | null => {
  const d = r?.decision ?? null;
  if (d === null || o.state !== "open" || !pending(d)) return null;
  return Math.max(now, d.nextAt);
};

/** When a read would first end a label the record holds; null when none is answered yet. */
export const settlesAt = (r: MembershipRecord | null, t: Timing = TIMING): number | null => {
  const d = r?.decision ?? null;
  if (d === null) return null;
  const ends = ROLES.flatMap((role) => {
    const at = d.labels[role]?.landedAt;
    return at === null || at === undefined ? [] : [at + t.settle];
  });
  return ends.length === 0 ? null : Math.min(...ends);
};

/** Whether the record can go: nothing pending or held, and no retry mark. */
export const prunable = (r: MembershipRecord | null): boolean =>
  r === null || (r.decision === null && r.failedAt === null);
