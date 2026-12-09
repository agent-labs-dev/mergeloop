// Membership: whether a PR is in the queue, as one record per PR of what the queue decided about
// its two labels, with one reader (`inQueue`), one writer (`writes`) and one transition function
// (`step`). Pure: no services, no clock (time is an argument), no GitHub. Not wired in yet.
//
// GitHub shows membership with two labels: the trigger (queue it) and failed (the queue ejected
// it). People change them; the queue changes them. A PR is in the queue when it is open and has
// the trigger, as in the Rust; failed matters only to the re-queue of an ejected PR.
//
// ## Who says what
//
// The queue's own decisions are written by the queue until its write returns (`dirty`): a read
// never completes them, as a read cannot tell the queue's write landing from a state of the same
// second. A write is a set on GitHub, so one repeated after it landed (a commit lost) changes
// nothing. Reads and webhooks only tell what people did.
//
// ## What GitHub's reads can be trusted for
//
// - A read is ordered by when the object started it (`readAt`, its own clock, before the call).
//   The record knows as of when it knows (`asOf`: its newest read, or its last decision): a read
//   started before that changes nothing.
// - A read may come from a replica that has not caught up. GitHub's `updatedAt` orders what reads
//   show: every label change moves it on, it never goes back, and a read returns it with the
//   labels it read. So a read older than the newest state the record has seen of a label shows
//   nothing newer of it: where it differs, it is lag. A read tells both labels as of its
//   `updatedAt` (`readUpdatedAt`); a webhook tells only its own (`hookUpdatedAt`), so it orders
//   nothing of the other. Of the same second, the object's clock
//   decides: for `settle` after a change a read showed (`changedAt`), the old value is lag, as the
//   Rust's cache keeps no read made within its `SETTLE` of a change and reads again once it has
//   passed (`cached.rs`). The queue's own write moves `updatedAt` on GitHub, but its answer does
//   not say to what, so for `settle` after it returned (`wroteAt`) the old value is lag, whatever
//   its `updatedAt`.
// - While a decision of the queue's stands, a change against it is a person's only on a state
//   strictly newer than one a read started more than `settle` after the queue's last decision and
//   write (`knownAt`) showed: GitHub's clock cannot order a state against the decision, a state
//   newer than the decision's read may still predate it, and the queue's own write moves
//   `updatedAt` to a time it is not told. Until then, a person's change against it, read or
//   webhook, is lost: they make it again.
// - The head comes only from the git ref (`headRead`), never from the PR read, whose
//   `headRefOid` lags pushes. Ref reads are ordered by when they started (`headAt`): an older one
//   never makes its head current again. A newer one may, as a force-push back to an older commit.
// - A person's `labeled` or `unlabeled` webhook counts only if its payload's `updatedAt` is
//   strictly later than every state the record has seen, read or webhook: one delayed or
//   delivered twice changes nothing. A same-second one counts for nothing: safe, at the cost of a
//   person doing it again.
//
// ## The reader
//
// `inQueue(record, observed)`: the trunk the PR may be queued into (its base), or `null`. In when
// open, the decision wants the trigger, and GitHub shows it: a decision to take a PR out counts at
// once; a re-queue or a join once a read or its own writes show both labels as decided; a person's
// trigger as soon as it is seen. A fork also needs its pull
// ref's head to be its pin: the head its label went on at, or one the queue pushed itself.
//
// ## The writer
//
// `writes(record, observed, now)`: each label the queue decided and has not yet written, set to
// what it wants, when the PR is open and the next attempt is due. Each write names an absolute
// value. Nothing else writes either label.
//
// ## The table
//
// "Decide" is: a new `want` and `why`; the labels it sets `dirty`, a label a person decides not;
// `asOf` at least the decision's time; attempts, next attempt and what was told cleared.
//
// | Event | Condition | Next record |
// |---|---|---|
// | observed | PR merged | none |
// | observed | read started before `asOf` | unchanged |
// | observed | PR closed | none, but for `failedAt`, which a reopen keeps, as the Rust keeps its retry mark |
// | observed | no record, or a closed one | `person`: want the labels as read, as if they had just changed; `failedAt` kept from before a close while failed is on |
// | observed | a label reads otherwise than known, older by `updatedAt`, of the same second within `settle` of its change, or within `settle` of the queue's write of it | lag: nothing |
// | observed | a label the queue is writing reads what it wants | `seen` takes it; still written |
// | observed | a label reads against a decision of the queue's that stands, on a state newer than one read after the decision and its writes had settled | decide `person` for that label |
// | observed | a label reads against a decision of the queue's that stands, before that | nothing |
// | observed | a label not being written reads otherwise than known | decide `person` for that label; failed taken off clears `failedAt` |
// | headRead | started no later than `headAt` | unchanged |
// | headRead | the head moved, a `requeued` decision GitHub does not show yet | decide `ejected` again: trigger off; failed as seen (a person who took it off keeps it off), `failedAt` the head it was queued for only while failed is on |
// | headRead | a fork wanted in moved off its pin | decide `dropped`: trigger off, written |
// | headRead | otherwise | `head` and `headAt` take it |
// | labeled, unlabeled | no record, or `updatedAt` not after the newest known of its label | unchanged |
// | unlabeled | failed, PR not open | `failedAt` cleared, a closed record with it; nothing else |
// | labeled, unlabeled | otherwise, PR not open | unchanged |
// | labeled, unlabeled | against a decision of the queue's that stands, before a read after the decision and its writes had settled | unchanged |
// | labeled, unlabeled | a person's, later | `seen` takes it; if `want` for that label differs, decide `person` for it; failed taken off clears `failedAt` |
// | labeled trigger | on a fork | `pin` the head on its payload |
// | ejected | the queue ejected it, on the read it carries | the read first; decide `ejected`: trigger off, failed on, both written; `failedAt` the head whose checks the job saw fail, none for anything else |
// | dropped | the queue let it go through no fault | the read first; decide `dropped`: trigger off, written; failed as seen |
// | joined | the queue takes it in as a layer of a queued stack | the read first; decide `joined`: trigger on, failed off, both written |
// | ejected, dropped, joined | the read shows it not open | no decision: as the read makes it |
// | published | the queue pushed its own head to a fork | `pin` that head |
// | checksPassed | `awaitsChecks`, for the head the ref shows | decide `requeued`: trigger on, failed off, both written; `failedAt` cleared |
// | written | a write of a label returned | `seen`, `wroteAt` take it; written if what is wanted; the refusals in a row end |
// | refused | a write failed | attempts up to `attemptsCap`, next attempt after `backoff`; at `warnAfter` refusals, tell the PR, once a decision |
// | limited | GitHub's rate limit | next attempt not before it lifts, nor sooner than it was |
// | any | the record comes to rest (all written, `seen` is `want`) | attempts and next attempt cleared; a `requeued` decision tells the PR once |
// | any, a fork | wanted in, not yet pinned at its ref's head | waits (not in) from then; past `pinWait`, decide `dropped` |

/** The two labels that make membership, by role: their names are the repo's settings. */
export type Role = "trigger" | "failed";
export const ROLES: ReadonlyArray<Role> = ["trigger", "failed"];

export interface Labels {
  readonly trigger: boolean;
  readonly failed: boolean;
}

export type PrState = "open" | "closed" | "merged";

/** One PR as a read of GitHub saw it: its labels, state and base, not its head. */
export interface Observed {
  readonly labels: Labels;
  readonly state: PrState;
  readonly base: string;
  /** Whether its head is in a fork. */
  readonly fork: boolean;
  /** When the object started the read, by its own clock. */
  readonly readAt: number;
  /** GitHub's `updatedAt` of the PR, as the read saw it, in milliseconds. */
  readonly updatedAt: number;
}

export type Why =
  /** As a person set them. */
  | "person"
  /** The queue ejected it. */
  | "ejected"
  /** Its checks went green at a newer head after a failure. */
  | "requeued"
  /** The queue let it go through no fault of the PR: a fork pushed, a layer of a cancelled stack. */
  | "dropped"
  /** A layer of a stack the queue takes in. */
  | "joined"
  /** Closed: only what a reopen keeps. */
  | "closed";

/** One value for each label. */
export interface ByRole<A> {
  readonly trigger: A;
  readonly failed: A;
}

export interface MembershipRecord {
  readonly why: Why;
  readonly want: Labels;
  /** What GitHub shows, as far as the record knows. */
  readonly seen: Labels;
  /** The labels the queue decided and its write has not yet returned for. */
  readonly dirty: ByRole<boolean>;
  /** As of when it knows: its newest read applied, or its last decision. */
  readonly asOf: number;
  /**
   * When the queue last decided labels it writes, by the object's clock. GitHub's clock cannot
   * order a state against it: a state newer than the decision's read may still predate it. For
   * `settle` after it, a change against it is not believed, and reads only learn what is newest.
   */
  readonly decidedAt: number;
  /** When each label last changed, as a read showed it: the object's clock. */
  readonly changedAt: ByRole<number>;
  /** When the queue's last write of each label returned: the object's clock. */
  readonly wroteAt: ByRole<number>;
  /** The latest GitHub `updatedAt` a read showed: of both labels. */
  readonly readUpdatedAt: number;
  /** The latest GitHub `updatedAt` a webhook showed of each label: of that label only. */
  readonly hookUpdatedAt: ByRole<number>;
  /** When the read that last told `readUpdatedAt` started: the object's clock. */
  readonly knownAt: number;
  /** The head as the git ref last showed it, and when that read started. */
  readonly head: string | null;
  readonly headAt: number;
  /** The head whose checks failed: another head whose checks pass is queued again. */
  readonly failedAt: string | null;
  /** Whether its head is in a fork, as the last read showed. */
  readonly fork: boolean;
  /** A fork's head the queue may take: the one its label went on at, or the queue's own push. */
  readonly pin: string | null;
  /** Since when a fork, wanted in, has shown a head that is not its pin. */
  readonly unpinnedSince: number | null;
  /** Writes refused in a row, counted to `attemptsCap`. */
  readonly attempts: number;
  /** No write before then. */
  readonly nextAt: number;
  /** Whether the PR was told this decision came to rest. */
  readonly said: boolean;
  /** Whether the PR was told GitHub refuses this decision's writes. */
  readonly warned: boolean;
}

export type MembershipEvent =
  | { readonly kind: "observed"; readonly observed: Observed }
  /** The head as the git ref shows it: for a fork, its pull ref. */
  | { readonly kind: "headRead"; readonly head: string; readonly readAt: number }
  /** A person's `labeled` or `unlabeled` webhook, the App's own filtered out. */
  | {
      readonly kind: "labeled" | "unlabeled";
      readonly role: Role;
      readonly open: boolean;
      readonly updatedAt: number;
      /** The PR's head on the payload. */
      readonly head: string;
    }
  /** The queue's own decisions, each on the read it was made on. */
  | {
      readonly kind: "ejected";
      readonly observed: Observed;
      /** For its checks: the head whose checks the job saw fail. `null` for anything else. */
      readonly checksFailedAt: string | null;
    }
  | { readonly kind: "dropped"; readonly observed: Observed }
  | { readonly kind: "joined"; readonly observed: Observed }
  /** The queue pushed `head` to a fork PR: it may merge it. */
  | { readonly kind: "published"; readonly head: string }
  /**
   * The re-queue pass found the checks of the head the ref showed passed. A failed verdict is not
   * an event: the pass reads the head again, as the Rust does, so a rerun that passes re-queues.
   */
  | { readonly kind: "checksPassed"; readonly head: string }
  | { readonly kind: "written"; readonly role: Role; readonly value: boolean }
  | { readonly kind: "refused" }
  | { readonly kind: "limited"; readonly until: number };

/** What to tell the PR, once. */
export type Say =
  /** Its checks passed at a newer head, and it is queued again. */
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
  /** How long after a change GitHub's reads may still show what was before. */
  readonly settle: number;
  /** The first retry after a refusal, doubling to `ceiling`. */
  readonly firstBackoff: number;
  readonly ceiling: number;
  /** After this many refusals in a row, the PR is told, once a decision. */
  readonly warnAfter: number;
  /** How long a fork may show another head than its pin before it is let go: the Rust's. */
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

/** Refusals past which more change nothing: the backoff is at its ceiling, the warning given. */
export const attemptsCap = (t: Timing = TIMING): number => {
  let n = 1;
  while (backoff(n, t) < t.ceiling) n += 1;
  return Math.max(n, t.warnAfter);
};

const same = (a: Labels, b: Labels): boolean => a.trigger === b.trigger && a.failed === b.failed;

const IN: Labels = { trigger: true, failed: false };
const NEVER = Number.NEGATIVE_INFINITY;
const NONE: ByRole<boolean> = { trigger: false, failed: false };

const written = (r: MembershipRecord): boolean => !r.dirty.trigger && !r.dirty.failed;

/** The newest GitHub `updatedAt` the record has seen of a label: by a read, or its webhook. */
const known = (r: MembershipRecord, role: Role): number =>
  Math.max(r.readUpdatedAt, r.hookUpdatedAt[role]);

/** A decision: what the queue writes is `writes`; a label it leaves alone keeps its state. */
const decide = (
  r: MembershipRecord,
  why: Why,
  want: Labels,
  asOf: number,
  failedAt: string | null,
  writes: ReadonlyArray<Role>,
): MembershipRecord => ({
  ...r,
  why,
  want,
  dirty: {
    trigger: writes.includes("trigger") || (r.dirty.trigger && want.trigger === r.want.trigger),
    failed: writes.includes("failed") || (r.dirty.failed && want.failed === r.want.failed),
  },
  asOf: Math.max(r.asOf, asOf),
  decidedAt: writes.length > 0 ? Math.max(r.decidedAt, asOf) : r.decidedAt,
  failedAt,
  attempts: 0,
  nextAt: 0,
  said: false,
  warned: false,
});

const fresh = (o: Observed, before: MembershipRecord | null): MembershipRecord => ({
  why: "person",
  want: o.labels,
  seen: o.labels,
  dirty: NONE,
  asOf: o.readAt,
  decidedAt: NEVER,
  // A first read tells nothing of when its labels last changed: as if just then.
  changedAt: { trigger: o.readAt, failed: o.readAt },
  wroteAt: { trigger: NEVER, failed: NEVER },
  readUpdatedAt: o.updatedAt,
  hookUpdatedAt: { trigger: NEVER, failed: NEVER },
  knownAt: o.readAt,
  head: before?.head ?? null,
  headAt: before?.headAt ?? NEVER,
  // The retry mark outlives a close, but not failed taken off while closed.
  failedAt: o.labels.failed ? (before?.failedAt ?? null) : null,
  fork: o.fork,
  pin: null,
  unpinnedSince: null,
  attempts: 0,
  nextAt: 0,
  said: false,
  warned: false,
});

/** What a reopen keeps of a closed PR's record: its retry mark, as the Rust keeps its label head. */
const closed = (r: MembershipRecord, readAt: number): MembershipRecord | null =>
  r.failedAt === null
    ? null
    : { ...r, why: "closed", asOf: Math.max(r.asOf, readAt), attempts: 0, nextAt: 0 };

/**
 * Whether a read shows `role` as it was before a change the record knows: from a replica that has
 * not caught up.
 */
const lagging = (r: MembershipRecord, o: Observed, role: Role, t: Timing): boolean =>
  o.labels[role] !== r.seen[role] &&
  (o.readAt < r.wroteAt[role] + t.settle ||
    o.updatedAt < known(r, role) ||
    (o.updatedAt === known(r, role) && o.readAt < r.changedAt[role] + t.settle));

/**
 * What a read shows changed: the labels GitHub now has otherwise than known (`seen`), and of
 * those the ones a person changed. On a label the queue is writing, a read showing what it wants
 * is known, and changes nothing decided. Against a decision of the queue's, a change is a
 * person's only on a state newer than one read after the decision and its writes had settled.
 */
const changes = (
  r: MembershipRecord,
  o: Observed,
  t: Timing,
): { readonly seen: ReadonlyArray<Role>; readonly persons: ReadonlyArray<Role> } => {
  const seen: Array<Role> = [];
  const persons: Array<Role> = [];
  for (const role of ROLES) {
    if (o.labels[role] === r.seen[role] || lagging(r, o, role, t)) continue;
    const against = (queued(r) || r.dirty[role]) && o.labels[role] !== r.want[role];
    if (against && !(o.updatedAt > known(r, role) && rebased(r, t))) continue;
    seen.push(role);
    if (!r.dirty[role] || against) persons.push(role);
  }
  return { seen, persons };
};

/**
 * Whether what the record knows of GitHub's clock was read after the queue's last decision and
 * write had settled: the queue's own write moves `updatedAt` to a time it is not told, so only a
 * read after it can say what is newer than it.
 */
/** Whether a decision of the queue's own stands: what a person changes against it waits. */
const queued = (r: MembershipRecord): boolean => r.why !== "person" && r.why !== "closed";

const rebased = (r: MembershipRecord, t: Timing): boolean =>
  r.knownAt > Math.max(r.decidedAt, r.wroteAt.trigger, r.wroteAt.failed) + t.settle;

const observe = (r: MembershipRecord | null, o: Observed, t: Timing): MembershipRecord | null => {
  if (o.state === "merged") return null;
  if (r !== null && o.readAt < r.asOf) return r;
  if (o.state === "closed") return r === null ? null : closed(r, o.readAt);
  if (r === null || r.why === "closed") return fresh(o, r);
  const { seen: shown, persons } = changes(r, o, t);
  const seen = { ...r.seen };
  const changedAt = { ...r.changedAt };
  for (const role of shown) {
    seen[role] = o.labels[role];
    changedAt[role] = o.readAt;
  }
  const s: MembershipRecord = {
    ...r,
    seen,
    changedAt,
    asOf: o.readAt,
    fork: o.fork,
    readUpdatedAt: Math.max(r.readUpdatedAt, o.updatedAt),
    knownAt: o.updatedAt >= r.readUpdatedAt ? o.readAt : r.knownAt,
  };
  if (persons.length === 0) return s;
  // A person decides the labels they changed, and only those.
  const want = { ...r.want };
  for (const role of persons) want[role] = o.labels[role];
  const failedTakenOff = persons.includes("failed") && !o.labels.failed;
  return decide(s, "person", want, o.readAt, failedTakenOff ? null : r.failedAt, []);
};

/**
 * Whether GitHub shows what the queue decided to take in: for a re-queue or a join, both labels as
 * decided; a person's own trigger shows itself.
 */
const shown = (r: MembershipRecord): boolean =>
  (r.why !== "requeued" && r.why !== "joined") || same(r.want, r.seen);

/** Whether a fork's head is one the queue may take. */
const pinned = (r: MembershipRecord): boolean => r.pin !== null && r.head === r.pin;

/** A fork wanted in, at a head not its pin: it waits, and past `pinWait` it is let go. */
const checkPin = (r: MembershipRecord, now: number, t: Timing): MembershipRecord => {
  if (!r.fork || !r.want.trigger || pinned(r)) {
    return r.unpinnedSince === null ? r : { ...r, unpinnedSince: null };
  }
  const since = r.unpinnedSince ?? now;
  if (now - since < t.pinWait) return { ...r, unpinnedSince: since };
  const dropped = { trigger: false, failed: r.want.failed };
  return { ...decide(r, "dropped", dropped, now, null, ["trigger"]), unpinnedSince: null };
};

/** The record at rest: attempts cleared, and a re-queue said once. */
const rest = (r: MembershipRecord | null): Next => {
  if (r === null || r.why === "closed" || !written(r) || !same(r.want, r.seen)) {
    return { record: r, say: [] };
  }
  const settled = { ...r, attempts: 0, nextAt: 0 };
  if (r.why === "requeued" && !r.said) {
    return { record: { ...settled, said: true }, say: ["requeued"] };
  }
  return { record: settled, say: [] };
};

const live = (r: MembershipRecord | null): r is MembershipRecord =>
  r !== null && r.why !== "closed";

/** A decision of the queue's own, on the read it carries: none on a PR that is not open. */
const onRead = (
  record: MembershipRecord | null,
  o: Observed,
  now: number,
  t: Timing,
  then: (r: MembershipRecord) => MembershipRecord,
): Next => {
  const r = observe(record, o, t);
  if (o.state !== "open" || !live(r)) return { record: r, say: [] };
  return rest(checkPin(then(r), now, t));
};

export const step = (
  record: MembershipRecord | null,
  event: MembershipEvent,
  now: number,
  t: Timing = TIMING,
): Next => {
  switch (event.kind) {
    case "observed": {
      const r = observe(record, event.observed, t);
      if (!live(r)) return { record: r, say: [] };
      return rest(checkPin(r, now, t));
    }
    case "headRead": {
      if (!live(record) || event.readAt <= record.headAt) return { record, say: [] };
      let r: MembershipRecord = { ...record, head: event.head, headAt: event.readAt };
      const moved = record.head !== null && event.head !== record.head;
      if (moved && record.fork && record.want.trigger && pinned(record)) {
        // Pushed by its author once pinned: let go at once, as the Rust's "pushed".
        const dropped = { trigger: false, failed: record.want.failed };
        return rest({
          ...decide(r, "dropped", dropped, now, null, ["trigger"]),
          unpinnedSince: null,
        });
      }
      if (moved && record.why === "requeued" && !shown(record)) {
        // Queued again for a head that is no longer the PR's: back to where it was, for the new
        // head to be read on its own. A failed label a person took off stays off.
        const failed = record.seen.failed;
        const want = { trigger: false, failed };
        // Its trigger write may have landed unanswered: written off again, a set.
        const writes: Array<Role> = record.seen.trigger || record.dirty.trigger ? ["trigger"] : [];
        r = {
          ...decide(r, "ejected", want, now, failed ? record.head : null, writes),
          dirty: { trigger: writes.length > 0, failed: false },
        };
      }
      return rest(checkPin(r, now, t));
    }
    case "labeled":
    case "unlabeled": {
      if (record === null || event.updatedAt <= known(record, event.role))
        return { record, say: [] };
      if (!live(record) || !event.open) {
        // Failed taken off a PR not open ends its retry mark; nothing else counts until it opens.
        if (event.role !== "failed" || event.kind !== "unlabeled") return { record, say: [] };
        return { record: live(record) ? { ...record, failedAt: null } : null, say: [] };
      }
      const on = event.kind === "labeled";
      const role = event.role;
      if (
        (queued(record) || record.dirty[role]) &&
        record.want[role] !== on &&
        !rebased(record, t)
      ) {
        return { record, say: [] };
      }
      let r: MembershipRecord = {
        ...record,
        hookUpdatedAt: { ...record.hookUpdatedAt, [role]: event.updatedAt },
        seen: { ...record.seen, [role]: on },
        changedAt: { ...record.changedAt, [role]: Math.max(record.changedAt[role], now) },
      };
      if (record.want[role] !== on) {
        const failedAt = role === "failed" && !on ? null : record.failedAt;
        r = decide(r, "person", { ...record.want, [role]: on }, now, failedAt, []);
      }
      if (on && role === "trigger" && record.fork) r = { ...r, pin: event.head };
      return rest(checkPin(r, now, t));
    }
    case "ejected":
      return onRead(record, event.observed, now, t, (r) =>
        decide(r, "ejected", { trigger: false, failed: true }, now, event.checksFailedAt, [
          "trigger",
          "failed",
        ]),
      );
    case "dropped":
      return onRead(record, event.observed, now, t, (r) =>
        decide(r, "dropped", { trigger: false, failed: r.want.failed }, now, null, ["trigger"]),
      );
    case "joined":
      return onRead(record, event.observed, now, t, (r) =>
        decide(r, "joined", IN, now, null, ["trigger", "failed"]),
      );
    case "published": {
      if (!live(record)) return { record, say: [] };
      return rest(checkPin({ ...record, pin: event.head }, now, t));
    }
    case "checksPassed": {
      if (!live(record) || !awaitsChecks(record) || event.head !== record.head) {
        return { record, say: [] };
      }
      return rest(decide(record, "requeued", IN, now, null, ["trigger", "failed"]));
    }
    case "written": {
      if (!live(record)) return { record, say: [] };
      const role = event.role;
      return rest({
        ...record,
        seen: { ...record.seen, [role]: event.value },
        dirty: { ...record.dirty, [role]: record.dirty[role] && event.value !== record.want[role] },
        wroteAt: { ...record.wroteAt, [role]: now },
        // A write GitHub took ends the refusals in a row.
        attempts: 0,
        nextAt: 0,
      });
    }
    case "refused": {
      if (!live(record)) return { record, say: [] };
      const attempts = Math.min(record.attempts + 1, attemptsCap(t));
      const next = { ...record, attempts, nextAt: now + backoff(attempts, t) };
      if (attempts >= t.warnAfter && !record.warned) {
        return { record: { ...next, warned: true }, say: ["refused"] };
      }
      return { record: next, say: [] };
    }
    case "limited": {
      if (!live(record)) return { record, say: [] };
      return { record: { ...record, nextAt: Math.max(record.nextAt, event.until) }, say: [] };
    }
  }
};

/** The record as `observed` makes it: what every reader reads through. */
export const reconcile = (
  record: MembershipRecord | null,
  observed: Observed,
  now: number,
  t: Timing = TIMING,
): MembershipRecord | null => step(record, { kind: "observed", observed }, now, t).record;

/**
 * The trunk the PR may be queued into, or `null`: the only definition, for every caller on every
 * trunk. Out at once when the queue decided it out; in once the trigger it wants is on GitHub.
 */
export const inQueue = (
  record: MembershipRecord | null,
  observed: Observed,
  now: number,
  t: Timing = TIMING,
): string | null => {
  const r = reconcile(record, observed, now, t);
  if (observed.state !== "open" || !live(r)) return null;
  if (!r.want.trigger || !r.seen.trigger || !shown(r)) return null;
  if (r.fork && !pinned(r)) return null;
  return observed.base;
};

/** The label writes the record asks of GitHub now: what it decided and has not written, when due. */
export const writes = (
  record: MembershipRecord | null,
  observed: Observed,
  now: number,
  t: Timing = TIMING,
): ReadonlyArray<Write> => {
  const r = reconcile(record, observed, now, t);
  if (!live(r) || observed.state !== "open" || now < r.nextAt) return [];
  return ROLES.filter((role) => r.dirty[role]).map((role) => ({ role, value: r.want[role] }));
};

/** Whether the re-queue pass reads this PR's checks: out with failed, at a head that did not fail. */
export const awaitsChecks = (r: MembershipRecord): boolean =>
  r.why !== "closed" &&
  r.failedAt !== null &&
  r.head !== null &&
  r.head !== r.failedAt &&
  r.want.failed &&
  !r.want.trigger;

/**
 * Whether the record can go: nothing in it a fresh read would not make again, and nothing a late
 * read could undo. A person's, at rest, out, no retry mark, no pin, and settled: a decision of
 * the queue's still protects what it decided.
 */
export const prunable = (r: MembershipRecord, now: number, t: Timing = TIMING): boolean =>
  r.why === "person" &&
  written(r) &&
  same(r.want, r.seen) &&
  !r.want.trigger &&
  r.failedAt === null &&
  r.pin === null &&
  r.unpinnedSince === null &&
  now >=
    Math.max(r.asOf, r.changedAt.trigger, r.changedAt.failed, r.wroteAt.trigger, r.wroteAt.failed) +
      t.settle;
