// The membership table, model-checked. A model of one PR on GitHub (labels, head, state, base,
// CI per head, reads that lag and arrive out of order, webhooks delayed or lost), of the queue's
// lanes, and of what a person meant, explored breadth first to a fixpoint under every
// interleaving of what people, CI, GitHub and the queue can do. Every property is checked on every
// reachable state.
//
// Independence: what the properties compare against is the model's own account, never the
// module's. The oracle keeps, per label, the last word on it (who said it, when, by GitHub's
// clock), what each decision should settle to, which heads the queue decided against, which head
// CI passed for, how many refusals in a row, and what was said, with the backoff in literal numbers.
//
// One PR is enough: two PRs share nothing in this module. A record is one PR's, every function
// takes only that record and that PR's read, and the rate limit two PRs do share lives in the
// scheduler, which hands each record its own `limited` answer.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  awaitsChecks,
  inQueue,
  type Labels,
  type MembershipEvent,
  type MembershipRecord,
  type Next,
  type Observed,
  prunable,
  type Role,
  reconcile,
  type Say,
  step,
  type Timing,
  writes,
} from "../src/Membership.ts";

/** The model's clock: one unit is `settle`. */
// A ceiling no doubling lands on: a backoff past it shows.
const T: Timing = { settle: 1, firstBackoff: 2, ceiling: 6, warnAfter: 3, pinWait: 3 };
/** The waits after the n-th refusal in a row, written out, not computed by the module. */
const WAIT_AFTER = [0, 2, 4, 6, 6, 6, 6, 6];
const MAX_HEAD = 3;
/** Longer than any span a comparison measures: `pinWait`, `2 * settle`. */
const GAP = 4;
// Shorter than a backoff: a limit that would shorten the wait shows.
const LIMIT = 1;

type Trunk = "main" | "release";
type Check = "pending" | "passed" | "failed";
type By = "queue" | "person";

/** The last word on a label: who, when (GitHub's clock), and what. */
interface Word {
  readonly by: By;
  readonly at: number;
  readonly on: boolean;
  /**
   * Whether any read could show it: a person's change back to what the queue's last read showed,
   * webhook lost, is one no read of the queue's ever reveals.
   */
  readonly shown: boolean;
  /** Whether its own webhook told the queue. */
  readonly hooked?: boolean;
}

interface Gh {
  readonly trigger: boolean;
  readonly failed: boolean;
  /** The labels before their last change, which a read may still show for `settle`. */
  readonly before: Labels;
  readonly labelsAt: number;
  readonly head: number;
  readonly state: "open" | "closed" | "merged";
  readonly base: Trunk;
  readonly updatedAt: number;
  readonly updatedBefore: number;
}

/** A read of the PR taken, to be applied later. */
interface Read {
  readonly labels: Labels;
  readonly state: Gh["state"];
  readonly base: Trunk;
  readonly readAt: number;
  readonly updatedAt: number;
}

interface Hook {
  readonly kind: "labeled" | "unlabeled";
  readonly role: Role;
  readonly updatedAt: number;
  readonly open: boolean;
  readonly head: number;
}

interface Oracle {
  readonly word: { readonly trigger: Word; readonly failed: Word };
  /** The labels as the last read the queue took showed them, and the words then. */
  readonly lastTaken: Labels;
  readonly wordTaken: { readonly trigger: Word; readonly failed: Word };
  /** Heads the queue decided against, since a person last asked for the PR. */
  readonly against: ReadonlyArray<number>;
  /** The head the queue ejected for failed checks, while that stands. */
  readonly retry: number | null;
  /** Refusals in a row, the last one's time, and what was said since the last word. */
  readonly refusals: number;
  /** When the next write is due again, by the literal backoff after the last refusal. */
  readonly retryAt: number;
  readonly saidRequeued: number;
  readonly saidRefused: number;
  /** A re-queue the queue decided and has yet to see written, by the head it was for. */
  readonly requeue: number | null;
  /** When a person last touched a label: for `settle`, the queue may not know it yet. */
  readonly personAt: number;
  /** When the queue last decided labels it writes, by the model's clock, and which. */
  readonly decidedAt: number;
  readonly writing: Partial<Labels>;
  /** Labels a person changed against the decision within `settle` of it: either outcome holds. */
  readonly loose: { readonly trigger: boolean; readonly failed: boolean };
  /** When the queue last applied a read showing GitHub as it is. */
  readonly freshAt: number;
  /** When the queue's last write returned, and whether a read has come since both settled. */
  readonly wroteAt: number;
  readonly based: boolean;
  /** Whether a read the queue applied saw the PR closed: a reopen then is a new PR. */
  readonly closedSeen: boolean;
  /** When the queue last started a ref read: one an instant, as on the object's clock. */
  readonly refAt: number;
  /** Whether a stack's lane may still take it in as a layer: no person has touched its trigger. */
  readonly joinable: boolean;
  /** The queue's writes of its last decision that returned, and whether a read showed it whole. */
  readonly returned: number;
  readonly showed: boolean;
  /** The head the newest ref read the queue applied showed. */
  readonly refHead: number | null;
  /** Labels a person set to what the queue's pending decision writes: theirs too. */
  readonly seconded: { readonly trigger: boolean; readonly failed: boolean };
  /** When the queue last applied a read after its decision and writes had settled. */
  readonly basedAt: number;
  /** GitHub's time of the newest fresh read the queue applied. */
  readonly freshUpdated: number;
  /** When the newest ref read the queue applied started. */
  readonly refApplied: number;
  /** The queue may have decided something the oracle cannot know: until its next known decision, either holds. */
  readonly unsure: boolean;
  /** GitHub's time of what the queue knows of each label, `lastTaken`. */
  readonly takenAt: { readonly trigger: number; readonly failed: number };
  /** A person's act no fresh read has shown; no settled read has; since the queue's last word. */
  readonly unread: boolean;
  readonly unsettled: boolean;
  readonly acted: boolean;
}

interface World {
  readonly now: number;
  readonly gh: Gh;
  readonly checks: ReadonlyArray<Check>;
  readonly record: MembershipRecord | null;
  readonly reads: ReadonlyArray<Read>;
  readonly refs: ReadonlyArray<{ readonly head: number; readonly readAt: number }>;
  readonly hooks: ReadonlyArray<Hook>;
  /** A re-queue pass's verdict taken, to be applied later. */
  readonly verdicts: ReadonlyArray<{ readonly head: number; readonly readAt: number }>;
  readonly lanes: { readonly main: boolean; readonly release: boolean };
  readonly o: Oracle;
}

const h = (n: number) => `h${n}`;
const NO_WORD: Word = { by: "person", at: Number.NEGATIVE_INFINITY, on: false, shown: true };

// GitHub's side.

const freshRead = (w: World): Read => ({
  labels: { trigger: w.gh.trigger, failed: w.gh.failed },
  state: w.gh.state,
  base: w.gh.base,
  readAt: w.now,
  updatedAt: w.gh.updatedAt,
});
/** A read GitHub answers from a replica that has not seen the last label change yet. */
const laggingRead = (w: World): Read | null =>
  w.now < w.gh.labelsAt + T.settle
    ? { ...freshRead(w), labels: w.gh.before, updatedAt: w.gh.updatedBefore }
    : null;
const observed = (r: Read): Observed => ({
  labels: r.labels,
  state: r.state,
  base: r.base,
  fork: false,
  readAt: r.readAt,
  updatedAt: r.updatedAt,
});

/** GitHub changes a label: a person's, or the queue's own write landing. */
const setLabel = (w: World, role: Role, on: boolean): World => ({
  ...w,
  gh: {
    ...w.gh,
    before: { trigger: w.gh.trigger, failed: w.gh.failed },
    [role]: on,
    labelsAt: w.now,
    updatedBefore: w.gh.updatedAt,
    updatedAt: w.gh.updatedAt + 1,
  },
});
/** GitHub changes something else: a read of the state before shows the labels as they are. */
const touch = (w: World, gh: Partial<Gh>): World => ({
  ...w,
  gh: {
    ...w.gh,
    ...gh,
    before: { trigger: w.gh.trigger, failed: w.gh.failed },
    labelsAt: w.now,
    updatedBefore: w.gh.updatedAt,
    updatedAt: w.gh.updatedAt + 1,
  },
});

// The module, and what the oracle hears of it.

const told: Array<string> = [];
const record = (w: World, next: Next, why: string): World => {
  let o = w.o;
  for (const say of next.say as ReadonlyArray<Say>) {
    if (say === "requeued") o = { ...o, saidRequeued: o.saidRequeued + 1 };
    if (say === "refused") o = { ...o, saidRefused: o.saidRefused + 1 };
  }
  if (o.saidRequeued > 1 || o.saidRefused > 1) told.push(`said twice after ${why}`);
  // Queued again is said once GitHub shows it: both labels as the re-queue wrote them, unless a
  // person's change the queue holds against it made them loose.
  const loose = w.o.loose.trigger || w.o.loose.failed;
  if (next.say.includes("requeued") && !loose && !(w.gh.trigger && !w.gh.failed)) {
    told.push(`said queued again before GitHub shows it, after ${why}`);
  }
  return { ...w, record: next.record, o };
};
const apply = (w: World, event: MembershipEvent, why: string): World =>
  record(w, step(w.record, event, w.now, T), why);

/** What the last word on a label says it should be, the queue's or a person's. */
const target = (w: World, role: Role): boolean => w.o.word[role].on;

/** The trunk the PR is in, by the module, on a read taken now. */
const trunkOf = (w: World): string | null => inQueue(w.record, observed(freshRead(w)), w.now, T);

// The oracle.

const newWord = (o: Oracle, role: Role, word: Word): Oracle => ({
  ...o,
  word: { ...o.word, [role]: word },
  saidRequeued: 0,
  saidRefused: 0,
  refusals: 0,
  requeue: null,
});

/** A person changed a label. A change back to what the queue last read is one it never sees. */
/** A person changed a label: no read has shown it yet, nor a settled one, and it is since the queue's word. */
const personSaid = (
  w: World,
  role: Role,
  on: boolean,
  told = false,
  at = w.gh.updatedAt + 1,
): Oracle => {
  const o = personSays(w, role, on, told, at);
  // An act that left a word of its own is news a read has yet to show; one seconding the queue is not.
  const news = o.word !== w.o.word || o.loose !== w.o.loose;
  return { ...o, unread: w.o.unread || news, unsettled: w.o.unsettled || news, acted: true };
};
const personSays = (w: World, role: Role, on: boolean, told: boolean, at: number): Oracle => {
  let o = role === "trigger" ? { ...w.o, joinable: false } : w.o;
  // Within `settle` of a decision that writes this label, a change against it may be lost: the
  // module cannot order the two.
  // Doing what the queue is writing, a person says nothing new: the queue's word stands.
  // Seconding a pending decision by hand, the race against the queue's own write and its reverts
  // has more than one fair outcome: either holds until the queue's next known decision.
  if (o.writing[role] === on && o.word[role].by === "queue") {
    return {
      ...o,
      personAt: w.now,
      seconded: { ...o.seconded, [role]: true },
      unsure: true,
      loose: { ...o.loose, [role]: true },
    };
  }
  // While a decision of the queue's stands, before a read has settled it, the module holds any
  // change against it: it may be lost.
  const standing = Object.keys(o.writing).length > 0;
  if (standing && !o.based) {
    return { ...o, personAt: w.now, loose: { ...o.loose, [role]: true } };
  }
  // Told by its webhook, or a change from what the queue last read: the queue can see it.
  const shown = told || on !== o.lastTaken[role];
  // Back to what the queue last read, webhook lost: no read of the queue's reveals it, and the
  // queue's word stands.
  if (!shown && o.word[role].by === "queue") return { ...o, personAt: w.now };
  if (!o.unsure) o = { ...o, loose: { ...o.loose, [role]: false } };
  o = newWord(o, role, { by: "person", at, on, shown, hooked: told });
  if (role === "failed" && !on) o = { ...o, retry: null };
  if (role === "trigger" && on) o = { ...o, against: [] };
  return { ...o, personAt: w.now };
};

/**
 * The queue decided the labels given, now, in the model's real order: it overrides every word
 * before it. `at` is GitHub's time of the read it rested on.
 */
const queueSaid = (o: Oracle, labels: Partial<Labels>, at: number, now: number): Oracle => {
  let next: Oracle = {
    ...o,
    saidRequeued: 0,
    saidRefused: 0,
    // A decision starts its own count and its own wait.
    refusals: 0,
    retryAt: 0,
    requeue: null,
    decidedAt: now,
    based: false,
    writing: labels,
    returned: 0,
    showed: false,
    seconded: { trigger: false, failed: false },
    unsure: false,
    acted: false,
    // A label the decision leaves alone keeps what a person did to it.
    loose: {
      trigger: labels.trigger === undefined && o.loose.trigger,
      failed: labels.failed === undefined && o.loose.failed,
    },
  };
  for (const role of ["trigger", "failed"] as const) {
    if (labels[role] === undefined) continue;
    next = {
      ...next,
      word: {
        ...next.word,
        [role]: { by: "queue" as const, at, on: labels[role] as boolean, shown: true },
      },
    };
  }
  return next;
};

/** The queue took a read showing `labels`: a person's change back to them is one it never sees. */
const tookRead = (
  w: World,
  labels: Labels = { trigger: w.gh.trigger, failed: w.gh.failed },
  at = w.gh.updatedAt,
): World => {
  let o = w.o;
  // A read showing a label otherwise than GitHub has it now, a person having set it since the
  // queue's word: the queue will see that change. A lagging read can show the state between two.
  for (const role of ["trigger", "failed"] as const) {
    const word = o.word[role];
    if (
      word.by === "queue" &&
      !o.loose[role] &&
      labels[role] !== w.gh[role] &&
      w.gh[role] !== word.on &&
      o.acted
    ) {
      o = newWord(o, role, { by: "person", at: w.gh.updatedAt, on: w.gh[role], shown: true });
    }
  }
  // What the queue knows of each label: a read older than what it knows of one tells nothing of it.
  let lastTaken = o.lastTaken;
  let takenAt = o.takenAt;
  for (const role of ["trigger", "failed"] as const) {
    if (at >= takenAt[role]) {
      lastTaken = { ...lastTaken, [role]: labels[role] };
      takenAt = { ...takenAt, [role]: at };
    }
  }
  return { ...w, o: { ...o, lastTaken, takenAt, wordTaken: o.word } };
};

/** A lagging read taken: of a state no newer than a fresh read the queue applied, it tells nothing. */
const laggingTook = (w: World, r: Read): World =>
  r.updatedAt <= w.o.freshUpdated ? w : tookRead(w, r.labels, r.updatedAt);

// The queue's side.

/** The queue applied a read showing GitHub as it is now: past its decision and writes, a baseline. */
const fresh = (w: World): World => ({
  ...w,
  o: {
    ...w.o,
    freshAt: w.now,
    based: w.o.based || w.now > Math.max(w.o.decidedAt, w.o.wroteAt) + T.settle,
    closedSeen: w.o.closedSeen || w.gh.state === "closed",
    showed: w.o.showed || (w.o.requeue !== null && w.gh.trigger && !w.gh.failed),
    basedAt: w.now > Math.max(w.o.decidedAt, w.o.wroteAt) + T.settle ? w.now : w.o.basedAt,
    unread: false,
    unsettled: w.o.unsettled && !(w.now > Math.max(w.o.decidedAt, w.o.wroteAt) + T.settle),
    freshUpdated: w.gh.updatedAt,
  },
});
/** Whether every person's act is in a read the queue applied since. */
const revealed = (w: World): boolean => !w.o.unread;

/** A read applied: the record reconciled, and `trunks`' lanes synced by `inQueue`. */
const applyRead = (w: World, r: Read, trunks: ReadonlyArray<Trunk>): World => {
  let x = apply(w, { kind: "observed", observed: observed(r) }, "a read");
  if (r.state === "closed") x = { ...x, o: { ...x.o, closedSeen: true } };
  const trunk = inQueue(x.record, observed(r), x.now, T);
  const lanes = { ...x.lanes };
  for (const t of trunks) if (lanes[t] && trunk !== t) lanes[t] = false;
  for (const t of trunks) {
    const elsewhere = (["main", "release"] as const).some((o) => o !== t && lanes[o]);
    if (trunk === t && !elsewhere) lanes[t] = true;
  }
  x = { ...x, lanes };
  // A read older than a webhook the queue had says nothing against it.
  const word = x.o.word.trigger;
  if (trunk !== null && word.by === "person" && !word.on && word.hooked && !x.o.loose.trigger) {
    told.push("in on a read older than the webhook that took it out");
  }
  return x;
};
const ALL: ReadonlyArray<Trunk> = ["main", "release"];

const decideOut = (
  w: World,
  r: Read,
  event: MembershipEvent,
  labels: Partial<Labels>,
  retry: number | null,
): World => {
  const x = apply(w, event, event.kind);
  // Out, the queue has the last word on the trigger: the PR was in its lane, whatever the read.
  let o = queueSaid(x.o, labels, r.updatedAt, w.now);
  // A label the decision leaves alone, its read not showing a person's change to it: the record
  // keeps what it wanted, against that change, and it may be lost.
  for (const role of ["trigger", "failed"] as const) {
    if (
      labels[role] === undefined &&
      o.word[role].by === "person" &&
      r.labels[role] !== w.gh[role]
    ) {
      o = { ...o, loose: { ...o.loose, [role]: true } };
    }
  }
  const stillOut = !o.word.trigger.on;
  const o2 = {
    ...o,
    against: stillOut ? [...new Set([...o.against, w.gh.head])].sort() : o.against,
    retry: o.word.failed.on && o.word.failed.by === "queue" ? retry : null,
  };
  // The read it rested on is the last the queue took, with the decision as its word then; read
  // fresh, it showed every act before it.
  const unread = o2.unread && r.updatedAt !== w.gh.updatedAt;
  return {
    ...x,
    lanes: { main: false, release: false },
    o: { ...o2, unread, lastTaken: r.labels, wordTaken: o2.word },
  };
};

const writeOutcome = (w0: World, outcome: "ok" | "refused" | "limited" | "lost"): World => {
  const [first] = writes(w0.record, observed(freshRead(w0)), w0.now, T);
  if (first === undefined) return w0;
  // A write is a set: landing before a settled read showed a person's change to its label, it
  // overwrites it, and the queue's word stands. GitHub has no conditional write.
  const word = w0.o.word[first.role];
  const lands = outcome === "ok" || outcome === "lost";
  const w =
    lands && word.by === "person" && word.on !== first.value && w0.o.unsettled
      ? {
          ...w0,
          o: {
            ...w0.o,
            word: {
              ...w0.o.word,
              [first.role]: {
                by: "queue" as const,
                at: w0.gh.updatedAt,
                on: first.value,
                shown: true,
              },
            },
          },
        }
      : w0;
  switch (outcome) {
    case "ok": {
      const done = apply(
        setLabel(w, first.role, first.value),
        { kind: "written", ...first },
        "a write",
      );
      // A re-queue GitHub shows, nothing left to write: told now, not at some later read.
      const shows =
        done.gh.trigger &&
        !done.gh.failed &&
        writes(done.record, observed(freshRead(done)), done.now, T).length === 0;
      if (
        done.o.requeue !== null &&
        done.o.word.trigger.by === "queue" &&
        shows &&
        done.o.saidRequeued !== 1
      ) {
        told.push("a re-queue written, not said");
      }
      // A person's change against the decision no settled read has shown: the write moves GitHub's
      // clock past it unseen, and it may be lost.
      let loose = done.o.loose;
      for (const role of ["trigger", "failed"] as const) {
        const said = done.o.writing[role];
        const word = done.o.word[role];
        if (said !== undefined && word.by === "person" && word.on !== said && done.o.unsettled) {
          loose = { ...loose, [role]: true };
        }
      }
      // Its answer tells the queue the label is as it wrote it.
      const lastTaken = { ...done.o.lastTaken, [first.role]: first.value };
      const takenAt = { ...done.o.takenAt, [first.role]: done.gh.updatedAt };
      return {
        ...done,
        o: {
          ...done.o,
          loose,
          lastTaken,
          takenAt,
          refusals: 0,
          wroteAt: w.now,
          based: false,
          returned: done.o.returned + 1,
        },
      };
    }
    case "lost":
      return setLabel(w, first.role, first.value);
    case "refused": {
      // A write after refusals waits as long as the literal backoff says, at least.
      const sure = !w.o.loose.trigger && !w.o.loose.failed && revealed(w);
      if (sure && w.o.refusals > 0 && revealed(w) && w.now < w.o.retryAt)
        told.push(`written before its backoff`);
      const x = apply(w, { kind: "refused" }, "a refusal");
      const refusals = Math.min(w.o.refusals + 1, 7);
      // Warned exactly at the warning.
      // A change either way may have restarted the count: then only "at most once" holds.
      // Warned once a decision: the first time its refusals in a row reach the warning.
      const saidNow = x.o.saidRefused - w.o.saidRefused;
      const due = refusals === T.warnAfter && w.o.saidRefused === 0;
      if (sure && due && saidNow !== 1) told.push("not warned at the warning");
      if (sure && !due && saidNow !== 0) told.push("warned before the warning");
      // Refused before a read showed a person's act: the queue counts it against its own decision,
      // and starts again once it decides on that act.
      // Its count unknown, the wait is too: at most the ceiling.
      if (!revealed(w))
        return { ...x, o: { ...x.o, retryAt: Math.max(x.o.retryAt, w.now + T.ceiling) } };
      return { ...x, o: { ...x.o, refusals, retryAt: w.now + (WAIT_AFTER[refusals] ?? 6) } };
    }
    case "limited":
      return limit(w);
  }
};

/** GitHub's rate limit answers a write: the next attempt waits for it, never less than it did. */
const limit = (w: World): World => {
  const x = apply(w, { kind: "limited", until: w.now + LIMIT }, "a limit");
  return { ...x, o: { ...x.o, retryAt: Math.max(x.o.retryAt, w.now + LIMIT) } };
};

/**
 * The queue read the ref: `newest` when no ref read started after it. A re-queue for another head
 * stands once the queue knows GitHub shows it, its writes returned or a read showed it; GitHub not
 * showing it, the queue takes it back: the trigger off, and failed on again unless a person took
 * it off. GitHub showing it unknown to the queue, either holds.
 */
const refRead = (x: World, head: number, readAt: number): World => {
  const y = apply(x, { kind: "headRead", head: h(head), readAt }, "a ref read");
  // Only a ref read started after every one the queue applied tells the head.
  if (readAt <= x.o.refApplied) return y;
  let o: Oracle = { ...y.o, refHead: head, refApplied: readAt };
  const word = o.word.trigger;
  if (o.requeue !== null && word.by === "queue" && word.on && head !== o.requeue) {
    const was = o.requeue;
    if (o.returned >= 2 || o.showed) o = { ...o, requeue: null };
    else if (x.gh.trigger && !x.gh.failed)
      o = { ...o, requeue: null, unsure: true, loose: { trigger: true, failed: true } };
    else {
      const seconded = o.seconded;
      // A person's seconding no read has shown: the queue reverts on what it saw. Either holds.
      const blind = x.gh.failed !== o.lastTaken.failed && seconded.failed;
      const failedBack = o.word.failed.by === "queue" && !seconded.failed;
      o = queueSaid(
        o,
        failedBack ? { trigger: false, failed: true } : { trigger: false },
        x.gh.updatedAt,
        x.now,
      );
      // A person who put the trigger on with it asked for the PR themselves: either holds.
      o = {
        ...o,
        retry: failedBack ? was : null,
        refHead: head,
        loose: { ...o.loose, trigger: seconded.trigger },
      };
      if (seconded.failed)
        o = newWord(o, "failed", { by: "person", at: x.gh.updatedAt, on: false, shown: true });
      if (blind) o = { ...o, unsure: true, loose: { trigger: true, failed: true } };
    }
  }
  return { ...y, o };
};

/** The re-queue pass's ref read and passed verdict, taken at `readAt`, applied now. */
const verdict = (x: World, v: { readonly head: number; readonly readAt: number }): World => {
  const y = refRead(x, v.head, v.readAt);
  // Due only on the newest ref the queue read, a later one may have shown another head; judged
  // after that read, which may have taken a re-queue back.
  // A person's change no read has shown yet: the queue may judge without it, and either holds.
  if (!revealed(x)) {
    const z = apply(y, { kind: "checksPassed", head: h(v.head) }, "checks passed");
    return {
      ...z,
      o: { ...z.o, requeue: null, unsure: true, loose: { trigger: true, failed: true } },
    };
  }
  const eligible =
    !y.o.loose.trigger &&
    !y.o.loose.failed &&
    y.o.refHead === v.head &&
    y.o.retry !== null &&
    v.head !== y.o.retry &&
    !target(y, "trigger") &&
    target(y, "failed");
  if (!eligible) {
    const z = apply(y, { kind: "checksPassed", head: h(v.head) }, "checks passed");
    // A person's change either way decides whether the PR still waits for checks: either holds.
    const open = y.o.loose.trigger || y.o.loose.failed;
    return open ? { ...z, o: { ...z.o, unsure: true, loose: { trigger: true, failed: true } } } : z;
  }
  // The oracle's word first, then what the module says of it.
  const o = queueSaid(y.o, { trigger: true, failed: false }, x.gh.updatedAt, x.now);
  // The queue takes it back in itself: what it decided against before is behind it. Pushed since,
  // the queue cannot know: the re-queue stands for no head.
  const requeue = x.gh.head === v.head ? v.head : null;
  // Decided while the queue already sees both labels as it wants them: shown from the start.
  const showed = o.lastTaken.trigger && !o.lastTaken.failed;
  return apply(
    { ...y, o: { ...o, retry: null, requeue, showed, against: [] } },
    { kind: "checksPassed", head: h(v.head) },
    "checks passed",
  );
};

type Action = readonly [string, (w: World) => World];
type Category =
  | "labels"
  | "heads"
  | "life"
  | "ci"
  | "read"
  | "late"
  | "ref"
  | "hook"
  | "requeue"
  | "lane"
  | "join"
  | "write"
  | "time";

let ALPHABET: ReadonlySet<Category> = new Set();

const actions = (w: World): Array<Action> => {
  const all: Array<readonly [Category, string, (w: World) => World]> = [];
  const out = {
    cat: "labels" as Category,
    push(a: Action) {
      all.push([this.cat, a[0], a[1]]);
    },
  };
  const open = w.gh.state === "open";
  const merged = w.gh.state === "merged";
  // People.
  out.cat = "labels";
  if (open) {
    for (const role of ["trigger", "failed"] as const) {
      const on = !w.gh[role];
      for (const hook of ["now", "later", "lost"] as const) {
        out.push([
          `${on ? "add" : "remove"} ${role}${hook === "now" ? "" : ` (webhook ${hook})`}`,
          (x) => {
            const o = personSaid(x, role, on);
            let y: World = { ...setLabel(x, role, on), o };
            const event: Hook = {
              kind: on ? "labeled" : "unlabeled",
              role,
              updatedAt: y.gh.updatedAt,
              open: true,
              head: x.gh.head,
            };
            if (hook === "now") y = deliver(y, event);
            if (hook === "later" && y.hooks.length === 0) y = { ...y, hooks: [event] };
            return y;
          },
        ]);
      }
    }
    if (w.gh.trigger) {
      // Taken off and put back between two reads: only its webhook says so.
      out.push([
        "relabel trigger",
        (x) => {
          const y = touch(x, {});
          return deliver(y, {
            kind: "labeled",
            role: "trigger",
            updatedAt: y.gh.updatedAt,
            open: true,
            head: x.gh.head,
          });
        },
      ]);
    }
  }
  if (w.gh.state === "closed") {
    // GitHub lets a person label a closed PR; its webhook says the PR is not open.
    for (const role of ["trigger", "failed"] as const) {
      const on = !w.gh[role];
      out.push([
        `${on ? "add" : "remove"} ${role} (closed)`,
        (x) => {
          const y: World = { ...setLabel(x, role, on), o: personSaid(x, role, on) };
          return deliver(y, {
            kind: on ? "labeled" : "unlabeled",
            role,
            updatedAt: y.gh.updatedAt,
            open: false,
            head: x.gh.head,
          });
        },
      ]);
    }
  }
  if (open) {
    out.cat = "heads";
    // A push to a PR in the queue leaves it in, as in the Rust: a re-queue that admitted it is done.
    const queuedNow = (x: World) =>
      x.lanes.main || x.lanes.release ? { ...x.o, requeue: null } : x.o;
    if (w.gh.head < MAX_HEAD) {
      out.push([
        "push",
        (x) => ({
          ...touch(x, { head: x.gh.head + 1 }),
          checks: x.checks.map((c, i) => (i === x.gh.head + 1 ? "pending" : c)),
          o: queuedNow(x),
        }),
      ]);
    }
    for (let back = 0; back < w.gh.head; back++) {
      out.push([
        `force-push back to h${back}`,
        (x) => ({ ...touch(x, { head: back }), o: queuedNow(x) }),
      ]);
    }
    out.cat = "life";
    out.push(["close", (x) => touch(x, { state: "closed" })]);
    out.push(["merged", (x) => touch(x, { state: "merged" })]);
    out.push(["retarget", (x) => touch(x, { base: x.gh.base === "main" ? "release" : "main" })]);
  }
  out.cat = "life";
  if (w.gh.state === "closed") {
    // Reopened, a PR is new, as in the Rust: the words are what GitHub has.
    out.push([
      "reopen",
      (x) => {
        const y = touch(x, { state: "open" });
        // Unseen closed, the queue knows nothing of it.
        if (!x.o.closedSeen) return y;
        const word = (on: boolean): Word => ({ by: "person", at: y.gh.updatedAt, on, shown: true });
        const o = newWord(newWord(x.o, "trigger", word(y.gh.trigger)), "failed", word(y.gh.failed));
        return {
          ...y,
          o: {
            ...o,
            against: [],
            personAt: x.now,
            writing: {},
            loose: { trigger: false, failed: false },
            closedSeen: false,
          },
        };
      },
    ]);
  }
  // CI.
  out.cat = "ci";
  if (w.checks[w.gh.head] === "pending") {
    out.push([
      "ci passed",
      (x) => ({ ...x, checks: x.checks.map((c, i) => (i === x.gh.head ? "passed" : c)) }),
    ]);
    out.push([
      "ci failed",
      (x) => ({ ...x, checks: x.checks.map((c, i) => (i === x.gh.head ? "failed" : c)) }),
    ]);
  }
  if (w.checks[w.gh.head] === "failed") {
    out.push([
      "ci rerun passed",
      (x) => ({ ...x, checks: x.checks.map((c, i) => (i === x.gh.head ? "passed" : c)) }),
    ]);
  }
  // Reads: now, lagging, taken now and applied later in any order.
  out.cat = "read";
  out.push(["tick", (x) => fresh(applyRead(tookRead(x), freshRead(x), ALL))]);
  for (const t of ALL)
    out.push([`sync ${t}`, (x) => fresh(applyRead(tookRead(x), freshRead(x), [t]))]);
  const lag = laggingRead(w);
  if (lag !== null) {
    out.push([
      "tick (lagging)",
      (x) => {
        const r = laggingRead(x) ?? freshRead(x);
        return applyRead(laggingTook(x, r), r, ALL);
      },
    ]);
  }
  out.cat = "late";
  if (w.reads.length < 1) {
    out.push(["take a read", (x) => ({ ...tookRead(x), reads: [...x.reads, freshRead(x)] })]);
    if (lag !== null) {
      out.push([
        "take a lagging read",
        (x) => {
          const r = laggingRead(x) ?? freshRead(x);
          return { ...laggingTook(x, r), reads: [...x.reads, r] };
        },
      ]);
    }
  }
  for (const [i] of w.reads.entries()) {
    out.push([
      `apply read ${i}`,
      (x) => applyRead({ ...x, reads: x.reads.filter((_, j) => j !== i) }, x.reads[i] as Read, ALL),
    ]);
  }
  // The git ref: read now, or taken now and applied later.
  out.cat = "ref";
  const refFree = w.now > w.o.refAt;
  const refNow = (x: World): World => ({ ...x, o: { ...x.o, refAt: x.now } });
  if (!merged && refFree) {
    out.push(["ref read", (x) => refRead(refNow(x), x.gh.head, x.now)]);
    if (w.refs.length < 1)
      out.push([
        "take a ref read",
        (x) => ({ ...refNow(x), refs: [{ head: x.gh.head, readAt: x.now }] }),
      ]);
  }
  for (const ref of w.refs) {
    out.push(["apply ref read", (x) => refRead({ ...x, refs: [] }, ref.head, ref.readAt)]);
  }
  // Webhooks delayed, then delivered, or delivered twice.
  out.cat = "hook";
  for (const hook of w.hooks) {
    out.push(["deliver webhook", (x) => deliver({ ...x, hooks: [] }, hook)]);
    out.push(["deliver webhook twice", (x) => deliver(deliver({ ...x, hooks: [] }, hook), hook)]);
  }
  // The re-queue pass: the head from the ref, then its checks; a verdict that failed is no event,
  // and the pass reads the head again. Taken now, or taken and applied later.
  out.cat = "requeue";
  if (open && refFree && w.checks[w.gh.head] === "passed") {
    out.push(["checks passed", (x) => verdict(refNow(x), { head: x.gh.head, readAt: x.now })]);
    if (w.verdicts.length < 1) {
      out.push([
        "take a verdict",
        (x) => ({ ...refNow(x), verdicts: [{ head: x.gh.head, readAt: x.now }] }),
      ]);
    }
  }
  for (const v of w.verdicts) {
    out.push(["apply verdict", (x) => verdict({ ...x, verdicts: [] }, v)]);
  }
  // A lane's job decides, on a read now or one that lags.
  out.cat = "lane";
  if ((w.lanes.main || w.lanes.release) && open) {
    for (const [i, r] of [freshRead(w), laggingRead(w)].entries()) {
      if (r === null) continue;
      const lagged = i === 0 ? "" : " (read lagging)";
      if (w.checks[w.gh.head] === "failed") {
        out.push([
          `eject for checks${lagged}`,
          (x) =>
            decideOut(
              x,
              r,
              { kind: "ejected", observed: observed(r), checksFailedAt: h(x.gh.head) },
              { trigger: false, failed: true },
              x.gh.head,
            ),
        ]);
      }
      out.push([
        `eject${lagged}`,
        (x) =>
          decideOut(
            x,
            r,
            { kind: "ejected", observed: observed(r), checksFailedAt: null },
            { trigger: false, failed: true },
            null,
          ),
      ]);
      out.push([
        `drop${lagged}`,
        (x) =>
          decideOut(x, r, { kind: "dropped", observed: observed(r) }, { trigger: false }, null),
      ]);
    }
  }
  // A stack's lane takes the PR in as a layer: it relays a person's word on another layer, onto a
  // layer no person has just taken the trigger off, as the Rust joins.
  out.cat = "join";
  if (open && !w.gh.trigger && w.o.joinable) {
    out.push([
      "join",
      (x) => {
        const r = freshRead(x);
        const y = apply(x, { kind: "joined", observed: observed(r) }, "a join");
        const o = queueSaid(y.o, { trigger: true, failed: false }, r.updatedAt, x.now);
        return { ...y, o: { ...o, against: [], retry: null, unread: false } };
      },
    ]);
  }
  // GitHub answers the first write due.
  out.cat = "write";
  if (writes(w.record, observed(freshRead(w)), w.now, T).length > 0) {
    for (const outcome of ["ok", "refused", "limited", "lost"] as const) {
      out.push([`write ${outcome}`, (x) => writeOutcome(x, outcome)]);
    }
  }
  // Both labels written in one pass: the first refused, the second meets the rate limit.
  if (writes(w.record, observed(freshRead(w)), w.now, T).length > 1) {
    out.push(["write refused, the other limited", (x) => limit(writeOutcome(x, "refused"))]);
  }
  // Time passes: a unit, or to the next attempt.
  out.cat = "time";
  out.push(["time", (x) => ({ ...x, now: x.now + 1 })]);
  if (w.record !== null && w.record.nextAt > w.now + 1) {
    out.push(["wait to the retry", (x) => ({ ...x, now: x.record?.nextAt ?? x.now })]);
  }
  return all.filter(([c]) => ALPHABET.has(c)).map(([, n, f]) => [n, f] as const);
};

const deliver = (w: World, hook: Hook): World => {
  let o = w.o;
  const on = hook.kind === "labeled";
  // A webhook delivered shows the change it tells of.
  const told = o.word[hook.role];
  if (told.by === "person" && told.at === hook.updatedAt && told.on === on) {
    o = {
      ...o,
      word: {
        ...o.word,
        [hook.role]: { ...told, shown: true, hooked: hook.updatedAt === w.gh.updatedAt },
      },
    };
  } else if (hook.updatedAt === w.gh.updatedAt) {
    // Of GitHub's newest state, it tells the queue a person's act no read could: as if just made.
    o = personSaid({ ...w, o }, hook.role, on, true, hook.updatedAt);
  }
  // What the queue now knows of the label. With no record yet, a webhook has nothing to tell.
  if (w.record === null)
    o = { ...o, word: { ...o.word, [hook.role]: { ...o.word[hook.role], hooked: false } } };
  else if (hook.updatedAt === w.gh.updatedAt) {
    o = {
      ...o,
      lastTaken: { ...o.lastTaken, [hook.role]: on },
      takenAt: { ...o.takenAt, [hook.role]: hook.updatedAt },
    };
  }
  // A relabel's webhook is the only word it gives: later than the last, it counts.
  if (hook.kind === "labeled" && hook.role === "trigger" && w.gh.trigger) {
    const word = o.word.trigger;
    const inWindow = w.o.writing.trigger === false && !w.o.based;
    if (inWindow && !word.on) o = { ...o, loose: { ...o.loose, trigger: true } };
    else if (hook.updatedAt > word.at && !word.on) {
      o = {
        ...newWord(o, "trigger", { by: "person", at: hook.updatedAt, on: true, shown: true }),
        against: [],
      };
    }
  }
  return apply(
    { ...w, o },
    {
      kind: hook.kind,
      role: hook.role,
      open: w.gh.state === "open",
      updatedAt: hook.updatedAt,
      head: h(hook.head),
    },
    "a webhook",
  );
};

// States, told apart up to what cannot matter.

/**
 * States told apart up to what cannot matter. Past times on the object's clock are kept as their
 * distances back from now, each gap capped at `GAP`: every comparison of them the module or the
 * oracle makes measures a span shorter than that. Times to come (a retry) are kept as how far off
 * they are. GitHub's clock is only ever compared for order: its times are kept as ranks.
 */
const canonical = (w: World): World => {
  const r = w.record;
  // The object's clock: past times as ranks against now, times to come as how far off.
  const ours = [
    w.now,
    w.gh.labelsAt,
    w.o.personAt,
    w.o.decidedAt,
    w.o.freshAt,
    w.o.wroteAt,
    w.o.refAt,
    w.o.basedAt,
    w.o.refApplied,
  ];
  if (r !== null)
    ours.push(
      r.asOf,
      r.decidedAt,
      r.knownAt,
      r.changedAt.trigger,
      r.changedAt.failed,
      r.wroteAt.trigger,
      r.wroteAt.failed,
      r.headAt,
    );
  for (const x of w.reads) ours.push(x.readAt);
  for (const x of w.refs) ours.push(x.readAt);
  for (const x of w.verdicts) ours.push(x.readAt);
  const past = [...new Set(ours.filter((t) => Number.isFinite(t) && t <= w.now))].sort(
    (a, b) => a - b,
  );
  // Each gap between past times kept up to `GAP`, past the largest constant any comparison adds:
  // a gap longer than that compares as any other.
  const at = new Map<number, number>();
  let v = 0;
  for (const [i, t] of past.entries()) {
    if (i > 0) v += Math.min(t - (past[i - 1] as number), GAP);
    at.set(t, v);
  }
  const zero = at.get(w.now) ?? 0;
  const m = (t: number): number =>
    Number.isFinite(t) && t <= w.now ? (at.get(t) as number) - zero : t;
  const ahead = (t: number): number => (t <= w.now ? 0 : t - w.now);
  // GitHub's clock: ranks against its newest time.
  const theirs = [
    w.gh.updatedAt,
    w.gh.updatedBefore,
    w.o.word.trigger.at,
    w.o.word.failed.at,
    w.o.freshUpdated,
    w.o.takenAt.trigger,
    w.o.takenAt.failed,
  ];
  if (r !== null) theirs.push(r.readUpdatedAt, r.hookUpdatedAt.trigger, r.hookUpdatedAt.failed);
  for (const x of w.reads) theirs.push(x.updatedAt);
  for (const x of w.hooks) theirs.push(x.updatedAt);
  const gh = [...new Set(theirs.filter(Number.isFinite))].sort((a, b) => a - b);
  const top = gh.indexOf(w.gh.updatedAt);
  const g = (t: number): number => (Number.isFinite(t) ? gh.indexOf(t) - top : t);
  const wd = (x: Word): Word => ({ ...x, at: g(x.at) });
  return {
    ...w,
    now: 0,
    gh: {
      ...w.gh,
      labelsAt: m(w.gh.labelsAt),
      updatedAt: g(w.gh.updatedAt),
      updatedBefore: g(w.gh.updatedBefore),
    },
    record:
      r === null
        ? null
        : {
            ...r,
            asOf: m(r.asOf),
            decidedAt: m(r.decidedAt),
            knownAt: m(r.knownAt),
            changedAt: { trigger: m(r.changedAt.trigger), failed: m(r.changedAt.failed) },
            wroteAt: { trigger: m(r.wroteAt.trigger), failed: m(r.wroteAt.failed) },
            readUpdatedAt: g(r.readUpdatedAt),
            hookUpdatedAt: {
              trigger: g(r.hookUpdatedAt.trigger),
              failed: g(r.hookUpdatedAt.failed),
            },
            headAt: m(r.headAt),
            nextAt: ahead(r.nextAt),
            unpinnedSince: r.unpinnedSince === null ? null : m(r.unpinnedSince),
          },
    reads: w.reads.map((x) => ({ ...x, readAt: m(x.readAt), updatedAt: g(x.updatedAt) })),
    refs: w.refs.map((x) => ({ ...x, readAt: m(x.readAt) })),
    verdicts: w.verdicts.map((x) => ({ ...x, readAt: m(x.readAt) })),
    hooks: w.hooks.map((x) => ({ ...x, updatedAt: g(x.updatedAt) })),
    o: {
      ...w.o,
      personAt: m(w.o.personAt),
      decidedAt: m(w.o.decidedAt),
      freshAt: m(w.o.freshAt),
      basedAt: m(w.o.basedAt),
      freshUpdated: g(w.o.freshUpdated),
      takenAt: { trigger: g(w.o.takenAt.trigger), failed: g(w.o.takenAt.failed) },
      wroteAt: m(w.o.wroteAt),
      refAt: m(w.o.refAt),
      refApplied: m(w.o.refApplied),
      retryAt: ahead(w.o.retryAt),
      word: { trigger: wd(w.o.word.trigger), failed: wd(w.o.word.failed) },
      wordTaken: { trigger: wd(w.o.word.trigger), failed: wd(w.o.word.failed) },
    },
  };
};
/** A state's identity: a digest of it, so a million states fit in memory. */
const key = (w: World) => createHash("sha1").update(JSON.stringify(w)).digest("base64");

// The properties.

const failures: Array<string> = [];
const flag = (what: string, path: () => ReadonlyArray<string>) => {
  if (failures.length < 25) failures.push(`${what}: ${path().join(" > ")}`);
};

/** The queue alone, GitHub taking every write, reads `settle` apart: where it comes to rest. */
const quiesce = (w: World): World | null => {
  let x: World = { ...w, reads: [], refs: [], hooks: [], verdicts: [] };
  let still = 0;
  for (let i = 0; i < 24; i++) {
    x = { ...x, now: Math.max(x.now + T.settle, x.record?.nextAt ?? 0) };
    const before = JSON.stringify([
      x.record?.want,
      x.record?.seen,
      x.record?.dirty,
      x.lanes,
      x.gh.trigger,
      x.gh.failed,
    ]);
    x = fresh(applyRead(tookRead(x), freshRead(x), ALL));
    if (x.gh.state !== "open") return x;
    if (writes(x.record, observed(freshRead(x)), x.now, T).length > 0) {
      x = writeOutcome(x, "ok");
      still = 0;
      continue;
    }
    const after = JSON.stringify([
      x.record?.want,
      x.record?.seen,
      x.record?.dirty,
      x.lanes,
      x.gh.trigger,
      x.gh.failed,
    ]);
    still = after === before ? still + 1 : 0;
    if (still >= 2) return x;
  }
  return null;
};

/** A person's actions, a read after each past `settle`, every write refused, webhooks lost. */
const byHand = (w: World, steps: ReadonlyArray<(x: World) => World | null>): World | null => {
  let x: World | null = { ...w, reads: [], refs: [], hooks: [], verdicts: [] };
  for (const s of steps) {
    if (x === null) return null;
    x = s({ ...x, now: x.now + T.settle });
    // Two reads, `settle` apart: what confirms a person's change.
    for (let i = 0; i < 2 && x !== null; i++) {
      const y: World = { ...x, now: x.now + T.settle };
      x = applyRead(y, freshRead(y), ALL);
    }
  }
  return x;
};
const hand = (role: Role, on: boolean) => (x: World) =>
  x.gh.state !== "open" || x.gh[role] === on
    ? null
    : { ...setLabel(x, role, on), o: personSaid(x, role, on) };
const reopen = (x: World) => {
  if (x.gh.state !== "closed") return x;
  const reopened = actions(x).find(([n]) => n === "reopen");
  return reopened === undefined ? x : reopened[1](x);
};
const wait = (x: World) => x;
const OUT_BY_HAND = [
  [wait, hand("trigger", false)],
  [hand("trigger", true), hand("trigger", false)],
];
const IN_BY_HAND = [
  [reopen, hand("trigger", true)],
  [reopen, hand("trigger", false), hand("trigger", true)],
  // After a decision of the queue's, a change made before a read has settled it is absorbed: a
  // person who waits for one gets it in.
  [reopen, wait, hand("trigger", true)],
  [reopen, wait, hand("trigger", false), hand("trigger", true)],
  // A re-queue GitHub keeps refusing: the person writes what it would.
  [reopen, wait, hand("failed", false)],
  [reopen, wait, hand("failed", false), hand("trigger", true)],
];

const properties = (w: World, path: () => ReadonlyArray<string>) => {
  const trunk = trunkOf(w);
  const r = reconcile(w.record, observed(freshRead(w)), w.now, T);
  // One lane at most, and only the PR's own trunk: the lanes take what `inQueue` names.
  if (w.lanes.main && w.lanes.release) flag("in two lanes", path);
  if (trunk !== null && trunk !== w.gh.base) flag("in on a trunk not its base", path);
  // Only an open PR is in, has writes, or keeps a record (a closed one: only its retry mark).
  if (w.gh.state !== "open" && trunk !== null) flag("in, not open", path);
  if (w.gh.state !== "open" && writes(w.record, observed(freshRead(w)), w.now, T).length > 0) {
    flag("a write on a PR not open", path);
  }
  if (w.gh.state === "merged" && r !== null) flag("a merged PR keeps a record", path);
  if (w.gh.state === "closed" && r !== null && r.failedAt === null)
    flag("a closed PR keeps more than its retry mark", path);
  // A retry mark only while the queue wants failed on: failed off, by anyone, ends it.
  if (
    w.record !== null &&
    w.record.why !== "closed" &&
    w.record.failedAt !== null &&
    !w.record.want.failed
  ) {
    flag("a retry mark with failed off", path);
  }
  // Never in at a head decided against, unless a person asked since.
  const calm = w.now >= w.o.personAt + 2 * T.settle;
  if (trunk !== null && w.o.against.includes(w.gh.head) && !w.o.loose.trigger && calm) {
    flag("in at a head decided against", path);
  }
  // In only on the last word: once it has settled, the trigger's last word is on.
  const word = w.o.word.trigger;
  // A person's word reaches the queue by a read `settle` after it, or by its webhook: until then,
  // the queue may still act on the word before.
  const settled = w.now >= w.o.personAt + 2 * T.settle;
  if (
    trunk !== null &&
    !target(w, "trigger") &&
    settled &&
    !w.o.loose.trigger &&
    w.gh.state === "open"
  ) {
    flag(`in though the last word (${word.by}) was out`, path);
  }
  // A re-queue the queue decided stands only at the head CI passed for.
  if (
    trunk !== null &&
    w.o.requeue !== null &&
    w.o.word.trigger.by === "queue" &&
    w.o.refHead !== null &&
    w.o.requeue !== w.o.refHead
  ) {
    flag("in on a re-queue for another head", path);
  }
  // A record nothing would miss: once reads have confirmed what GitHub shows, dropping it changes
  // nothing.
  if (w.record !== null && prunable(w.record, w.now, T)) {
    const settle = (x: World) => {
      let y: World = { ...x, reads: [], refs: [], hooks: [], verdicts: [] };
      for (let i = 0; i < 2; i++) {
        y = { ...y, now: y.now + T.settle };
        y = applyRead(y, freshRead(y), ALL);
      }
      const read = observed(freshRead(y));
      return JSON.stringify([
        inQueue(y.record, read, y.now, T),
        writes(y.record, read, y.now, T),
        y.record !== null && awaitsChecks(y.record),
      ]);
    };
    if (settle(w) !== settle({ ...w, record: null })) flag("pruned, it would differ", path);
  }
  // Liveness: the queue alone brings the labels to the last word on each, and rests.
  if (w.gh.state === "open") {
    const rested = quiesce(w);
    if (rested === null) flag("never comes to rest", path);
    else if (rested.gh.state === "open") {
      const want = { trigger: target(rested, "trigger"), failed: target(rested, "failed") };
      const loose = rested.o.loose;
      if (
        (!loose.trigger && rested.gh.trigger !== want.trigger) ||
        (!loose.failed && rested.gh.failed !== want.failed)
      ) {
        flag(
          `at rest at ${JSON.stringify([rested.gh.trigger, rested.gh.failed])}, the last word was ${JSON.stringify([want.trigger, want.failed])}`,
          path,
        );
      }
      if (!loose.trigger && (trunkOf(rested) !== null) !== want.trigger) {
        flag("at rest, in or out against the last word", path);
      }
      if (
        !loose.trigger &&
        !loose.failed &&
        rested.o.requeue !== null &&
        rested.o.saidRequeued !== 1
      ) {
        flag("a re-queue at rest, not said once", path);
      }
    }
    // A person can always get it out, and back in, by hand, every webhook lost.
    if (
      !OUT_BY_HAND.some((s) => {
        const x = byHand(w, s);
        return x !== null && trunkOf(x) === null;
      })
    ) {
      flag("a person cannot get it out", path);
    }
  }
  if (w.gh.state !== "merged") {
    if (
      !IN_BY_HAND.some((s) => {
        const x = byHand(w, s);
        return x !== null && trunkOf(x) !== null;
      })
    ) {
      flag("a person cannot get it back in", path);
    }
  }
  // Liveness of the backoff: not due before the literal wait, due once it has passed; with no
  // refusal since the last decision or returned write, due now.
  if (
    revealed(w) &&
    !w.o.loose.trigger &&
    !w.o.loose.failed &&
    w.gh.state === "open" &&
    w.record !== null
  ) {
    const read = observed(freshRead(w));
    const pending = (x: MembershipRecord | null) =>
      x !== null && JSON.stringify(x.want) !== JSON.stringify(x.seen);
    if (w.o.refusals > 0 && w.now < w.o.retryAt && writes(w.record, read, w.now, T).length > 0)
      flag("due before its backoff", path);
    const at = Math.max(w.now, w.o.retryAt);
    const then = { ...read, readAt: at };
    if (pending(reconcile(w.record, then, at, T)) && writes(w.record, then, at, T).length === 0) {
      flag("not due when its backoff has passed", path);
    }
  }
};

/** Breadth first to a fixpoint, each new state checked as it is found. */
const explore = (
  starts: ReadonlyArray<World>,
  visit: (w: World, path: () => ReadonlyArray<string>) => void,
  maxDepth = Number.POSITIVE_INFINITY,
) => {
  const parents = new Map<string, readonly [string | null, string]>();
  const path = (k: string) => () => {
    const out: Array<string> = [];
    for (let at: string | null = k; at !== null; ) {
      const [parent, action]: readonly [string | null, string] = parents.get(at) ?? [null, ""];
      out.unshift(action);
      at = parent;
    }
    return out;
  };
  let frontier: Array<World> = [];
  for (const [i, s] of starts.entries()) {
    const c = canonical(s);
    const k = key(c);
    if (parents.has(k)) continue;
    parents.set(k, [null, `#${i}`]);
    frontier.push(c);
    visit(c, path(k));
  }
  let depth = 0;
  while (frontier.length > 0) {
    const next: Array<World> = [];
    for (const world of frontier) {
      // For a mutation run: the first failure is enough.
      if (process.env.MODEL_FIRST && failures.length > 0) break;
      const from = key(world);
      for (const [name, act] of actions(world)) {
        const before = told.length;
        const to = canonical(act(world));
        if (told.length > before) {
          const what = told.splice(before);
          if (failures.length < 25)
            failures.push(`${what.join("; ")}: ${[...path(from)(), name].join(" > ")}`);
        }
        const k = key(to);
        if (parents.has(k)) continue;
        parents.set(k, [from, name]);
        if (parents.size > Number(process.env.MODEL_CAP ?? 1e9))
          throw new Error(`over ${parents.size} states at depth ${depth}`);
        next.push(to);
        visit(to, path(k));
      }
    }
    frontier = next;
    if (next.length > 0) depth += 1;
    if (process.env.MODEL_TRACE) console.log(`depth ${depth}: ${parents.size} states`);
    if (depth >= maxDepth) break;
  }
  return { states: parents.size, depth };
};

const start = (labels: Labels, checks: Check = "pending"): World => ({
  now: 0,
  gh: {
    ...labels,
    before: labels,
    labelsAt: Number.NEGATIVE_INFINITY,
    head: 0,
    state: "open",
    base: "main",
    updatedAt: -10,
    updatedBefore: -10,
  },
  checks: Array.from({ length: MAX_HEAD + 1 }, (_, i) => (i === 0 ? checks : "pending")),
  record: null,
  reads: [],
  refs: [],
  hooks: [],
  verdicts: [],
  lanes: { main: false, release: false },
  o: {
    word: {
      trigger: { by: "person", at: -10, on: labels.trigger, shown: true },
      failed: { by: "person", at: -10, on: labels.failed, shown: true },
    },
    lastTaken: labels,
    wordTaken: {
      trigger: { by: "person", at: -10, on: labels.trigger, shown: true },
      failed: { by: "person", at: -10, on: labels.failed, shown: true },
    },
    against: [],
    retry: null,
    refusals: 0,
    retryAt: 0,
    saidRequeued: 0,
    saidRefused: 0,
    requeue: null,
    personAt: Number.NEGATIVE_INFINITY,
    decidedAt: Number.NEGATIVE_INFINITY,
    writing: {},
    loose: { trigger: false, failed: false },
    freshAt: Number.NEGATIVE_INFINITY,
    wroteAt: Number.NEGATIVE_INFINITY,
    based: true,
    closedSeen: false,
    refAt: Number.NEGATIVE_INFINITY,
    joinable: true,
    returned: 0,
    showed: false,
    refHead: null,
    seconded: { trigger: false, failed: false },
    basedAt: Number.NEGATIVE_INFINITY,
    freshUpdated: Number.NEGATIVE_INFINITY,
    refApplied: Number.NEGATIVE_INFINITY,
    unsure: false,
    takenAt: { trigger: Number.NEGATIVE_INFINITY, failed: Number.NEGATIVE_INFINITY },
    unread: false,
    unsettled: false,
    acted: false,
  },
});

/** Every category: a named sequence may use any action. */
const EVERY: ReadonlyArray<Category> = [
  "labels",
  "heads",
  "life",
  "ci",
  "read",
  "late",
  "ref",
  "hook",
  "requeue",
  "lane",
  "join",
  "write",
  "time",
];
const IN = { trigger: true, failed: false };
const OUT_FAILED = { trigger: false, failed: true };
const IN_FAILING = () => {
  const w = start(IN);
  return { ...w, checks: w.checks.map((c, i) => (i === 0 ? ("failed" as const) : c)) };
};

/** The world after `path` from `from`, every action allowed: a start deep in the PR's life. */
/** Starts the module could not be played to: none, for the module as it is. */
const unbuilt: Array<string> = [];
/**
 * The state `path` leads to from `from`, played through the module; null if the module makes a
 * step impossible, so that a start never fails a mutant in place of a property.
 */
const after = (from: World, path: string): World | null => {
  ALPHABET = new Set(EVERY);
  let w = canonical(from);
  for (const name of path.split(" > ")) {
    const found = actions(w).find(([n]) => n === name);
    if (found === undefined) {
      unbuilt.push(`${path}: ${name}`);
      return null;
    }
    w = canonical(found[1](w));
  }
  told.length = 0;
  return w;
};
const EJECTED = "tick > eject for checks > write ok > write ok";
const REQUEUED = `${EJECTED} > push > ci passed > checks passed`;

/**
 * The explorations, each to its own fixpoint: what a person does to the labels against reads that
 * lag and arrive late and webhooks delayed or lost; heads, CI and the re-queue against ref reads
 * that arrive late; and the PR's life, closed, reopened, merged and retargeted.
 */
const EXPLORATIONS: ReadonlyArray<
  readonly [string, ReadonlyArray<Category>, ReadonlyArray<World | null>, number]
> = [
  [
    "labels",
    ["labels", "read", "late", "hook", "lane", "join", "write", "time"],
    [start({ trigger: true, failed: false }), start({ trigger: false, failed: true })],
    6,
  ],
  [
    "heads",
    ["heads", "ci", "read", "ref", "requeue", "lane", "write", "time"],
    [start({ trigger: true, failed: false }), start({ trigger: false, failed: true }, "failed")],
    8,
  ],
  [
    "life",
    ["life", "labels", "read", "lane", "write", "time"],
    [start({ trigger: true, failed: false }), start({ trigger: false, failed: true }, "failed")],
    6,
  ],
  [
    "requeue",
    ["labels", "heads", "ci", "read", "ref", "requeue", "lane", "write", "time"],
    [
      after(IN_FAILING(), EJECTED),
      after(IN_FAILING(), REQUEUED),
      after(IN_FAILING(), `${REQUEUED} > write ok > write ok > tick`),
      after(
        IN_FAILING(),
        "tick > eject for checks > write refused > wait to the retry > write refused > push > ci passed",
      ),
      after(
        IN_FAILING(),
        `${REQUEUED} > write ok > write ok > tick > push > ci failed > tick > eject for checks > write ok > write ok > push > ci passed`,
      ),
    ],
    5,
  ],
  [
    "settled",
    ["labels", "heads", "ci", "read", "ref", "requeue", "lane", "write", "time"],
    [
      // Warned, then a new decision refused once: its own warning is due.
      after(
        IN_FAILING(),
        "tick > eject for checks > write refused > wait to the retry > write refused > wait to the retry > write refused > push > ci passed > checks passed > write refused",
      ),
      // Ejected and settled: a person's changes count at once.
      after(IN_FAILING(), `${EJECTED} > time > time > tick`),
      after(IN_FAILING(), `${EJECTED} > time > time > tick > add trigger > tick`),
      // Queued again, written and settled.
      after(IN_FAILING(), `${REQUEUED} > write ok > write ok > time > time > tick`),
      // A person took failed off, read: the retry mark goes with it.
      after(
        IN_FAILING(),
        `${EJECTED} > time > time > tick > push > ci passed > remove failed (webhook lost) > tick`,
      ),
      // A person put the trigger on and took it off again: the retry mark stays.
      after(
        IN_FAILING(),
        `${EJECTED} > time > time > tick > add trigger (webhook lost) > tick > remove trigger > tick`,
      ),
      // Reopened after a person took failed off while closed: the retry mark kept, failed off.
      after(
        IN_FAILING(),
        `${EJECTED} > time > time > tick > close > tick > remove failed (closed) > reopen > tick > time > time > tick`,
      ),
      // Failed taken off and put back while closed: the retry mark went with it.
      after(
        IN_FAILING(),
        `${EJECTED} > time > time > tick > close > tick > remove failed (closed) > add failed (closed) > reopen > tick`,
      ),
      // Reopened with both labels after a person put the trigger on while closed: the mark kept.
      after(IN_FAILING(), `${EJECTED} > close > tick > add trigger (closed) > reopen > tick`),
    ],
    5,
  ],
];

const runModel = (only?: string) => {
  failures.length = 0;
  told.length = 0;
  const results: Array<{ name: string; states: number; depth: number; ms: number }> = [];
  for (const [name, alphabet, starts, depthOf] of EXPLORATIONS) {
    if (only !== undefined && only !== name) continue;
    ALPHABET = new Set(alphabet);
    const t0 = performance.now();
    const built = starts.filter((w): w is World => w !== null);
    const { states, depth } = explore(
      built,
      properties,
      Number(process.env.MODEL_DEPTH ?? depthOf),
    );
    results.push({ name, states, depth, ms: Math.round(performance.now() - t0) });
  }
  return { results, failures: [...failures] };
};

void NO_WORD;

/** Plays the actions named, printing each state: for a path a property flagged. */
const replay = (
  alphabet: ReadonlyArray<Category>,
  from: World,
  names: ReadonlyArray<string>,
): World => {
  ALPHABET = new Set(alphabet);
  let w = canonical(from);
  for (const name of names) {
    const found = actions(w).find(([n]) => n === name);
    if (found === undefined)
      throw new Error(
        `${name} not possible; possible: ${actions(w)
          .map(([n]) => n)
          .join(", ")}`,
      );
    w = canonical(found[1](w));
    console.log(
      name,
      JSON.stringify({
        gh: [w.gh.trigger, w.gh.failed, w.gh.updatedAt],
        rec: w.record && {
          why: w.record.why,
          failedAt: w.record.failedAt,
          retry: w.o.retry,
          head: w.record.head,
          want: w.record.want,
          seen: w.record.seen,
          dirty: w.record.dirty,
          known: [w.record.readUpdatedAt, w.record.hookUpdatedAt],
          knownAt: w.record.knownAt,
          decidedAt: w.record.decidedAt,
          wroteAt: w.record.wroteAt,
          changedAt: w.record.changedAt,
        },
        o: {
          word: w.o.word,
          based: w.o.based,
          loose: w.o.loose,
          requeue: w.o.requeue,
          returned: w.o.returned,
          showed: w.o.showed,
          refApplied: w.o.refApplied,
          now: w.now,
        },
      }),
    );
  }
  return w;
};

/**
 * The review's holes (H) and the re-check's bugs (B), each as the sequence that showed it, every
 * property checked at every step. Each broke a property on 94940a2b, as the review's repros show;
 * the explorations reach most of them, and these keep them named.
 */
const SEQUENCES: ReadonlyArray<readonly [string, World, string]> = [
  [
    "H1 a read taken before an eject, applied after",
    start(IN),
    "tick > take a read > eject > apply read 0",
  ],
  [
    "H1 a lagging read after the eject's writes",
    start(IN),
    "tick > eject > write ok > write ok > tick (lagging)",
  ],
  [
    "H1 a read from before a merge, applied after it",
    start(IN),
    "tick > take a read > merged > tick > apply read 0",
  ],
  ["H1 a lagging read after a drop's write", start(IN), "tick > drop > write ok > tick (lagging)"],
  [
    "H2 a ref read from before the rebase, applied after the eject",
    IN_FAILING(),
    "tick > take a ref read > time > push > ci failed > eject for checks > write ok > write ok > apply ref read > time > ref read",
  ],
  [
    "H2 force-pushed back to the head that passed",
    start(IN, "passed"),
    "tick > push > ci failed > eject for checks > write ok > write ok > time > force-push back to h0 > checks passed",
  ],
  [
    "H3 the queue's own push on an unwritten re-queue",
    IN_FAILING(),
    "tick > eject for checks > write ok > write ok > push > ci passed > checks passed > write ok > write refused > tick > push > tick",
  ],
  [
    "H4 a delayed labeled webhook after an eject",
    start(OUT_FAILED),
    "add trigger (webhook later) > tick > eject > deliver webhook",
  ],
  [
    "H4 a delayed labeled webhook after a person took it off",
    start(OUT_FAILED),
    "add trigger (webhook later) > tick > remove trigger > tick > deliver webhook",
  ],
  [
    "H4 a webhook delivered twice",
    start(OUT_FAILED),
    "add trigger (webhook later) > tick > remove trigger > deliver webhook twice",
  ],
  ["H5 a closed PR keeps no record", start(IN), "tick > remove trigger > close > tick"],
  [
    "H6 a labeled webhook on a merged PR",
    start(OUT_FAILED),
    "add trigger (webhook later) > merged > deliver webhook",
  ],
  [
    "H6 a decision on a merged PR's stale read",
    start(IN),
    "tick > take a read > merged > apply read 0",
  ],
  [
    "H7 failed taken off, then a push, on an unwritten re-queue",
    IN_FAILING(),
    "tick > eject for checks > write ok > write ok > push > ci passed > checks passed > write refused > remove failed > push > tick",
  ],
  [
    "H8 failed added on an unwritten eject, webhook delivered",
    IN_FAILING(),
    "tick > eject for checks > write refused > time > add failed > tick",
  ],
  [
    "H8 failed added on an unwritten eject, webhook lost",
    IN_FAILING(),
    "tick > eject for checks > write refused > time > add failed (webhook lost) > tick",
  ],
  [
    "B1a an eject after a push, its write refused",
    start(IN),
    "tick > push > eject > write refused > tick > wait to the retry > write refused > tick",
  ],
  [
    "B1b retargeted while the eject's write is refused",
    start(IN),
    "tick > eject > write refused > retarget > sync release > tick",
  ],
  [
    "B1d an eject for checks after a push, refused",
    IN_FAILING(),
    "tick > push > ci failed > eject for checks > write refused > tick",
  ],
  [
    "B2 a re-queue whose failed is always refused",
    IN_FAILING(),
    "tick > eject for checks > write ok > write ok > push > ci passed > checks passed > write ok > write refused > wait to the retry > write refused > wait to the retry > write refused > wait to the retry > write refused > tick",
  ],
  [
    "B3 an unwritten eject, a push, a sync",
    start(IN),
    "tick > eject > write refused > push > sync main",
  ],
  [
    "B5 a read between the eject's two writes",
    IN_FAILING(),
    "tick > eject for checks > write ok > tick > write ok > push > ci passed > checks passed",
  ],
  [
    "B6 a half-written re-queue, then a push",
    IN_FAILING(),
    "tick > eject for checks > write ok > write ok > push > ci passed > checks passed > write ok > write refused > push > tick",
  ],
  [
    "B7 a re-queue's writes lost",
    IN_FAILING(),
    "tick > eject for checks > write ok > write ok > push > ci passed > checks passed > write lost > tick",
  ],
  [
    "B8 trigger added to a failed PR, then taken off",
    start(OUT_FAILED),
    "tick > add trigger > tick > remove trigger > tick",
  ],
  [
    "B9 a refused write waits across reads",
    start(IN),
    "tick > eject > write refused > tick > tick > time > tick",
  ],
  [
    "B10 an eject's write refused, then closed",
    start(IN),
    "tick > eject > write ok > write refused > close > time > tick",
  ],
  [
    "B10 an eject's write refused, then merged",
    start(IN),
    "tick > eject > write ok > write refused > merged > time > tick",
  ],
  [
    "reopened, a new PR with its retry mark",
    IN_FAILING(),
    "tick > eject for checks > write ok > write ok > close > tick > reopen > tick > push > ci passed > checks passed",
  ],
];

/** Plays a named sequence, every property checked at every step; what broke. */
const playSequence = (from: World, names: ReadonlyArray<string>): ReadonlyArray<string> => {
  failures.length = 0;
  told.length = 0;
  ALPHABET = new Set(EVERY);
  let w = canonical(from);
  const done: Array<string> = [];
  properties(w, () => done);
  for (const name of names) {
    const found = actions(w).find(([n]) => n === name);
    if (found === undefined)
      throw new Error(
        `${name} not possible after ${done.join(" > ")}; possible: ${actions(w)
          .map(([n]) => n)
          .join(", ")}`,
      );
    w = canonical(found[1](w));
    done.push(name);
    if (told.length > 0) failures.push(`${told.splice(0).join("; ")}: ${done.join(" > ")}`);
    const at = [...done];
    properties(w, () => at);
  }
  return [...failures];
};

describe("membership model", () => {
  if (process.env.MODEL_REPLAY !== undefined) {
    it("replays", () => {
      const [name, ...path] = (process.env.MODEL_REPLAY ?? "").split(" > ");
      const exploration = EXPLORATIONS.find(([n]) => n === name);
      if (exploration === undefined) throw new Error(name);
      const w = replay(
        exploration[1],
        exploration[2][Number(process.env.MODEL_START ?? 0)] as World,
        path,
      );
      properties(w, () => path);
      console.log("flags", JSON.stringify([...failures, ...told]));
      for (const steps of IN_BY_HAND) {
        let x: World | null = { ...w, reads: [], refs: [], hooks: [], verdicts: [] };
        for (const s of steps) {
          if (x === null) break;
          x = s({ ...x, now: x.now + T.settle });
          for (let i = 0; i < 2 && x !== null; i++) {
            const y: World = { ...x, now: x.now + T.settle };
            x = applyRead(y, freshRead(y), ALL);
            console.log(
              "  hand",
              JSON.stringify({
                gh: [x.gh.trigger, x.gh.failed, x.gh.updatedAt],
                rec: x.record && {
                  why: x.record.why,
                  want: x.record.want,
                  seen: x.record.seen,
                  dirty: x.record.dirty,
                  known: [x.record.readUpdatedAt, x.record.hookUpdatedAt],
                  knownAt: x.record.knownAt,
                  decidedAt: x.record.decidedAt,
                  asOf: x.record.asOf,
                },
              }),
            );
          }
        }
        console.log("hand result", x === null ? null : trunkOf(x));
      }
    });
  }
  for (const [name, from, path] of SEQUENCES) {
    it(name, () => {
      expect(playSequence(from, path.split(" > "))).toEqual([]);
    });
  }
  it("every start plays through the module", () => {
    expect(unbuilt).toEqual([]);
  });
  for (const [name] of EXPLORATIONS) {
    // The explorations take tens of seconds each; a mutant may take longer to fail.
    it(`${name}: every property on every reachable state, every interleaving`, {
      timeout: 600_000,
    }, () => {
      const { results, failures: found } = runModel(name);
      for (const r of results)
        console.log(
          `membership model, ${r.name}: ${r.states} states, depth ${r.depth}, ${r.ms} ms`,
        );
      expect(found).toEqual([]);
      expect(results[0]?.states ?? 0).toBeGreaterThan(100);
    });
  }
});
