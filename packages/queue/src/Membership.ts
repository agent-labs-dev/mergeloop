// Membership: whether a PR is in the queue, as one record per PR of what the queue decided, with
// one reader (`inQueue`), one writer (`writes`) and one transition function (`step`). Pure: no
// services, no clock (time is an argument), no GitHub. Nothing here is wired in yet.
//
// GitHub shows membership with two labels: the trigger (queue it) and failed (the queue ejected
// it). People change them; the queue changes them. The record says what the queue wants each label
// to be (`want`), what it last knew GitHub had (`seen`), why (`why`), and what the labels cannot
// say (`failedAt`: the head whose checks failed, after which a newer head that passes is queued
// again). Where a decision is pending, the decision counts, not what the labels still say.
//
// ## The reader
//
// `inQueue(record, observed)`: the PR is open, and the record, reconciled with what was observed,
// wants the trigger on and failed off. The trunk is the PR's base as observed: one trunk at most.
//
// ## The writer
//
// `writes(record, observed, now)`: for each label whose wanted value differs from the observed
// one, one write setting it to that value, when the PR is open and the record's next attempt is
// due. Nothing else writes either label. Each write names an absolute value computed from the
// observation, so a repeat writes nothing new and any prefix of writes converges.
//
// ## The table
//
// `step(record, event, now)` gives the next record, and what to tell the PR. "Decide" means: a new
// `want` and `why`, at the observed head, with attempts, next attempt and what was told cleared;
// `seen` is kept. A label is "ours" when the record wants it changed and has not seen it so.
//
// | Event | Condition | Next record |
// |---|---|---|
// | observed | no record, PR merged or closed | none |
// | observed | no record | `person`: want the labels as seen, but the trigger with failed means in: want failed off |
// | observed | PR merged | none |
// | observed | a label changed since `seen`, to the value the record wants and has not seen ("ours" landing, as after a write whose commit was lost) | `seen` takes it; nothing decided |
// | observed | a label changed since `seen` any other way: a person's change | decide `person`: the trigger put on means in (want trigger on, failed off, `failedAt` cleared); otherwise want the labels as seen; failed taken off clears `failedAt` |
// | observed | the head moved, a `requeued` decision still pending | decide `ejected` again: want trigger off, failed on, `failedAt` the head it was queued for, so the new head is read on its own |
// | observed | the head moved, any other decision | the head recorded; the decision stands |
// | observed | otherwise | `seen` takes the labels |
// | labeled trigger | a person put the trigger on, as GitHub's webhook tells (the App's own events filtered), even taken off and put back between two reads | first `observed` as its payload shows the PR; then decide `person`: in; `failedAt` cleared |
// | labeled failed | a person put failed on | first `observed`; then decide `person`: out, want the trigger as seen, failed on |
// | ejected | the queue ejected the PR, for its checks or not | first `observed` as it carries; then decide `ejected`: want trigger off, failed on; `failedAt` the head whose checks the job saw fail, not the head observed, which may lag; none for anything else |
// | dropped | the queue let the PR go through no fault (a fork's push, a stack's layer cancelled) | first `observed`; then decide `dropped`: want trigger off, failed as seen |
// | joined | the queue takes the PR in as a layer of a queued stack | first `observed`; then decide `joined`: want trigger on, failed off |
// | checksPassed | `failedAt` set, the event's head is the one observed and newer than `failedAt`, and the record wants failed on and the trigger off | decide `requeued`: want trigger on, failed off; `failedAt` cleared |
// | checksFailed | as above but for failed checks | `failedAt` that head: it is not read again |
// | written | a write of a label succeeded | `seen` takes the value |
// | refused | a write failed | attempts up (to `ATTEMPTS_CAP`), next attempt after `backoff`; at `WARN_AFTER` attempts, tell the PR once for this decision |
// | limited | GitHub's rate limit | next attempt not before it lifts |
// | any | the record comes to rest (`seen` is `want`) | attempts cleared; a `requeued` decision tells the PR once that it is queued again |
//
// A record at rest that a fresh observation would make again is `prunable`.
//
// It never gives up and never loops fast: a write GitHub keeps refusing is tried again at a
// backoff that grows to `CEILING` and stays there, said once per decision. Nothing parks: a
// person's change, or the head's, is an event like any other.

/** The two labels that make membership, by role: their names are the repo's settings. */
export type Role = "trigger" | "failed";
export const ROLES: ReadonlyArray<Role> = ["trigger", "failed"];

export interface Labels {
  readonly trigger: boolean;
  readonly failed: boolean;
}

export type PrState = "open" | "closed" | "merged";

/** One PR as a read of GitHub saw it. */
export interface Observed {
  readonly labels: Labels;
  readonly head: string;
  readonly state: PrState;
  readonly base: string;
}

/** Why the queue wants the labels it wants. */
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
  | "joined";

export interface MembershipRecord {
  readonly why: Why;
  /** The head as last observed, or decided for. */
  readonly head: string;
  readonly want: Labels;
  readonly seen: Labels;
  /** The head whose checks failed: a newer head whose checks pass is queued again. */
  readonly failedAt: string | null;
  /** Writes refused in a row, counted to `ATTEMPTS_CAP`. */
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
  /** GitHub's `labeled` webhook, a person's: the PR as its payload shows it. */
  | { readonly kind: "labeled"; readonly role: Role; readonly observed: Observed }
  /** The queue's own decisions, each made on what it observed of the PR, which they carry. */
  | {
      readonly kind: "ejected";
      readonly observed: Observed;
      /** For its checks: the head whose checks the job saw fail. `null` for anything else. */
      readonly checksFailedAt: string | null;
    }
  | { readonly kind: "dropped"; readonly observed: Observed }
  | { readonly kind: "joined"; readonly observed: Observed }
  | { readonly kind: "checksPassed"; readonly head: string }
  | { readonly kind: "checksFailed"; readonly head: string }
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

/** The first retry after a refusal, doubling to `CEILING`. */
export const FIRST_BACKOFF = 60_000;
export const CEILING = 3_600_000;
/** After this many refusals in a row, the PR is told, once a decision. */
export const WARN_AFTER = 3;
/** Refusals counted past this change nothing: the backoff is at its ceiling. */
export const ATTEMPTS_CAP = 7;

export const backoff = (attempts: number): number =>
  Math.min(FIRST_BACKOFF * 2 ** Math.max(0, attempts - 1), CEILING);

const same = (a: Labels, b: Labels): boolean => a.trigger === b.trigger && a.failed === b.failed;

const IN: Labels = { trigger: true, failed: false };
const EJECTED: Labels = { trigger: false, failed: true };

/** A new decision: what is told and tried is the new decision's own. */
const decide = (
  r: MembershipRecord,
  why: Why,
  want: Labels,
  head: string,
  failedAt: string | null,
): MembershipRecord => ({
  ...r,
  why,
  want,
  head,
  failedAt,
  attempts: 0,
  nextAt: 0,
  said: false,
  warned: false,
});

const fresh = (seen: Labels, head: string): MembershipRecord => ({
  why: "person",
  head,
  want: seen,
  seen,
  failedAt: null,
  attempts: 0,
  nextAt: 0,
  said: false,
  warned: false,
});

/** The labels a person's change asks for: the trigger put on is in; otherwise what they left. */
const asked = (labels: Labels, triggerPutOn: boolean): Labels => (triggerPutOn ? IN : labels);

const observe = (r: MembershipRecord | null, o: Observed): MembershipRecord | null => {
  if (o.state === "merged") return null;
  if (r === null) {
    if (o.state !== "open") return null;
    return { ...fresh(o.labels, o.head), want: asked(o.labels, o.labels.trigger) };
  }
  let s: MembershipRecord = { ...r, seen: o.labels };
  const changed = ROLES.filter((role) => o.labels[role] !== r.seen[role]);
  // A change to what the record wants and has not seen is its own write landing.
  const persons = changed.filter(
    (role) => !(o.labels[role] === r.want[role] && r.want[role] !== r.seen[role]),
  );
  if (persons.length > 0) {
    const triggerPutOn = persons.includes("trigger") && o.labels.trigger;
    const failedTakenOff = persons.includes("failed") && !o.labels.failed;
    s = decide(
      s,
      "person",
      asked(o.labels, triggerPutOn),
      o.head,
      triggerPutOn || failedTakenOff ? null : r.failedAt,
    );
  } else if (o.head !== r.head) {
    s =
      r.why === "requeued" && !same(r.want, r.seen) && !same(r.want, o.labels)
        ? decide(s, "ejected", EJECTED, o.head, r.head)
        : { ...s, head: o.head };
  }
  return s;
};

/** The record at rest: attempts cleared, and a re-queue said once. */
const rest = (r: MembershipRecord): Next => {
  if (!same(r.want, r.seen)) return { record: r, say: [] };
  const settled = { ...r, attempts: 0, nextAt: 0 };
  if (r.why === "requeued" && !r.said) {
    return { record: { ...settled, said: true }, say: ["requeued"] };
  }
  return { record: settled, say: [] };
};

export const step = (
  record: MembershipRecord | null,
  event: MembershipEvent,
  now: number,
): Next => {
  switch (event.kind) {
    case "observed": {
      const r = observe(record, event.observed);
      return r === null ? { record: null, say: [] } : rest(r);
    }
    case "labeled": {
      const o = event.observed;
      const r = observe(record, o) ?? fresh(o.labels, o.head);
      if (event.role === "trigger") return rest(decide(r, "person", IN, o.head, null));
      return rest(decide(r, "person", { ...r.seen, failed: true }, o.head, r.failedAt));
    }
    // A decision reads what it was made on first: a change made before it is not taken for one
    // made after.
    case "ejected": {
      const o = event.observed;
      const r = observe(record, o) ?? fresh(o.labels, o.head);
      return rest(decide(r, "ejected", EJECTED, o.head, event.checksFailedAt));
    }
    case "dropped": {
      const o = event.observed;
      const r = observe(record, o) ?? fresh(o.labels, o.head);
      return rest(decide(r, "dropped", { trigger: false, failed: r.seen.failed }, o.head, null));
    }
    case "joined": {
      const o = event.observed;
      const r = observe(record, o) ?? fresh(o.labels, o.head);
      return rest(decide(r, "joined", IN, o.head, null));
    }
    case "checksPassed":
    case "checksFailed": {
      if (record === null || !awaitsChecks(record) || event.head !== record.head) {
        return { record, say: [] };
      }
      if (event.kind === "checksFailed") {
        return { record: { ...record, failedAt: event.head }, say: [] };
      }
      return rest(decide(record, "requeued", IN, event.head, null));
    }
    case "written": {
      if (record === null) return { record, say: [] };
      return rest({ ...record, seen: { ...record.seen, [event.role]: event.value } });
    }
    case "refused": {
      if (record === null) return { record, say: [] };
      const attempts = Math.min(record.attempts + 1, ATTEMPTS_CAP);
      const next = { ...record, attempts, nextAt: now + backoff(attempts) };
      if (attempts >= WARN_AFTER && !record.warned) {
        return { record: { ...next, warned: true }, say: ["refused"] };
      }
      return { record: next, say: [] };
    }
    case "limited": {
      if (record === null) return { record, say: [] };
      return { record: { ...record, nextAt: Math.max(record.nextAt, event.until) }, say: [] };
    }
  }
};

/** The record as `observed` makes it: what every reader reads through. */
export const reconcile = (
  record: MembershipRecord | null,
  observed: Observed,
): MembershipRecord | null => step(record, { kind: "observed", observed }, 0).record;

/**
 * Whether the PR is in the queue: the only definition, for every caller on every trunk. Its trunk
 * is `observed.base`.
 */
export const inQueue = (record: MembershipRecord | null, observed: Observed): boolean => {
  const r = reconcile(record, observed);
  return observed.state === "open" && r !== null && r.want.trigger && !r.want.failed;
};

/** The label writes the record asks of GitHub now: the difference, when due. */
export const writes = (
  record: MembershipRecord | null,
  observed: Observed,
  now: number,
): ReadonlyArray<Write> => {
  const r = reconcile(record, observed);
  if (r === null || observed.state !== "open" || now < r.nextAt) return [];
  return ROLES.filter((role) => r.want[role] !== observed.labels[role]).map((role) => ({
    role,
    value: r.want[role],
  }));
};

/** Whether the queue would read this PR's checks for a re-queue: out, failed, at a newer head. */
export const awaitsChecks = (r: MembershipRecord): boolean =>
  r.failedAt !== null && r.head !== r.failedAt && r.want.failed && !r.want.trigger;

/** A record at rest that a fresh observation would make again: nothing lost in dropping it. */
export const prunable = (r: MembershipRecord, observed: Observed): boolean => {
  const again = reconcile(null, observed);
  return (
    same(r.want, r.seen) &&
    r.failedAt === null &&
    again !== null &&
    same(again.want, r.want) &&
    same(again.seen, r.seen)
  );
};
