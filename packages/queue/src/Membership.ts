// Membership: whether a PR is in the queue, and the label writes that make GitHub say so. Pure,
// not wired in.
//
// DESIGN. GitHub's labels are the truth about who asked for what, read fresh. The record keeps
// only what a fresh read cannot say:
//
//   failedAt.head      The head whose checks failed. GitHub has no retry mark.
//   failedAt.at        When the ejection that set it was decided: a ref read or verdict started
//                      then or before says nothing of the head since, however late it comes.
//   sending            The write sent and not yet answered. GitHub does not show a request in
//                      flight; while one is, no other is sent, so writes land in the order sent.
//   decision.id        Which decision a write was for. GitHub's answer does not say who asked, and
//                      an older decision's answer must not count for a newer one's write.
//   decision.at        When the queue decided. A read, ref read or verdict started before it, or
//                      in that instant (a step reads first), is older than it.
//   decision.head      The head a re-queue is for: a push before it is written takes it back.
//   decision.labels    Each label the decision writes, as an intent:
//     .value             what it writes;
//     .landedAt          when GitHub answered its write. Until a read started `settle` after that,
//                        the decided value holds against any read; after it, the read alone;
//     .attempts, .nextAt refusals and lost answers in a row, and no write before then: GitHub
//                        keeps no count;
//     .gaveUp            the queue stopped writing it: held until GitHub shows the value.
//   decision.told      What was said for the decision: said once.
//
// A merge or close the queue made or read is held as a decision already answered (`trigger` off)
// for `settle`, so a replica still showing the PR open and labelled cannot bring it back. That is
// as long as any decision holds against lag, and it ends at the first read `settle` later.
//
// THE CALLER'S RULES. W1, W3 and W5 are kept by the types the store should have; W2 and W4 by the
// module itself.
//   W1 Reads are applied in the order they started, each in the step that took it. Types: an
//      `Observed` minted only by the GitHub adapter, stamped `readAt` before the request and
//      carrying the step's token; the store sorts a step's reads and refuses an earlier step's.
//      Convention without them. A late read can no longer bring back a merged or closed PR: the
//      record holds it for `settle`.
//   W2 Prune at the end of a step. The store's commit deletes a record when `prunable` says so.
//   W3 The head passed to `awaitsChecks`, `checksPassed` and `headRead` is the git ref's, with the
//      time its read started. Types: a `RefHead` minted only by the ref read. Convention without.
//   W4 One membership write in flight per PR, in the module's order. Kept by the module: `nextWrite`
//      gives one write, none while one is `sending`, and the caller commits `sent` before the
//      request. A write committed as sent and never answered (the DO restarted) is answered `lost`.
//   W5 Arm the wakeup at the earlier of `nextWriteAt(record, now)` and `settlesAt(record)`: both
//      need only the record and the clock, so the store's commit arms it on every write.
// Rate limits are not the module's: `Queue.ts`'s repo-wide `rateLimitUntil` gates every write.
//
// A PR NOT IN A READ. The wiring's snapshot lists only open PRs with one of the two labels. For a
// PR with a record that a snapshot started at `readAt` does not list, the caller sends
// `absent(readAt)`: GitHub shows it with neither label, or not open. That counts as a read showing
// both labels off: what it settles ends, an opt-out is seen, a re-queue a person took out is
// cancelled, a closed PR's retry mark ends (a reopened PR is a new one). Writes still pending stay:
// before each write the writer reads that one PR (`nextWrite` needs its `Observed`), and a read of
// a PR not open drops them. So an absent PR costs one request per write, none per tick.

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

interface Intent {
  readonly value: boolean;
  readonly landedAt: number | null;
  readonly attempts: number;
  readonly nextAt: number;
  readonly gaveUp: boolean;
}

interface Decision {
  readonly id: number;
  readonly at: number;
  readonly head: string | null;
  readonly labels: Partial<Record<Role, Intent>>;
  readonly told: ReadonlyArray<Say>;
}

/** The retry mark: the head whose checks failed, and when the ejection that set it was decided. */
export interface Mark {
  readonly head: string;
  readonly at: number;
}

export interface MembershipRecord {
  readonly failedAt: Mark | null;
  readonly sending: Write | null;
  readonly decision: Decision | null;
}

/** A label write: one at a time, for the decision `id`. */
export interface Write {
  readonly id: number;
  readonly role: Role;
  readonly value: boolean;
}

export type MembershipEvent =
  /** A read of the PR. */
  | { readonly kind: "observed"; readonly observed: Observed }
  /** A snapshot started at `readAt` did not list the PR. */
  | { readonly kind: "absent"; readonly readAt: number }
  /** The git ref's head, read at `readAt`. */
  | { readonly kind: "headRead"; readonly head: string; readonly readAt: number }
  /** The queue ejected it: for its checks at `checksFailedAt`, or for anything else (null). */
  | { readonly kind: "ejected"; readonly checksFailedAt: string | null; readonly fork: boolean }
  /** The lane let it go: a stack layer whose sibling left, or a fork off its pin, on this read. */
  | { readonly kind: "dropped"; readonly observed: Observed }
  /** The lane took it in as a stack layer. */
  | { readonly kind: "joined" }
  /** The re-queue pass: checks passed on `head`, its ref read at `readAt`, on the read `observed`. */
  | {
      readonly kind: "checksPassed";
      readonly head: string;
      readonly readAt: number;
      readonly observed: Observed;
    }
  /** The queue merged it. */
  | { readonly kind: "merged" }
  /** The writer is about to send `write` (committed before the request). */
  | { readonly kind: "sent"; readonly write: Write }
  /** GitHub's answer to the write sent. */
  | { readonly kind: "written" | "refused" | "lost"; readonly write: Write };

export type Say =
  /** Queued again, once GitHub shows it. */
  | "requeued"
  /** GitHub keeps refusing the labels the queue decided. */
  | "refused";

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
  /** After this many refusals or lost answers of one label in a row, the PR is told, once. */
  readonly warnAfter: number;
  /** After this many, the queue gives that label up. */
  readonly tries: number;
  /** How long a fork waits for its pin before it leaves (ForkPin.ts): the Rust's. */
  readonly pinWait: number;
}

/**
 * With these, a write is retried for at most 60 + 120 + 240 + 480 s = 15 minutes after its
 * decision, so a person's change is overwritten only by a write sent within that, or landing
 * `settle` after a lost answer.
 */
export const TIMING: Timing = {
  settle: 10_000,
  firstBackoff: 60_000,
  ceiling: 3_600_000,
  warnAfter: 3,
  tries: 5,
  pinWait: 300_000,
};

export const backoff = (attempts: number, t: Timing = TIMING): number =>
  Math.min(t.firstBackoff * 2 ** Math.max(0, attempts - 1), t.ceiling);

const intent = (value: boolean): Intent => ({
  value,
  landedAt: null,
  attempts: 0,
  nextAt: 0,
  gaveUp: false,
});
const pending = (i: Intent | undefined): boolean =>
  i !== undefined && i.landedAt === null && !i.gaveUp;
const anyPending = (d: Decision): boolean => ROLES.some((role) => pending(d.labels[role]));

/**
 * Whether the decision takes the PR in. Every admission writes the trigger on and failed off,
 * and no other decision writes either, so what is left of it still says so.
 */
const admits = (d: Decision | null): boolean =>
  d?.labels.trigger?.value === true || d?.labels.failed?.value === false;

/** The decided value of `role` a read started at `readAt` cannot overturn, if any. */
const held = (d: Decision | null, role: Role, readAt: number, t: Timing): boolean | undefined => {
  const i = d?.labels[role];
  if (i === undefined) return undefined;
  if (i.gaveUp || i.landedAt === null || readAt < i.landedAt + t.settle) return i.value;
  return undefined;
};

const effective = (r: MembershipRecord | null, o: Observed, t: Timing): Labels => ({
  trigger: held(r?.decision ?? null, "trigger", o.readAt, t) ?? o.labels.trigger,
  failed: held(r?.decision ?? null, "failed", o.readAt, t) ?? o.labels.failed,
});

const nextId = (r: MembershipRecord | null, now: number): number =>
  Math.max(now, (r?.decision?.id ?? 0) + 1, (r?.sending?.id ?? 0) + 1);

const decide = (
  r: MembershipRecord | null,
  now: number,
  head: string | null,
  want: Partial<Labels>,
): Decision => {
  const labels: Partial<Record<Role, Intent>> = {};
  for (const role of ROLES) {
    const value = want[role];
    if (value !== undefined) labels[role] = intent(value);
  }
  return { id: nextId(r, now), at: now, head, labels, told: [] };
};

/** A merge or close: the trigger held off for `settle` from `at`, nothing to write. */
const shut = (r: MembershipRecord | null, at: number): Decision => ({
  id: nextId(r, at),
  at,
  head: null,
  labels: { trigger: { ...intent(false), landedAt: at } },
  told: [],
});

const withIntent = (d: Decision, role: Role, i: Intent | undefined): Decision => {
  const labels = { ...d.labels };
  if (i === undefined) delete labels[role];
  else labels[role] = i;
  return { ...d, labels };
};

const tidy = (d: Decision | null): Decision | null =>
  d !== null && Object.keys(d.labels).length === 0 ? null : d;

const record = (
  failedAt: Mark | null,
  sending: Write | null,
  decision: Decision | null,
): MembershipRecord => ({ failedAt, sending, decision: tidy(decision) });

/** The record after a read, or after a snapshot that did not list the PR (`absent`). */
const observe = (
  r: MembershipRecord,
  o: Observed | { readonly absent: true; readonly readAt: number },
  t: Timing,
): MembershipRecord => {
  const labels: Labels = "absent" in o ? { trigger: false, failed: false } : o.labels;
  let d = r.decision;
  let failedAt = r.failedAt;
  // Merged or closed: pending writes dropped, the trigger held off for `settle`, the retry mark
  // gone (a reopened PR is a new one). A read from before the decision says nothing of it.
  if (!("absent" in o) && o.state !== "open") {
    if (d !== null && o.readAt <= d.at) return r;
    // Held off already: kept until a read `settle` later ends it. Else held from this read.
    const kept = d?.labels.trigger;
    if (
      d !== null &&
      d.labels.failed === undefined &&
      kept?.value === false &&
      kept.landedAt !== null
    ) {
      return record(null, r.sending, o.readAt >= kept.landedAt + t.settle ? null : d);
    }
    return record(null, r.sending, shut(r, o.readAt));
  }
  if (d !== null) {
    for (const role of ROLES) {
      const i = d?.labels[role];
      if (d === null || i === undefined) continue;
      // Given up, until GitHub shows the value: then, as though answered now.
      if (i.gaveUp && labels[role] === i.value) {
        d = withIntent(d, role, { ...i, gaveUp: false, landedAt: o.readAt });
        continue;
      }
      if (i.landedAt === null || i.gaveUp || o.readAt < i.landedAt + t.settle) continue;
      // A re-queue or join whose trigger a person took off, read `settle` after it landed: cancelled,
      // failed never written, the mark kept, nothing said.
      if (role === "trigger" && admits(d) && !labels.trigger) {
        d = null;
        continue;
      }
      d = withIntent(d, role, undefined);
    }
  }
  d = tidy(d);
  // Both labels read off, neither held, nothing being taken in: a person took failed off.
  const holds = ROLES.some((role) => held(d, role, o.readAt, t) !== undefined);
  if (!admits(d) && !holds && !labels.failed && !labels.trigger) failedAt = null;
  return record(failedAt, r.sending, d);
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
  if (head === r.failedAt.head || admits(r.decision)) return false;
  const labels = effective(r, o, t);
  return labels.failed && !labels.trigger;
};

/** The queue gives `role` up: what each kind of decision ends as. */
const giveUp = (r: MembershipRecord, d: Decision, role: Role, i: Intent): Next => {
  const told = d.told.includes("refused") ? d.told : [...d.told, "refused" as const];
  const say: Array<Say> = d.told.includes("refused") ? [] : ["refused"];
  if (admits(d)) {
    // A re-queue or join whose trigger GitHub refuses: cancelled, failed never written. One whose
    // failed GitHub refuses: it is in, with failed on, and the mark is done with.
    if (role === "trigger") return { record: record(r.failedAt, null, null), say };
    const done = d.head !== null && !told.includes("requeued");
    return {
      record: record(
        null,
        null,
        withIntent({ ...d, told: done ? [...told, "requeued"] : told }, role, undefined),
      ),
      say: done ? [...say, "requeued"] : say,
    };
  }
  // Taking it out: failed refused, the mark is no use without it; the trigger refused, it stays
  // out, held until GitHub shows the trigger off (a person taking it off).
  if (role === "failed")
    return { record: record(null, null, withIntent({ ...d, told }, role, undefined)), say };
  return {
    record: record(r.failedAt, null, withIntent({ ...d, told }, role, { ...i, gaveUp: true })),
    say,
  };
};

/** GitHub's answer to the write in flight. */
const answer = (
  r: MembershipRecord,
  kind: "written" | "refused" | "lost",
  w: Write,
  now: number,
  t: Timing,
): Next => {
  const s = r.sending;
  if (s === null || s.id !== w.id || s.role !== w.role || s.value !== w.value)
    return { record: r, say: [] };
  const d = r.decision;
  const i = d?.labels[w.role];
  // An older decision's write: if GitHub now shows a value the newer one wrote otherwise, write it
  // again. It counts for nothing else.
  if (d === null || i === undefined || d.id !== w.id) {
    if (
      kind === "written" &&
      d !== null &&
      i !== undefined &&
      i.value !== w.value &&
      i.landedAt !== null
    ) {
      return {
        record: record(r.failedAt, null, withIntent(d, w.role, { ...i, landedAt: null })),
        say: [],
      };
    }
    return { record: record(r.failedAt, null, d), say: [] };
  }
  if (!pending(i)) return { record: record(r.failedAt, null, d), say: [] };
  if (kind === "written") {
    const next = withIntent(d, w.role, { ...i, landedAt: now, attempts: 0, nextAt: 0 });
    // A re-queue or join is done when its failed write, sent after the trigger was read on, lands.
    if (admits(next) && w.role === "failed") {
      const said = next.head !== null && !next.told.includes("requeued");
      return {
        record: record(null, null, said ? { ...next, told: [...next.told, "requeued"] } : next),
        say: said ? ["requeued"] : [],
      };
    }
    return { record: record(r.failedAt, null, next), say: [] };
  }
  const attempts = i.attempts + 1;
  if (attempts >= t.tries) return giveUp({ ...r, sending: null }, d, w.role, i);
  const wait = kind === "lost" ? Math.max(t.settle, backoff(attempts, t)) : backoff(attempts, t);
  const warn = attempts >= t.warnAfter && !d.told.includes("refused");
  const next = withIntent({ ...d, told: warn ? [...d.told, "refused"] : d.told }, w.role, {
    ...i,
    attempts,
    nextAt: now + wait,
  });
  return { record: record(r.failedAt, null, next), say: warn ? ["refused"] : [] };
};

export const step = (
  record_: MembershipRecord | null,
  event: MembershipEvent,
  now: number,
  t: Timing = TIMING,
): Next => {
  const r = record_;
  const d = r?.decision ?? null;
  const failedAt = r?.failedAt ?? null;
  const sending = r?.sending ?? null;
  const same: Next = { record: r, say: [] };
  switch (event.kind) {
    case "observed": {
      // A read of a PR merged or closed makes the hold even with no record: a later replica may
      // still show it open.
      if (r === null && event.observed.state !== "open") {
        return { record: record(null, null, shut(null, event.observed.readAt)), say: [] };
      }
      return { record: r === null ? null : observe(r, event.observed, t), say: [] };
    }
    case "absent":
      return {
        record: r === null ? null : observe(r, { absent: true, readAt: event.readAt }, t),
        say: [],
      };
    case "headRead": {
      // A re-queue not yet written in full, and the PR pushed since: back out, failed on again.
      if (d === null || d.head === null || !admits(d) || !pending(d.labels.failed)) return same;
      if (event.head === d.head || event.readAt <= d.at) return same;
      return {
        record: record(failedAt, sending, decide(r, now, null, { trigger: false, failed: true })),
        say: [],
      };
    }
    case "ejected": {
      const mark =
        event.fork || event.checksFailedAt === null
          ? null
          : { head: event.checksFailedAt, at: now };
      return {
        record: record(mark, sending, decide(r, now, null, { trigger: false, failed: true })),
        say: [],
      };
    }
    case "dropped": {
      // The trigger off. Failed is never written back: it is on unless a person took it off, but
      // an ejection's failed write still pending is carried over. The mark stands while failed is
      // on, as the queue holds it (its own write, within `settle`) or else as read.
      const i = d?.labels.failed;
      const own =
        i !== undefined && (i.value || i.landedAt !== null)
          ? held(d, "failed", event.observed.readAt, t)
          : undefined;
      const mark = (own ?? event.observed.labels.failed) ? failedAt : null;
      const next = decide(r, now, null, { trigger: false });
      const carried = i?.value === true && pending(i) ? withIntent(next, "failed", i) : next;
      return { record: record(mark, sending, carried), say: [] };
    }
    case "joined":
      return {
        record: record(failedAt, sending, decide(r, now, null, { trigger: true, failed: false })),
        say: [],
      };
    case "checksPassed": {
      if (!awaitsChecks(r, event.observed, event.head, t)) return same;
      if (
        (d !== null && event.readAt <= d.at) ||
        (failedAt !== null && event.readAt <= failedAt.at)
      )
        return same;
      return {
        record: record(
          failedAt,
          sending,
          decide(r, now, event.head, { trigger: true, failed: false }),
        ),
        say: [],
      };
    }
    case "merged":
      return { record: record(null, sending, shut(r, now)), say: [] };
    case "sent":
      return r === null ? same : { record: { ...r, sending: event.write }, say: [] };
    case "written":
    case "refused":
    case "lost":
      return r === null ? same : answer(r, event.kind, event.write, now, t);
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
  if (d !== null && admits(d) && anyPending(d)) return null;
  return effective(r, o, t).trigger ? o.base : null;
};

/** The labels it may write now, in the module's order. */
const due = (d: Decision): ReadonlyArray<Role> => {
  if (admits(d)) {
    // The trigger first; failed once a read `settle` after its answer showed the trigger on.
    if (d.labels.trigger !== undefined) return pending(d.labels.trigger) ? ["trigger"] : [];
    return pending(d.labels.failed) ? ["failed"] : [];
  }
  // Out: failed first, so no state between the two shows both labels off; the trigger as soon
  // as failed is answered, given up, or backing off.
  const order: ReadonlyArray<Role> = ["failed", "trigger"];
  return order.filter((role) => pending(d.labels[role]));
};

/** The one write to send now, if any: none while one is in flight or the PR is not open. */
export const nextWrite = (r: MembershipRecord | null, o: Observed, now: number): Write | null => {
  const d = r?.decision ?? null;
  if (r === null || d === null || r.sending !== null || o.state !== "open") return null;
  for (const role of due(d)) {
    const i = d.labels[role];
    if (i !== undefined && i.nextAt <= now) return { id: d.id, role, value: i.value };
  }
  return null;
};

/** When the next write is due, never before `now`; null when none is, or one is in flight. */
export const nextWriteAt = (r: MembershipRecord | null, now: number): number | null => {
  const d = r?.decision ?? null;
  if (r === null || d === null || r.sending !== null) return null;
  const at = due(d).map((role) => d.labels[role]?.nextAt ?? Number.POSITIVE_INFINITY);
  return at.length === 0 ? null : Math.max(now, Math.min(...at));
};

/** When a read would first end a label the record holds; null when none is answered yet. */
export const settlesAt = (r: MembershipRecord | null, t: Timing = TIMING): number | null => {
  const d = r?.decision ?? null;
  if (d === null) return null;
  const ends = ROLES.flatMap((role) => {
    const i = d.labels[role];
    return i === undefined || i.gaveUp || i.landedAt === null ? [] : [i.landedAt + t.settle];
  });
  return ends.length === 0 ? null : Math.min(...ends);
};

/** Whether the record can go: nothing pending, held or in flight, and no retry mark. */
export const prunable = (r: MembershipRecord | null): boolean =>
  r === null || (r.decision === null && r.failedAt === null && r.sending === null);
