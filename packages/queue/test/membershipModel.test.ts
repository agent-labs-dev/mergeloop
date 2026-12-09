// Membership, model-checked. One PR on GitHub (labels, state, head, CI per head, a fork or not,
// webhooks on or off, a stack layer or not), the lane's use of it, reads that lag or arrive
// late, label writes answered late, refused or lost, and the people who label it, explored
// breadth first to a fixpoint under every interleaving.
//
// Bounds: each start spends at most a few people's acts, queue decisions and reads taken (its
// `budget`); writes, answers, lane syncs and time are unbounded. Reads are applied in the instant
// they are taken (W1: a step is shorter than `settle`), two heads, `settle` 1, backoff 1 then 2.
// The record is small (about 1,200 distinct values); the size is the world's. Rate limits are
// rows only.
//
// Independence: the oracle keeps the world's history only: what people did, what the queue
// decided, what GitHub answered, which reads were taken when and of what. It never reads the
// record (it is opaque here: only hashed) and calls the module's exported functions only to ask
// what the queue would do. The same properties run against wrong modules, each of which must fail
// the properties named beside it.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ForkPin } from "../src/ForkPin.ts";
import * as Pins from "../src/ForkPin.ts";
import type {
  Labels,
  MembershipEvent,
  MembershipRecord,
  Next,
  Observed,
  Role,
  Say,
  Timing,
  Write,
} from "../src/Membership.ts";
import * as Real from "../src/Membership.ts";

// ---------------------------------------------------------------------------------------------
// The module under test, as the wiring sees it.

interface Impl {
  readonly step: (r: MembershipRecord | null, e: MembershipEvent, now: number, t: Timing) => Next;
  readonly inQueue: (r: MembershipRecord | null, o: Observed, t: Timing) => string | null;
  readonly writes: (r: MembershipRecord | null, o: Observed, now: number) => ReadonlyArray<Write>;
  readonly nextWriteAt: (r: MembershipRecord | null, o: Observed, now: number) => number | null;
  readonly settlesAt: (r: MembershipRecord | null, t: Timing) => number | null;
  readonly awaitsChecks: (
    r: MembershipRecord | null,
    o: Observed,
    head: string,
    t: Timing,
  ) => boolean;
  readonly prunable: (r: MembershipRecord | null) => boolean;
  readonly judgePin: typeof Pins.judgePin;
  readonly pinLabeled: typeof Pins.pinLabeled;
}

const REAL: Impl = {
  step: Real.step,
  inQueue: Real.inQueue,
  writes: Real.writes,
  nextWriteAt: Real.nextWriteAt,
  settlesAt: Real.settlesAt,
  awaitsChecks: Real.awaitsChecks,
  prunable: Real.prunable,
  judgePin: Pins.judgePin,
  pinLabeled: Pins.pinLabeled,
};

const T: Timing = { settle: 1, firstBackoff: 1, ceiling: 2, warnAfter: 2, pinWait: 2 };
/** The literal waits after one, two, three... refusals in a row. */
const WAIT = [0, 1, 2, 2];
/** The DO's clock starts here, so a time is never mistaken for a count. */
const T0 = 1_000;
/** A read the step that took it did not apply in this long is never applied (W1). */
const READ_LIFE = 0;
/** How far in the past a time still tells anything (settle + READ_LIFE + 1): older ones are alike. */
const PAST = 2;
const HEADS = 2;
/** The search stops here rather than run out of memory. */
const CAP = 3_000_000;
const BASE = "main";
const h = (n: number) => `h${n}`;

// ---------------------------------------------------------------------------------------------
// The world.

type State = Observed["state"];
type Ci = "pending" | "passed" | "failed";

interface Gh {
  readonly trigger: boolean;
  readonly failed: boolean;
  readonly state: State;
  readonly head: number;
  /** The labels before the last change to them, and when it happened. */
  readonly prev: Labels;
  readonly changedAt: number;
}

interface Read {
  readonly labels: Labels;
  readonly state: State;
  readonly readAt: number;
  /** A replica behind by more than `settle`. */
  readonly beyond: boolean;
}

interface Inflight {
  readonly role: Role;
  readonly value: boolean;
  /** A newer decision was made since it was sent. */
  readonly stale: boolean;
  readonly landed: boolean;
}

/** The world's history, as the oracle keeps it. Nothing here is read off the record. */
interface Oracle {
  /** The latest decision's labels, its time, and whether it is a re-queue. */
  readonly wants: Partial<Labels>;
  readonly decidedAt: number;
  readonly requeue: boolean;
  /** When each of the latest decision's writes was answered, by GitHub's ok. */
  readonly answered: Partial<Record<Role, number>>;
  /** Labels of it a read started `settle` after its answer has been applied for. */
  readonly ended: Partial<Record<Role, true>>;
  /** The head whose checks failed, set by an ejection for checks; when it was set. */
  readonly mark: number | null;
  readonly markAt: number;
  /** A replica beyond `settle` was applied: the mark may be lost to it (the stated limit). */
  readonly excused: boolean;
  /** GitHub's labels as the last word: a person's act, or the latest decision's landing. */
  readonly expect: Labels;
  /** A person changed the label after the latest decision's write of it was answered. */
  readonly personAfter: Partial<Record<Role, true>>;
  /** Refusals in a row of the latest decision, and when it may write again. */
  readonly refusals: number;
  readonly retryAt: number;
  /** What the module said for the latest decision, and whether its warning was due yet. */
  readonly saidRefused: number;
  readonly warned: boolean;
  readonly saidRequeued: number;
  /** Fork: payload heads of labeled webhooks delivered; the head it joined at with webhooks off. */
  readonly delivered: ReadonlyArray<number>;
  readonly joinedAt: number | null;
}

interface World {
  readonly now: number;
  readonly gh: Gh;
  readonly ci: ReadonlyArray<Ci>;
  readonly fork: boolean;
  readonly webhooks: boolean;
  readonly layer: boolean;
  readonly record: MembershipRecord | null;
  readonly pin: ForkPin | null;
  readonly lane: boolean;
  readonly reads: ReadonlyArray<Read>;
  /** The git ref read for the re-queue pass; whether an ejection came after it was taken. */
  readonly ref: Ref | null;
  readonly inflight: Inflight | null;
  readonly hook: number | null;
  /** What is left of the bounds on people's acts, the queue's decisions and reads taken. */
  readonly budget: Budget;
  readonly o: Oracle;
}

interface Budget {
  readonly person: number;
  readonly decide: number;
  readonly read: number;
}

const ORACLE: Oracle = {
  wants: {},
  decidedAt: 0,
  requeue: false,
  answered: {},
  ended: {},
  mark: null,
  markAt: 0,
  excused: false,
  expect: { trigger: false, failed: false },
  personAfter: {},
  refusals: 0,
  retryAt: 0,
  saidRefused: 0,
  saidRequeued: 0,
  warned: false,
  delivered: [],
  joinedAt: null,
};

interface Start {
  readonly name: string;
  readonly labels: Labels;
  readonly fork?: boolean;
  readonly webhooks?: boolean;
  readonly layer?: boolean;
  readonly ci?: ReadonlyArray<Ci>;
  /** The bounds for this start: people's acts, the queue's decisions, reads taken. */
  readonly budget: Budget;
}

/** A start, built by the test: GitHub as people left it, the queue knowing nothing yet. */
const start = (s: Start): World => ({
  now: T0,
  gh: { ...s.labels, state: "open", head: 0, prev: s.labels, changedAt: T0 - PAST },
  ci: s.ci ?? ["failed", "pending"],
  fork: s.fork ?? false,
  webhooks: s.webhooks ?? true,
  layer: s.layer ?? false,
  record: null,
  pin: null,
  lane: false,
  reads: [],
  ref: null,
  inflight: null,
  hook: null,
  budget: s.budget,
  o: { ...ORACLE, expect: s.labels },
});

const IN = { trigger: true, failed: false };
const OUT = { trigger: false, failed: false };
const STARTS: ReadonlyArray<Start> = [
  { name: "queued by a person, CI failing", labels: IN, budget: { person: 2, decide: 2, read: 1 } },
  // Two reads pending at once, each applied after what came between.
  {
    name: "queued by a person, two late reads",
    labels: IN,
    budget: { person: 1, decide: 2, read: 2 },
  },
  {
    name: "a stack layer, CI failing",
    labels: IN,
    layer: true,
    budget: { person: 1, decide: 3, read: 1 },
  },
  {
    name: "a stack layer, out",
    labels: OUT,
    layer: true,
    ci: ["passed", "pending"],
    budget: { person: 2, decide: 2, read: 1 },
  },
  {
    name: "a fork, webhooks on",
    labels: OUT,
    fork: true,
    budget: { person: 2, decide: 1, read: 1 },
  },
  {
    name: "a fork, webhooks off",
    labels: IN,
    fork: true,
    webhooks: false,
    budget: { person: 2, decide: 1, read: 1 },
  },
];

const labelsOf = (g: Gh): Labels => ({ trigger: g.trigger, failed: g.failed });
const fresh = (w: World): Observed => ({
  labels: labelsOf(w.gh),
  state: w.gh.state,
  base: BASE,
  fork: w.fork,
  readAt: w.now,
});
const observedOf = (w: World, r: Read): Observed => ({
  labels: r.labels,
  state: r.state,
  base: BASE,
  fork: w.fork,
  readAt: r.readAt,
});

// ---------------------------------------------------------------------------------------------
// The oracle's rules, on the world's history.

/** The latest decision's value for `role` that a read started at `readAt` may not overturn. */
const heldBy = (o: Oracle, role: Role, readAt: number): boolean | undefined => {
  const value = o.wants[role];
  if (value === undefined || o.ended[role]) return undefined;
  const at = o.answered[role];
  return at === undefined || readAt < at + T.settle ? value : undefined;
};
/** The latest decision takes the PR in, and is not over. */
const admitting = (o: Oracle): boolean =>
  o.wants.trigger === true &&
  (["trigger", "failed"] as const).some((r) => o.wants[r] !== undefined && !o.ended[r]);
const allAnswered = (o: Oracle): boolean =>
  (["trigger", "failed"] as const).every(
    (r) => o.wants[r] === undefined || o.answered[r] !== undefined,
  );

/** Each property broken, with the first path found to it. */
let failures = new Map<string, string>();
let path: () => string = () => "";
const flag = (what: string) => {
  if (!failures.has(what)) failures.set(what, path());
};

let M: Impl = REAL;

/** The queue decides: the oracle notes the decision, then the module hears of it. */
const decided = (
  w: World,
  event: MembershipEvent,
  wants: Partial<Labels>,
  requeue = false,
): World => {
  const next = M.step(w.record, event, w.now, T);
  const o: Oracle = {
    ...w.o,
    wants,
    decidedAt: w.now,
    requeue,
    answered: {},
    ended: {},
    personAfter: {},
    refusals: 0,
    retryAt: 0,
    saidRefused: 0,
    saidRequeued: 0,
    warned: false,
  };
  const inflight = w.inflight === null ? null : { ...w.inflight, stale: true };
  return hear({ ...w, inflight, o }, next);
};

/** What the module said, counted for the latest decision. */
const hear = (w: World, next: Next, allowed: ReadonlyArray<Say> = []): World => {
  let o = w.o;
  for (const say of next.say) {
    // Only a re-queue's last answer may say "requeued", only a refusal "refused".
    if (!allowed.includes(say)) flag(`said "${say}" when nothing called for it`);
    if (say === "refused") o = { ...o, saidRefused: o.saidRefused + 1 };
    if (say === "requeued") o = { ...o, saidRequeued: o.saidRequeued + 1 };
  }
  if (o.saidRefused > 1 || o.saidRequeued > 1) flag("said twice for one decision");
  return { ...w, record: next.record, o };
};

/** A read applied: the module steps on it, the oracle notes what it ends, and P3 is checked. */
const applyRead = (w: World, r: Read): World => {
  const observed = observedOf(w, r);
  const x = hear(w, M.step(w.record, { kind: "observed", observed }, w.now, T));
  // Every label the record still holds after a read is one that read cannot overturn: answered
  // no sooner than `settle` before it, or still pending.
  const settles = M.settlesAt(x.record, T);
  if (r.state === "open" && settles !== null && settles <= r.readAt)
    flag("a label held past the read that ends it");
  let o = x.o;
  if (r.state === "merged") o = { ...o, wants: {}, ended: {}, mark: null };
  if (r.state === "closed" && r.readAt > o.decidedAt) o = { ...o, wants: {} };
  // P3: the latest decision holds against a read started before its answer and `settle` after.
  if (r.state === "open") {
    const trigger = heldBy(o, "trigger", r.readAt);
    const queued = M.inQueue(x.record, observed, T) !== null;
    if (trigger === false && queued) flag("an ejection overturned by a read before it settled");
    if (trigger === true && allAnswered(o) && !queued)
      flag("an admission GitHub showed overturned by a read");
    if (trigger === true && !allAnswered(o) && queued) flag("in before GitHub shows the admission");
  }
  for (const role of ["trigger", "failed"] as const) {
    const at = o.answered[role];
    if (at !== undefined && r.readAt >= at + T.settle)
      o = { ...o, ended: { ...o.ended, [role]: true } };
  }
  // A person's opt-out, seen: both labels off, neither held, nothing being taken in.
  const off = !r.labels.trigger && !r.labels.failed;
  const holds =
    heldBy(o, "failed", r.readAt) !== undefined || heldBy(o, "trigger", r.readAt) !== undefined;
  if (off && !holds && !admitting(o) && r.state !== "merged") {
    // A replica lagging past settle that shows both off ends the mark as an opt-out would: the
    // stated limit, possible only when an ejection's trigger is written before its failed.
    o = { ...o, mark: null, excused: o.excused || (r.beyond && o.mark !== null) };
  }
  return { ...x, o };
};

/** GitHub changes a label: a person, or a write landing. */
const setLabel = (w: World, role: Role, value: boolean): World => ({
  ...w,
  gh: { ...w.gh, prev: labelsOf(w.gh), changedAt: w.now, [role]: value },
});

const personSets = (w: World, role: Role, value: boolean): World => {
  const x = setLabel(w, role, value);
  const after = w.o.answered[role] !== undefined;
  return {
    ...x,
    o: {
      ...x.o,
      expect: { ...x.o.expect, [role]: value },
      personAfter: after ? { ...x.o.personAfter, [role]: true } : x.o.personAfter,
    },
  };
};

/**
 * A write lands on GitHub, and is the last word on its label, unless the latest decision wants
 * that label otherwise: then it is a stale write the queue must undo.
 */
const lands = (w: World, f: Inflight): World => {
  const x = setLabel(w, f.role, f.value);
  const wanted = w.o.wants[f.role];
  if (f.stale && wanted !== undefined && wanted !== f.value) return x;
  return { ...x, o: { ...x.o, expect: { ...x.o.expect, [f.role]: f.value } } };
};

/** GitHub's answer to the write in flight. */
const answer = (w: World, kind: "written" | "refused" | "lost" | "limited"): World => {
  const f = w.inflight;
  if (f === null) return w;
  const event: MembershipEvent =
    kind === "limited" ? { kind, until: w.now + 1 } : { kind, role: f.role, value: f.value };
  // The answer counts for the latest decision if it wants that value, whichever decision sent it.
  const current = w.o.wants[f.role] === f.value;
  const allowed: ReadonlyArray<Say> =
    kind === "written" && current && w.o.requeue
      ? ["requeued"]
      : kind === "refused" && current
        ? ["refused"]
        : [];
  let x = hear({ ...w, inflight: null }, M.step(w.record, event, w.now, T), allowed);
  let o = x.o;
  if (kind === "written" && current) {
    o = { ...o, answered: { ...o.answered, [f.role]: w.now }, refusals: 0, retryAt: 0 };
    // Landed while stale, answered after a decision that wants it: the last word, if still shown.
    if (w.gh[f.role] === f.value) o = { ...o, expect: { ...o.expect, [f.role]: f.value } };
    // Taken in, every write answered: GitHub shows it, and the mark is done with.
    if (o.wants.trigger === true && allAnswered(o)) o = { ...o, mark: null };
    if (o.requeue && allAnswered(o) && o.saidRequeued !== 1)
      flag("a re-queue GitHub shows, not said once");
  }
  if (kind === "written" && current && o.requeue && !allAnswered(o) && o.saidRequeued !== 0) {
    flag("a re-queue said before GitHub shows it");
  }
  if (kind === "refused" && current) {
    // Past the warning, more refusals in a row change nothing: the wait is at its ceiling.
    const refusals = Math.min(o.refusals + 1, T.warnAfter + 1);
    o = { ...o, refusals, retryAt: Math.max(o.retryAt, w.now + (WAIT[refusals] ?? 2)) };
    // Warned once a decision: the first time its refusals in a row reach the warning.
    const due = refusals >= T.warnAfter && !o.warned;
    const said = x.o.saidRefused - w.o.saidRefused;
    if (due && said !== 1) flag("not warned at the warning");
    if (!due && said !== 0) flag("warned when not due");
    o = { ...o, warned: o.warned || due };
  }
  if (kind === "lost" && current) o = { ...o, retryAt: Math.max(o.retryAt, w.now + T.settle) };
  if (kind === "limited") o = { ...o, retryAt: Math.max(o.retryAt, w.now + 1) };
  x = { ...x, o };
  return x;
};

/** The lane's sync on a fresh read, with the git ref read beside it (W1, W3). */
const tick = (w: World): World => {
  let x = applyRead(
    { ...w, reads: [] },
    { labels: labelsOf(w.gh), state: w.gh.state, readAt: w.now, beyond: false },
  );
  x = hear(x, M.step(x.record, { kind: "headRead", head: h(x.gh.head), readAt: x.now }, x.now, T));
  const observed = fresh(x);
  if (observed.state !== "open")
    return { ...x, lane: false, pin: null, o: { ...x.o, joinedAt: null } };
  const wanted = M.inQueue(x.record, observed, T) !== null;
  if (!wanted) {
    const pin = x.pin === null ? null : { ...x.pin, accepted: [], waitingSince: null };
    return { ...x, lane: false, pin, o: { ...x.o, joinedAt: null } };
  }
  if (!x.fork) return { ...x, lane: true };
  const judged = M.judgePin(
    x.pin ?? Pins.NO_PIN,
    { head: h(x.gh.head), inLane: x.lane, webhooks: x.webhooks, now: x.now },
    T,
  );
  if (judged.verdict === "keep" || judged.verdict === "join") {
    const allowed = x.webhooks ? x.o.delivered.includes(x.gh.head) : (x.o.joinedAt ?? x.gh.head);
    if (x.webhooks ? !allowed : allowed !== x.gh.head)
      flag("a fork in the lane at a head nobody queued");
    const joinedAt = x.o.joinedAt ?? x.gh.head;
    return { ...x, lane: true, pin: judged.pin, o: { ...x.o, joinedAt } };
  }
  // P6: a fork's labeled webhook pins the head it carried, whatever came first.
  if (x.webhooks && !x.lane && x.o.delivered.includes(x.gh.head))
    flag("a fork not let in at the head its label went on at");
  if (judged.verdict === "wait") return { ...x, lane: false, pin: judged.pin };
  const y = decided({ ...x, lane: false, pin: judged.pin }, { kind: "dropped" }, dropWants(x.o));
  return { ...y, o: { ...y.o, joinedAt: null } };
};

/** A drop: trigger off, and failed on while a retry mark stands. */
const dropWants = (o: Oracle): Partial<Labels> =>
  o.mark === null ? { trigger: false } : { trigger: false, failed: true };

/** The re-queue pass on a ref read: checks passed on its head. */
interface Ref {
  readonly head: number;
  readonly readAt: number;
  readonly beforeEject: boolean;
}

const verdict = (w: World, ref: Ref): World => {
  const observed = fresh(w);
  const before = M.writes(w.record, observed, w.now);
  const next = M.step(
    w.record,
    { kind: "checksPassed", head: h(ref.head), readAt: ref.readAt, observed },
    w.now,
    T,
  );
  const changed = JSON.stringify(next.record) !== JSON.stringify(w.record);
  const after = M.writes(next.record, observed, w.now);
  const requeued =
    changed &&
    after.some((x) => x.role === "trigger" && x.value) &&
    !before.some((x) => x.role === "trigger" && x.value);
  if (!requeued) return hear(w, next);
  // P7: only a mark, for another head, read after the ejection that set it, never a fork.
  const o = w.o;
  if (o.mark === null) flag("re-queued with no retry mark");
  else if (ref.head === o.mark) flag("re-queued on the head that failed");
  else if (ref.beforeEject) flag("re-queued on a ref read older than the ejection");
  if (w.fork) flag("a fork re-queued");
  if (w.gh.state !== "open") flag("re-queued, not open");
  const x = decided(
    w,
    { kind: "checksPassed", head: h(ref.head), readAt: ref.readAt, observed },
    {
      trigger: true,
      failed: false,
    },
    true,
  );
  return x;
};

// ---------------------------------------------------------------------------------------------
// What can happen.

type Action = readonly [string, (w: World) => World];

const actions = (w: World): ReadonlyArray<Action> => {
  const out: Array<Action> = [];
  const open = w.gh.state === "open";
  const push = (name: string, f: (w: World) => World) => out.push([name, f]);
  // People.
  if (w.gh.state !== "merged") {
    for (const role of ["trigger", "failed"] as const) {
      const value = !w.gh[role];
      const name = `${value ? "add" : "remove"} ${role}`;
      if (role === "trigger" && value && w.fork && w.webhooks && open) {
        push(name, (x) => ({ ...personSets(x, role, value), hook: x.gh.head }));
        push(`${name} (webhook lost)`, (x) => personSets(x, role, value));
      } else push(name, (x) => personSets(x, role, value));
    }
    if (open && w.gh.trigger) {
      // Off and on again within one GitHub second: only the time of the change moves.
      push("relabel trigger", (x) => personSets(personSets(x, "trigger", false), "trigger", true));
    }
  }
  if (open && w.gh.head + 1 < HEADS)
    push("push", (x) => ({ ...x, gh: { ...x.gh, head: x.gh.head + 1 } }));
  if (open) push("close", (x) => ({ ...x, gh: { ...x.gh, state: "closed" } }));
  if (w.gh.state === "closed") push("reopen", (x) => ({ ...x, gh: { ...x.gh, state: "open" } }));
  if (open) push("merge", (x) => ({ ...x, gh: { ...x.gh, state: "merged" } }));
  // CI on the head.
  if (w.ci[w.gh.head] === "pending") {
    push("ci passed", (x) => ({ ...x, ci: x.ci.map((c, i) => (i === x.gh.head ? "passed" : c)) }));
    push("ci failed", (x) => ({ ...x, ci: x.ci.map((c, i) => (i === x.gh.head ? "failed" : c)) }));
  }
  // Reads, taken now and applied later, in the order taken (W1); or a replica's.
  const taken =
    (beyond: boolean, labels: Labels) =>
    (x: World): World => ({
      ...x,
      reads: [...x.reads, { labels, state: x.gh.state, readAt: x.now, beyond }],
    });
  if (w.reads.length < 2) {
    push("take a read", taken(false, labelsOf(w.gh)));
    const recent = w.now - w.gh.changedAt < T.settle;
    const same = JSON.stringify(w.gh.prev) === JSON.stringify(labelsOf(w.gh));
    if (!same && recent) push("take a lagging read", taken(false, w.gh.prev));
    if (!same && !recent && w.now - w.gh.changedAt < PAST)
      push("take a read lagging past settle", taken(true, w.gh.prev));
  }
  const [oldest] = w.reads;
  if (oldest !== undefined) {
    push("apply a read", (x) => applyRead({ ...x, reads: x.reads.slice(1) }, oldest));
  }
  if (w.reads.length === 0) push("tick", tick);
  // The git ref, taken now and judged later: the re-queue pass.
  if (w.ref === null && w.ci[w.gh.head] === "passed") {
    push("take a ref read", (x) => ({
      ...x,
      ref: { head: x.gh.head, readAt: x.now, beforeEject: false },
    }));
  }
  const ref = w.ref;
  if (ref !== null && w.ci[ref.head] === "passed") {
    push("checks passed on the ref read", (x) => verdict({ ...x, ref: null }, ref));
  }
  // The lane's decisions.
  if (w.lane) {
    if (w.ci[w.gh.head] === "failed") {
      push("eject for checks", (x) => {
        const y = decided(
          x,
          { kind: "ejected", checksFailedAt: h(x.gh.head) },
          { trigger: false, failed: true },
        );
        const ref = y.ref === null ? null : { ...y.ref, beforeEject: true };
        return { ...y, ref, o: { ...y.o, mark: x.gh.head, markAt: x.now, excused: false } };
      });
    }
  }
  if (w.layer && w.lane)
    push("drop: the sibling was ejected", (x) => decided(x, { kind: "dropped" }, dropWants(x.o)));
  if (w.layer && !w.lane && open) {
    push("join", (x) => decided(x, { kind: "joined" }, { trigger: true, failed: false }));
  }
  // Writes, one in flight (W4), either of the due ones first.
  if (w.inflight === null) {
    for (const write of M.writes(w.record, fresh(w), w.now)) {
      push(`send ${write.role}=${write.value}`, (x) => {
        if (x.gh.state !== "open") flag("a write sent to a PR not open");
        if (x.o.personAfter[write.role] && x.o.wants[write.role] !== undefined) {
          flag("a person's change after the queue's write undone");
        }
        return { ...x, inflight: { ...write, stale: false, landed: false } };
      });
    }
  }
  const f = w.inflight;
  if (f !== null) {
    if (!f.landed) {
      push("write lands", (x) => ({ ...lands(x, f), inflight: { ...f, landed: true } }));
      push("write refused", (x) => answer(x, "refused"));
      push("write lost", (x) => answer(x, "lost"));
    } else {
      push("write answered", (x) => answer(x, "written"));
      push("write's answer lost", (x) => answer(x, "lost"));
    }
  }
  // A fork's labeled webhook, delivered late.
  const hook = w.hook;
  if (hook !== null) {
    push("deliver the webhook", (x) => ({
      ...x,
      hook: null,
      pin: M.pinLabeled(x.pin ?? Pins.NO_PIN, h(hook)),
      o: {
        ...x.o,
        delivered: x.o.delivered.includes(hook) ? x.o.delivered : [...x.o.delivered, hook],
      },
    }));
  }
  // Time.
  push("time", passTime);
  return out.flatMap(([name, f]): ReadonlyArray<Action> => {
    const kind = budgetOf(name);
    if (kind === null) return [[name, f]];
    if (w.budget[kind] <= 0) return [];
    return [[name, (x: World) => f({ ...x, budget: { ...x.budget, [kind]: x.budget[kind] - 1 } })]];
  });
};

/** Which bound an action spends. */
const budgetOf = (name: string): keyof Budget | null => {
  if (/^(add|remove|relabel|push|close|reopen|merge)\b/.test(name)) return "person";
  if (/^(eject|drop|join|checks passed)\b/.test(name)) return "decide";
  if (/^take /.test(name)) return "read";
  return null;
};

/** A unit of the DO's clock; a read older than READ_LIFE is never applied. */
const passTime = (w: World): World => ({
  ...w,
  now: w.now + 1,
  reads: w.reads.filter((r) => w.now + 1 - r.readAt <= READ_LIFE),
  ref: w.ref !== null && w.now + 1 - w.ref.readAt > READ_LIFE ? null : w.ref,
});

// ---------------------------------------------------------------------------------------------
// Properties of every reachable state.

const everyHead = Array.from({ length: HEADS }, (_, i) => h(i));

const properties = (w: World) => {
  const observed = fresh(w);
  // P5: a read of a PR not open says it is out, with nothing to write and no checks awaited.
  for (const o of [observed, ...w.reads.map((r) => observedOf(w, r))]) {
    if (o.state === "open") continue;
    if (M.inQueue(w.record, o, T) !== null) flag("in, not open");
    if (M.nextWriteAt(w.record, o, w.now) !== null) flag("a write armed on a PR not open");
    if (everyHead.some((x) => M.awaitsChecks(w.record, o, x, T))) flag("awaits checks, not open");
  }
  // P5: nothing written to a PR not open; a lane never holds one.
  if (w.gh.state !== "open" && M.writes(w.record, observed, w.now).length > 0)
    flag("a write due on a PR not open");
  // P7: no retry mark from nothing.
  if (
    w.o.mark === null &&
    !w.o.excused &&
    everyHead.some((x) => M.awaitsChecks(w.record, observed, x, T))
  ) {
    flag("awaits checks with no retry mark");
  }
  // P4: not due before the backoff, due once it has passed.
  const due = M.writes(w.record, observed, w.now).length > 0;
  if (w.gh.state === "open" && w.o.refusals > 0 && w.now < w.o.retryAt && due)
    flag("due before its backoff");
  const unanswered = (["trigger", "failed"] as const).some(
    (r) => w.o.wants[r] !== undefined && w.o.answered[r] === undefined,
  );
  if (w.gh.state === "open" && unanswered && w.inflight === null && w.now >= w.o.retryAt && !due) {
    flag("not due when its backoff has passed");
  }
  if (w.gh.state === "open" && unanswered && M.nextWriteAt(w.record, observed, w.now) === null) {
    flag("a write pending with no time armed for it");
  }
  // P9: a record that can go changes nothing by going.
  if (w.record !== null && M.prunable(w.record)) {
    const ask = (r: MembershipRecord | null) =>
      JSON.stringify([
        M.inQueue(r, observed, T),
        M.writes(r, observed, w.now),
        M.nextWriteAt(r, observed, w.now),
        M.settlesAt(r, T),
        everyHead.map((x) => M.awaitsChecks(r, observed, x, T)),
      ]);
    if (ask(w.record) !== ask(null)) flag("pruned, it would differ");
  }
  rest(w);
};

/**
 * Liveness: with no person acting, the queue alone comes to rest, writes answered, every held
 * label settled and read, and then GitHub, the lane and the record agree with the history.
 */
const rest = (w: World) => {
  let x: World = { ...w, hook: null, ref: null };
  if (w.hook !== null)
    x = {
      ...x,
      pin: M.pinLabeled(x.pin ?? Pins.NO_PIN, h(w.hook)),
      o: { ...x.o, delivered: [...x.o.delivered, w.hook] },
    };
  for (const r of w.reads) x = applyRead({ ...x, reads: [] }, r);
  let rested = false;
  for (let i = 0; i < 12 && !rested; i++) {
    const f = x.inflight;
    if (f !== null)
      x = answer(f.landed ? x : { ...lands(x, f), inflight: { ...f, landed: true } }, "written");
    const at = M.nextWriteAt(x.record, fresh(x), x.now);
    if (at !== null) {
      if (at > x.now + 100) break;
      x = { ...x, now: Math.max(x.now, at) };
      for (const write of M.writes(x.record, fresh(x), x.now)) {
        const sent: Inflight = { ...write, stale: false, landed: true };
        x = answer({ ...lands(x, sent), inflight: sent }, "written");
      }
      continue;
    }
    const settles = M.settlesAt(x.record, T);
    if (settles !== null && settles > x.now + 100) break;
    x = { ...x, now: Math.max(x.now, settles ?? x.now) };
    const before = JSON.stringify([x.record, x.lane, x.pin]);
    x = tick(x);
    // A fork waiting for its pin waits out pinWait.
    if (x.fork && !x.lane && x.pin?.waitingSince != null)
      x = tick({ ...x, now: x.now + T.pinWait });
    rested =
      JSON.stringify([x.record, x.lane, x.pin]) === before &&
      M.nextWriteAt(x.record, fresh(x), x.now) === null &&
      M.settlesAt(x.record, T) === null;
  }
  if (!rested) return flag("never comes to rest");
  const observed = fresh(x);
  if (x.gh.state !== "open") {
    if (x.record !== null && x.gh.state === "merged") flag("a merged PR keeps a record");
    return;
  }
  // P8, P2: GitHub shows the last word on each label: a person's, or the latest decision's.
  const gh = labelsOf(x.gh);
  if (gh.trigger !== x.o.expect.trigger || gh.failed !== x.o.expect.failed) {
    flag(
      `at rest GitHub shows ${JSON.stringify(gh)}, the last word was ${JSON.stringify(x.o.expect)}`,
    );
  }
  // P1: the next read alone decides.
  const queued = M.inQueue(x.record, observed, T) !== null;
  if (queued !== gh.trigger) flag("at rest the queue and GitHub disagree on the trigger");
  if (x.lane !== queued) flag("at rest the lane and membership disagree");
  // P9: a record ends once nothing is pending, unless a retry mark stands.
  if (!x.o.excused && M.prunable(x.record) !== (x.o.mark === null)) {
    flag(x.o.mark === null ? "at rest a record that cannot end" : "at rest the retry mark lost");
  }
  // P7: at rest, checks passing on another head re-queue it exactly when the history says so.
  if (!x.o.excused) {
    for (const head of everyHead) {
      const due = x.o.mark !== null && head !== h(x.o.mark) && !x.fork && gh.failed && !gh.trigger;
      if (M.awaitsChecks(x.record, observed, head, T) !== due) {
        flag(
          due
            ? "at rest not awaiting the checks it should"
            : "at rest awaiting checks it should not",
        );
      }
    }
  }
};

// ---------------------------------------------------------------------------------------------
// The search.

/** The world's times as distances from now, older ones all alike; the record's likewise. */
const key = (w: World): string => {
  const rel = (t: number) => Math.max(-PAST, Math.min(PAST * 2, t - w.now));
  const times = (v: unknown): unknown => {
    if (typeof v === "number") return v >= T0 / 2 ? rel(v) : v;
    if (Array.isArray(v)) return v.map(times);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, times(x)]));
    }
    return v;
  };
  // The budget is left out: a state reached with more of it left covers the same one with less.
  const { now: _, budget: __, ...rest } = w;
  return createHash("sha1")
    .update(JSON.stringify(times(forget(rest, w.now))))
    .digest("base64");
};

/**
 * The history that can no longer change anything, forgotten, so states that differ only in it
 * are one: a decision over leaves nothing of its writes to judge; a mark gone, nothing of when.
 */
const forget = (w: Omit<World, "now" | "budget">, now: number): Omit<World, "now" | "budget"> => {
  let o = w.o;
  const live = (["trigger", "failed"] as const).some(
    (r) => o.wants[r] !== undefined && !o.ended[r],
  );
  if (!live && w.inflight === null) {
    o = {
      ...o,
      wants: {},
      decidedAt: 0,
      requeue: false,
      answered: {},
      ended: {},
      personAfter: {},
      refusals: 0,
      retryAt: 0,
      saidRefused: 0,
      saidRequeued: 0,
      warned: false,
    };
  }
  if (o.retryAt <= now) o = { ...o, retryAt: 0 };
  if (o.mark === null) o = { ...o, markAt: 0 };
  // When GitHub last changed a label matters only as: a lagging read may show the change undone
  // (recent), a read lagging past settle may (lag-able), or neither.
  const age = now - w.gh.changedAt;
  const changedAt = age < T.settle ? "recent" : age < PAST ? "lag-able" : "old";
  const prev = changedAt === "old" ? null : w.gh.prev;
  return {
    ...w,
    o,
    gh: { ...w.gh, changedAt: changedAt as unknown as number, prev: prev as unknown as Labels },
  };
};

const PROFILE = process.env.MODEL_PROFILE;
/** Every property a wrong module breaks, to a state limit, not only the ones it must. */
const LIST = process.env.MODEL_LIST !== undefined;
const byAction = new Map<string, number>();
const records = new Set<string>();

interface Result {
  readonly states: number;
  /** "property: path" for each property broken. */
  readonly failures: ReadonlyArray<string>;
}

/** Breadth first to a fixpoint; for a wrong module, until `want` are all broken or `limit`. */
const explore = (
  impl: Impl,
  starts: ReadonlyArray<Start>,
  want: ReadonlyArray<string> = [],
  limit = Number.POSITIVE_INFINITY,
): Result => {
  M = impl;
  failures = new Map();
  const done = () =>
    LIST
      ? false
      : want.length === 0
        ? failures.size > 0
        : want.every((x) => [...failures.keys()].some((k) => k.startsWith(x)));
  /** Each state, by key, with the budgets it was reached with that no other covers. */
  const seen = new Map<string, Array<Budget>>();
  let states = 0;
  const covered = (k: string, b: Budget): boolean =>
    (seen.get(k) ?? []).some(
      (x) => x.person >= b.person && x.decide >= b.decide && x.read >= b.read,
    );
  const add = (k: string, b: Budget) => {
    states += 1;
    const kept = (seen.get(k) ?? []).filter(
      (x) => !(b.person >= x.person && b.decide >= x.decide && b.read >= x.read),
    );
    seen.set(k, [...kept, b]);
  };
  const parent = new Map<string, readonly [string, string] | null>();
  let frontier: Array<readonly [World, string]> = [];
  for (const s of starts) {
    const w = start(s);
    const k = key(w);
    add(k, w.budget);
    parent.set(k, null);
    frontier.push([w, `${s.name}`]);
  }
  const trace = (k: string, last: string) => {
    const steps: Array<string> = [last];
    let at = parent.get(k);
    while (at !== null && at !== undefined) {
      steps.push(at[1]);
      at = parent.get(at[0]);
    }
    return steps.reverse().join(" > ");
  };
  for (const [w, k] of frontier) {
    path = () => trace(k, "");
    properties(w);
  }
  while (frontier.length > 0 && !done() && states < limit) {
    if (states > CAP) {
      throw new Error(`more than ${CAP} states: the world is too big`);
    }
    const next: Array<readonly [World, string]> = [];
    for (const [w, k] of frontier) {
      for (const [name, f] of actions(w)) {
        path = () => trace(k, name);
        const x = f(w);
        const kx = key(x);
        if (covered(kx, x.budget)) continue;
        add(kx, x.budget);
        parent.set(kx, [k, name]);
        properties(x);
        if (PROFILE !== undefined) {
          byAction.set(name, (byAction.get(name) ?? 0) + 1);
          records.add(
            JSON.stringify(x.record, (_k, v) =>
              typeof v === "number" && v >= T0 / 2 ? Math.max(-PAST, v - x.now) : v,
            ),
          );
        }
        next.push([x, kx]);
        if (done()) break;
      }
      if (done()) break;
    }
    frontier = next;
    if (PROFILE !== undefined) {
      appendFileSync(
        PROFILE,
        `depth: ${states} states, frontier ${next.length}, records ${records.size}\n`,
      );
      appendFileSync(
        PROFILE,
        `${[...byAction]
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `${k}=${v}`)
          .join(" ")}\n`,
      );
    }
  }
  M = REAL;
  return { states, failures: [...failures].map(([what, at]) => `${what}: ${at}`) };
};

// ---------------------------------------------------------------------------------------------
// Wrong modules, each with the properties it must fail.

const slow = (t: Timing, over: Partial<Timing>): Timing => ({ ...t, ...over });
const FOREVER = 1e12;

const NOTHING = [
  "at rest the queue and GitHub disagree on the trigger",
  "not due when its backoff has passed",
  "a write pending with no time armed for it",
];
const EVERYTHING = [
  "awaits checks with no retry mark",
  "said twice for one decision",
  "never comes to rest",
  "a write due on a PR not open",
  "a fork in the lane at a head nobody queued",
  "in before GitHub shows the admission",
  "an ejection overturned by a read before it settled",
  "warned when not due",
  "due before its backoff",
  "a person's change after the queue's write undone",
];
const NEVER_SETTLES = [
  "never comes to rest",
  "not due when its backoff has passed",
  "awaits checks with no retry mark",
  "re-queued with no retry mark",
];

/** Each wrong module, and the properties it fails (each found within 2,000,000 states). */
const WRONG: ReadonlyArray<readonly [string, Impl, ReadonlyArray<string>]> = [
  [
    "does nothing",
    {
      step: () => ({ record: null, say: [] }),
      inQueue: () => null,
      writes: () => [],
      nextWriteAt: () => null,
      settlesAt: () => null,
      awaitsChecks: () => false,
      prunable: () => true,
      judgePin: (pin) => ({ verdict: "wait", pin }),
      pinLabeled: (pin) => pin,
    },
    NOTHING,
  ],
  [
    "does everything",
    {
      step: (r) => ({ record: r, say: ["refused", "requeued"] }),
      inQueue: (_, o) => o.base,
      writes: () => [
        { role: "trigger", value: true },
        { role: "failed", value: true },
      ],
      nextWriteAt: (_, __, now) => now,
      settlesAt: () => null,
      awaitsChecks: () => true,
      prunable: () => true,
      judgePin: (pin) => ({ verdict: "join", pin }),
      pinLabeled: Pins.pinLabeled,
    },
    EVERYTHING,
  ],
  ["never prunes", { ...REAL, prunable: () => false }, ["at rest a record that cannot end"]],
  [
    "ignores forks",
    {
      ...REAL,
      judgePin: (pin, at) => ({ verdict: at.inLane ? "keep" : "join", pin }),
      awaitsChecks: (r, o, head, t) => REAL.awaitsChecks(r, { ...o, fork: false }, head, t),
    },
    ["a fork in the lane at a head nobody queued", "at rest awaiting checks it should not"],
  ],
  [
    "ignores webhooks",
    { ...REAL, pinLabeled: (pin) => pin },
    ["a fork not let in at the head its label went on at"],
  ],
  [
    "never settles",
    {
      ...REAL,
      step: (r, e, now, t) => REAL.step(r, e, now, slow(t, { settle: FOREVER })),
      inQueue: (r, o, t) => REAL.inQueue(r, o, slow(t, { settle: FOREVER })),
      settlesAt: (r, t) => REAL.settlesAt(r, slow(t, { settle: FOREVER })),
      awaitsChecks: (r, o, head, t) => REAL.awaitsChecks(r, o, head, slow(t, { settle: FOREVER })),
    },
    NEVER_SETTLES,
  ],
  [
    "never retries a write",
    {
      ...REAL,
      step: (r, e, now, t) =>
        REAL.step(r, e, now, slow(t, { firstBackoff: FOREVER, ceiling: FOREVER })),
    },
    ["never comes to rest", "not due when its backoff has passed"],
  ],
];

describe("membership model", () => {
  for (const s of STARTS) {
    it(`${s.name}: every property on every reachable state`, { timeout: 600_000 }, () => {
      const t0 = performance.now();
      const result = explore(REAL, [s]);
      console.log(
        `membership model, ${s.name}: ${result.states} states, ${Math.round(performance.now() - t0)} ms`,
      );
      for (const f of result.failures) console.log(f);
      expect(result.failures).toEqual([]);
      expect(result.states).toBeGreaterThan(10_000);
    });
  }

  for (const [name, impl, fails] of WRONG) {
    it(`a module that ${name} fails what it must`, { timeout: 600_000 }, () => {
      const result = explore(impl, STARTS, fails, 2_000_000);
      console.log(
        `a module that ${name}: ${result.states} states\n  ${result.failures.join("\n  ")}`,
      );
      for (const f of fails) expect(result.failures.some((x) => x.startsWith(f))).toBe(true);
    });
  }
});
