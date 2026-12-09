// Membership, model-checked. One PR on GitHub (labels, state, head, CI per head, a fork or not,
// webhooks on or off, a stack layer or not), the lane's use of it, reads that lag (labels and
// state) or arrive late, the snapshot that leaves out a PR with neither label or not open, label
// writes answered late, refused or lost, and the people who label, push, close, reopen and merge
// it, explored breadth first to a fixpoint under every interleaving.
//
// Independence: the oracle keeps the world's history only: what people did, what the queue
// decided and sent, what GitHub answered, which reads were taken when and of what. From that it
// states what should be true. It never reads the record (opaque here: only serialized for the
// state key) and calls the module's exported functions only to ask what the queue would do.
//
// Bounds: each start spends at most a few people's acts, queue decisions, reads taken and
// refused or lost answers (its `budget`), and leaves out actions it does not need (`without`), so
// that each start's product stays small; sends, landings, lane syncs and time are unbounded, and
// each start is searched to its fixpoint. Snapshot and per-PR reads are applied in the instant
// they are taken (W1: a step is shorter than `settle`); a ref read lives a tick. Two or three
// heads, `settle` 1, backoff 1 then 2, given up at 3. A state's rest is checked when nothing is
// pending; from any other state, rest begins with an action the search takes anyway.
//
// Stated limits, each a property of its own: past `settle`, a lagging read may list a merged or
// closed PR for that read (the next heals it), and may end a retry mark, but only by showing a
// state GitHub had since the mark was set.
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
  readonly nextWrite: (r: MembershipRecord | null, o: Observed, now: number) => Write | null;
  readonly nextWriteAt: (r: MembershipRecord | null, now: number) => number | null;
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
  readonly pinPublished: typeof Pins.pinPublished;
  readonly pinLeft: typeof Pins.pinLeft;
}

const REAL: Impl = {
  step: Real.step,
  inQueue: Real.inQueue,
  nextWrite: Real.nextWrite,
  nextWriteAt: Real.nextWriteAt,
  settlesAt: Real.settlesAt,
  awaitsChecks: Real.awaitsChecks,
  prunable: Real.prunable,
  judgePin: Pins.judgePin,
  pinLabeled: Pins.pinLabeled,
  pinPublished: Pins.pinPublished,
  pinLeft: Pins.pinLeft,
};

const T: Timing = {
  settle: 1,
  firstBackoff: 1,
  ceiling: 2,
  warnAfter: 2,
  tries: 3,
  pinWait: 2,
};
/** The literal waits after one, two... refusals in a row, and after a lost answer. */
const REFUSED_WAIT = [0, 1, 2, 2];
const LOST_WAIT = [0, 1, 2, 2];
/** The DO's clock starts here, so a time is never mistaken for a count. */
const T0 = 1_000;
/** How far in the past a time still tells anything: older ones are alike. */
const PAST = 3;
const BASE = "main";
const h = (n: number) => `h${n}`;
const ROLES: ReadonlyArray<Role> = ["trigger", "failed"];

// ---------------------------------------------------------------------------------------------
// The world.

type State = Observed["state"];
type Ci = "pending" | "passed" | "failed";

interface Gh {
  readonly trigger: boolean;
  readonly failed: boolean;
  readonly state: State;
  readonly head: number;
  /** Labels and state before the last change to them, and when it happened: what a replica has. */
  readonly prev: { readonly trigger: boolean; readonly failed: boolean; readonly state: State };
  readonly changedAt: number;
}

interface Read {
  /** A snapshot (lists it only open with a label) or a read of this one PR (shows its state). */
  readonly pr: boolean;
  readonly labels: Labels;
  readonly state: State;
  readonly readAt: number;
  /** A replica behind by more than `settle`. */
  readonly beyond: boolean;
}

interface Ref {
  readonly head: number;
  readonly readAt: number;
  /** An ejection came after it was taken. */
  readonly beforeEject: boolean;
}

interface Inflight {
  readonly write: Write;
  /** A newer decision was made since it was sent. */
  readonly stale: boolean;
  readonly landed: boolean;
}

type Stage = "trigger" | "confirm" | "failed" | "done" | "cancelled";

/** The world's history, as the oracle keeps it. Nothing here is read off the record. */
interface Oracle {
  /** The latest decision: its kind, its labels, when, its re-queue head. */
  readonly kind: "out" | "admit" | null;
  readonly wants: Partial<Labels>;
  readonly at: number;
  readonly requeue: boolean;
  readonly requeueHead: number | null;
  /** Per label: when GitHub answered its write ok; refusals and lost answers in a row; given up. */
  readonly answered: Partial<Record<Role, number>>;
  readonly tries: Partial<Record<Role, number>>;
  readonly retryAt: Partial<Record<Role, number>>;
  readonly gaveUp: Partial<Record<Role, true>>;
  /** Labels of it a read started `settle` after its answer has been applied for. */
  readonly ended: Partial<Record<Role, true>>;
  /** A re-queue or join: the trigger, a read showing it on, then failed. */
  readonly stage: Stage | null;
  /** The head whose checks failed; GitHub showed both labels off since it was set. */
  readonly mark: number | null;
  readonly bothOffSince: boolean;
  /** A read lagging past `settle`, applied, showed both off: it may end the mark (the limit). */
  readonly lagEnded: boolean;
  /** GitHub's labels as the last word: a person's act, or the latest decision. */
  readonly expect: Labels;
  /** A person changed the label after the queue's write of it was answered. */
  readonly personAfter: Partial<Record<Role, true>>;
  /** An ejection's trigger given up: out until a person changes the trigger. */
  readonly stuck: boolean;
  /** What was said for the latest decision; its warning given. */
  readonly saidRefused: number;
  readonly saidRequeued: number;
  readonly warned: boolean;
  /** The module has seen the PR merged or closed (event or read) since GitHub last showed it open. */
  readonly shut: boolean;
  /** Fork: heads a person queued since it last left (delivered webhooks), the queue's own pushes. */
  readonly queuedHeads: ReadonlyArray<{ readonly head: number; readonly at: number }>;
  readonly published: ReadonlyArray<number>;
  readonly joinedAt: number | null;
}

interface Budget {
  readonly person: number;
  readonly decide: number;
  readonly read: number;
  readonly refuse: number;
}

interface World {
  readonly now: number;
  readonly heads: number;
  readonly gh: Gh;
  readonly ci: ReadonlyArray<Ci>;
  readonly fork: boolean;
  readonly webhooks: boolean;
  readonly layer: boolean;
  readonly record: MembershipRecord | null;
  readonly pin: ForkPin | null;
  readonly lane: boolean;
  readonly reads: ReadonlyArray<Read>;
  readonly ref: Ref | null;
  readonly inflight: Inflight | null;
  readonly hook: number | null;
  readonly budget: Budget;
  readonly o: Oracle;
}

const ORACLE: Oracle = {
  kind: null,
  wants: {},
  at: 0,
  requeue: false,
  requeueHead: null,
  answered: {},
  tries: {},
  retryAt: {},
  gaveUp: {},
  ended: {},
  stage: null,
  mark: null,
  bothOffSince: false,
  lagEnded: false,
  expect: { trigger: false, failed: false },
  personAfter: {},
  stuck: false,
  saidRefused: 0,
  saidRequeued: 0,
  warned: false,
  shut: false,
  queuedHeads: [],
  published: [],
  joinedAt: null,
};

interface Start {
  readonly name: string;
  readonly labels: Labels;
  readonly fork?: boolean;
  readonly webhooks?: boolean;
  readonly layer?: boolean;
  readonly ci?: ReadonlyArray<Ci>;
  /** Heads a person or the queue may push to (2 unless said). */
  readonly heads?: number;
  /** The bounds for this start. */
  readonly budget: Budget;
  /** Actions this start leaves out, by name prefix: to keep each start's product small. */
  readonly without?: ReadonlyArray<string>;
  /** A fork already in the lane, joined at its first head. */
  readonly inLane?: boolean;
}

/** A start, built by the test: GitHub as people left it, the queue knowing nothing yet. */
const start = (s: Start): World => ({
  now: T0,
  heads: s.heads ?? 2,
  gh: {
    ...s.labels,
    state: "open",
    head: 0,
    prev: { ...s.labels, state: "open" },
    changedAt: T0 - PAST,
  },
  ci: s.ci ?? ["failed", "pending", "pending"],
  fork: s.fork ?? false,
  webhooks: s.webhooks ?? true,
  layer: s.layer ?? false,
  record: null,
  pin: s.inLane ? { labeled: null, labeledAt: 0, accepted: [h(0)], waitingSince: null } : null,
  lane: s.inLane ?? false,
  reads: [],
  ref: null,
  inflight: null,
  hook: null,
  budget: s.budget,
  o: { ...ORACLE, expect: s.labels, joinedAt: s.inLane ? 0 : null },
});

const IN = { trigger: true, failed: false };
const OUT = { trigger: false, failed: false };
const LADDER = [
  "add",
  "remove",
  "relabel",
  "push",
  "force",
  "close",
  "reopen",
  "merge",
  "ci",
  "take",
  "apply",
  "checks",
  "join",
  "drop",
  "publish",
  "the queue merges",
  "eject not",
];
const NO_LIFE = ["close", "reopen", "merge", "the queue merges"];
const NO_LAG = ["take a read lagging past settle"];
const STARTS: ReadonlyArray<Start> = [
  {
    name: "ejected, then a person acts",
    labels: IN,
    budget: { person: 2, decide: 1, read: 1, refuse: 1 },
    without: [...NO_LIFE, ...NO_LAG, "force", "eject not", "push", "take a ref", "checks"],
  },
  {
    name: "ejected, pushed, queued again",
    labels: IN,
    ci: ["failed", "pending"],
    budget: { person: 2, decide: 2, read: 1, refuse: 1 },
    without: [
      ...NO_LIFE,
      ...NO_LAG,
      "force",
      "eject not",
      "relabel",
      "take a read",
      "take a lagging",
    ],
  },
  {
    name: "queued by a person, two late reads",
    labels: IN,
    budget: { person: 1, decide: 1, read: 2, refuse: 0 },
    without: [...NO_LIFE, "force", "push", "relabel", "eject not"],
  },
  {
    name: "queued, ejected not for checks, lagging past settle",
    labels: IN,
    budget: { person: 1, decide: 2, read: 1, refuse: 0 },
    without: [...NO_LIFE, "force", "push", "relabel"],
  },
  {
    name: "queued, pushed twice",
    labels: IN,
    heads: 3,
    ci: ["failed", "passed", "passed"],
    budget: { person: 3, decide: 3, read: 1, refuse: 0 },
    without: [
      "add",
      "remove",
      "relabel",
      "close",
      "reopen",
      "merge",
      "the queue merges",
      "take a read",
      "take a lagging",
      "eject not",
    ],
  },
  {
    name: "a stack layer, CI failing",
    labels: IN,
    layer: true,
    budget: { person: 1, decide: 3, read: 1, refuse: 0 },
    without: [
      ...NO_LIFE,
      ...NO_LAG,
      "force",
      "eject not",
      "take a lagging",
      "relabel",
      "add failed",
      "remove failed",
    ],
  },
  {
    name: "a fork, webhooks on",
    labels: OUT,
    fork: true,
    heads: 3,
    budget: { person: 2, decide: 2, read: 0, refuse: 0 },
    without: [...NO_LIFE, "relabel", "eject not", "ci failed", "remove failed", "add failed"],
  },
  {
    name: "a fork, webhooks off",
    labels: IN,
    fork: true,
    webhooks: false,
    heads: 3,
    budget: { person: 2, decide: 2, read: 0, refuse: 0 },
    without: [...NO_LIFE, "relabel", "eject not", "ci failed", "remove failed", "add failed"],
  },
  {
    name: "a fork in the lane, pushed, labelled again, forced back",
    labels: IN,
    fork: true,
    heads: 2,
    inLane: true,
    ci: ["passed", "passed"],
    budget: { person: 3, decide: 1, read: 0, refuse: 0 },
    without: [
      ...NO_LIFE,
      "relabel",
      "eject",
      "ci",
      "remove failed",
      "add failed",
      "publish",
      "take",
      "checks",
    ],
  },
  {
    name: "merged and closed",
    labels: IN,
    ci: ["passed", "pending"],
    budget: { person: 2, decide: 1, read: 2, refuse: 0 },
    without: ["eject", "publish", "relabel", "force", "push", "join", "drop", "ci"],
  },
  {
    name: "a re-queue refused and lost until given up",
    labels: IN,
    ci: ["failed", "pending"],
    budget: { person: 1, decide: 2, read: 1, refuse: 6 },
    without: [
      "add",
      "remove",
      "relabel",
      "force",
      "close",
      "reopen",
      "merge",
      "the queue merges",
      "take a read",
      "take a lagging",
      "eject not",
      "join",
      "drop",
      "publish",
      "ci failed",
    ],
  },
  {
    name: "refused and lost until given up",
    labels: IN,
    budget: { person: 1, decide: 1, read: 0, refuse: 6 },
    without: LADDER.filter((x) => x !== "add" && x !== "remove"),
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
/** Whether the snapshot lists it: open, with one of the two labels. */
const listed = (r: { readonly labels: Labels; readonly state: State }) =>
  r.state === "open" && (r.labels.trigger || r.labels.failed);

// ---------------------------------------------------------------------------------------------
// The oracle's rules, on the world's history.

/** The latest decision's value for `role` a read started at `readAt` cannot overturn. */
const heldBy = (o: Oracle, role: Role, readAt: number): boolean | undefined => {
  const value = o.wants[role];
  if (value === undefined || o.ended[role]) return undefined;
  if (o.gaveUp[role]) return role === "trigger" && o.kind === "out" && o.stuck ? value : undefined;
  const at = o.answered[role];
  return at === undefined || readAt < at + T.settle ? value : undefined;
};
const admitting = (o: Oracle): boolean =>
  o.kind === "admit" && o.stage !== "done" && o.stage !== "cancelled";
/** Whether `role` is the latest decision's to write now, by the order and stages it was given. */
const eligible = (o: Oracle, role: Role): boolean => {
  if (o.wants[role] === undefined || o.answered[role] !== undefined || o.gaveUp[role]) return false;
  if (o.kind === "admit") return role === "trigger" ? o.stage === "trigger" : o.stage === "failed";
  return o.kind === "out";
};

let failures = new Map<string, string>();
let path: () => string = () => "";
const flag = (what: string) => {
  if (!failures.has(what)) failures.set(what, path());
};

let M: Impl = REAL;

/** What the module said; it may say only what the event calls for. */
const hear = (w: World, next: Next, allowed: ReadonlyArray<Say> = []): World => {
  let o = w.o;
  for (const say of next.say) {
    if (!allowed.includes(say)) flag(`said "${say}" when nothing called for it`);
    if (say === "refused") o = { ...o, saidRefused: o.saidRefused + 1 };
    if (say === "requeued") o = { ...o, saidRequeued: o.saidRequeued + 1 };
  }
  if (o.saidRefused > 1 || o.saidRequeued > 1) flag("said twice for one decision");
  return { ...w, record: next.record, o };
};

/** The queue decides: the oracle notes the decision as the last word, then the module hears of it. */
const decided = (
  w: World,
  event: MembershipEvent,
  kind: "out" | "admit",
  wants: Partial<Labels>,
  requeueHead: number | null = null,
): World => {
  const next = M.step(w.record, event, w.now, T);
  const expect = { ...w.o.expect, ...wants };
  const o: Oracle = {
    ...w.o,
    kind,
    wants,
    at: w.now,
    requeue: requeueHead !== null,
    requeueHead,
    answered: {},
    tries: {},
    retryAt: {},
    gaveUp: {},
    ended: {},
    stage: kind === "admit" ? "trigger" : null,
    expect,
    personAfter: {},
    stuck: false,
    saidRefused: 0,
    saidRequeued: 0,
    warned: false,
  };
  const inflight = w.inflight === null ? null : { ...w.inflight, stale: true };
  return hear({ ...w, inflight, o }, next);
};

/** A drop: the trigger off; failed carried only as an ejection's write still pending. */
const drop = (w: World): World => {
  const o = w.o;
  const carried =
    o.kind === "out" &&
    o.wants.failed === true &&
    o.answered.failed === undefined &&
    !o.gaveUp.failed;
  // The mark stands while failed is on: the queue's own failed write within settle, or GitHub's.
  const own =
    o.wants.failed === true
      ? heldBy(o, "failed", w.now)
      : o.wants.failed === false && o.answered.failed !== undefined
        ? heldBy(o, "failed", w.now)
        : undefined;
  const on = own ?? w.gh.failed;
  const x = decided(
    w,
    { kind: "dropped", observed: fresh(w) },
    "out",
    carried ? { trigger: false, failed: true } : { trigger: false },
  );
  // A carried write keeps its count and wait.
  const keep = carried
    ? { tries: { failed: o.tries.failed ?? 0 }, retryAt: { failed: o.retryAt.failed ?? 0 } }
    : {};
  return {
    ...x,
    o: {
      ...x.o,
      ...keep,
      mark: on ? o.mark : null,
      expect: carried ? x.o.expect : { ...x.o.expect, failed: w.o.expect.failed },
    },
  };
};

/** A read applied: the module steps on it; the oracle checks P3 and P5 and notes what it ends. */
const applyRead = (w: World, r: Read): World => {
  const observed = observedOf(w, r);
  // The snapshot leaves out a PR with neither label or not open; a read of the PR shows it all.
  const event: MembershipEvent =
    r.pr || listed(r) ? { kind: "observed", observed } : { kind: "absent", readAt: r.readAt };
  const x = hear(w, M.step(w.record, event, w.now, T));
  let o = x.o;
  const queued = r.state === "open" && listed(r) && M.inQueue(x.record, observed, T) !== null;
  // P5: merged or closed, as the module knows, it stays out against a read lagging up to
  // `settle`. Past `settle` (the stated limit) it may be listed for that read; the next heals it.
  if (o.shut && w.gh.state !== "open" && queued && !r.beyond)
    flag("a PR merged or closed back in on a lagging read");
  // P3: the latest decision holds against a read started before its answer and `settle` after.
  if (r.state === "open" && listed(r)) {
    const trigger = heldBy(o, "trigger", r.readAt);
    if (trigger === false && queued) flag("an ejection overturned by a read before it settled");
    if (trigger === true && o.stage === "done" && !queued && !o.ended.trigger)
      flag("an admission GitHub showed overturned by a read");
    if (admitting(o) && queued) flag("in before GitHub shows the admission");
  }
  if (r.pr && r.state !== "open" && r.readAt > o.at) {
    // Its decision void: a reopened PR is a new one, and GitHub's labels are the word on it.
    o = {
      ...o,
      kind: null,
      wants: {},
      stage: null,
      mark: null,
      shut: true,
      stuck: false,
      expect: labelsOf(w.gh),
    };
    return { ...x, o };
  }
  // A PR the snapshot leaves out reads as both off (open without either, or not open).
  const shown = r.pr || listed(r) ? r.labels : { trigger: false, failed: false };
  // What it ends: a label answered `settle` before it; a re-queue's trigger, confirmed or not.
  for (const role of ROLES) {
    const at = o.answered[role];
    if (at === undefined || r.readAt < at + T.settle || o.ended[role]) continue;
    o = { ...o, ended: { ...o.ended, [role]: true } };
    if (role === "trigger" && o.kind === "admit" && o.stage === "confirm") {
      o = shown.trigger
        ? { ...o, stage: "failed" }
        : {
            ...o,
            stage: "cancelled",
            kind: null,
            wants: {},
            expect: { ...o.expect, failed: w.gh.failed },
          };
    }
  }
  // An ejection's trigger given up: freed once GitHub shows it off.
  if (o.stuck && !shown.trigger) o = { ...o, stuck: false };
  // A person's opt-out, seen: both read off, neither held, nothing being taken in. A close the
  // snapshot shows by leaving the PR out ends it too.
  const off = !shown.trigger && !shown.failed;
  const holds = ROLES.some((role) => heldBy(o, role, r.readAt) !== undefined);
  if (off && !holds && !admitting(o) && o.mark !== null) {
    if (r.beyond && !o.bothOffSince)
      flag("a retry mark ended by a state GitHub never had since it was set");
    o = { ...o, mark: null, lagEnded: o.lagEnded || r.beyond };
  }
  return { ...x, o };
};

/** GitHub changes: a person, or a write landing. */
const change = (w: World, gh: Partial<Gh>): World => {
  const before = { trigger: w.gh.trigger, failed: w.gh.failed, state: w.gh.state };
  const g = { ...w.gh, ...gh, prev: before, changedAt: w.now };
  const bothOff = (!g.trigger && !g.failed) || g.state !== "open";
  return { ...w, gh: g, o: { ...w.o, bothOffSince: w.o.bothOffSince || bothOff } };
};

const personSets = (w: World, role: Role, value: boolean): World => {
  const x = change(w, { [role]: value });
  const after = w.o.answered[role] !== undefined;
  let o: Oracle = {
    ...x.o,
    expect: { ...x.o.expect, [role]: value },
    personAfter: after ? { ...x.o.personAfter, [role]: true } : x.o.personAfter,
  };
  // A given-up label a person changes is theirs.
  if (o.gaveUp[role]) o = { ...o, wants: { ...o.wants, [role]: undefined } as Partial<Labels> };
  return { ...x, o };
};

/** A write lands on GitHub: the last word unless the latest decision wants the label otherwise. */
const lands = (w: World, f: Inflight): World => {
  const x = change(w, { [f.write.role]: f.write.value });
  const wanted = w.o.wants[f.write.role];
  if (f.stale && wanted !== undefined && wanted !== f.write.value) return x;
  return { ...x, o: { ...x.o, expect: { ...x.o.expect, [f.write.role]: f.write.value } } };
};

/** GitHub's answer to the write in flight. */
const answer = (w: World, kind: "written" | "refused" | "lost"): World => {
  const f = w.inflight;
  if (f === null) return w;
  const role = f.write.role;
  // It counts for the latest decision only if that decision sent it.
  const current = !f.stale;
  const o0 = w.o;
  let o = o0;
  const allowed: Array<Say> = [];
  if (current && kind === "written") {
    o = {
      ...o,
      answered: { ...o.answered, [role]: w.now },
      tries: { ...o.tries, [role]: 0 },
      retryAt: { ...o.retryAt, [role]: 0 },
    };
    if (o.kind === "admit" && role === "trigger") o = { ...o, stage: "confirm" };
    if (o.kind === "admit" && role === "failed") {
      o = { ...o, stage: "done", mark: null };
      if (o.requeue) allowed.push("requeued");
    }
  }
  if (current && kind !== "written") {
    const tries = (o.tries[role] ?? 0) + 1;
    const wait = (kind === "lost" ? LOST_WAIT : REFUSED_WAIT)[Math.min(tries, 3)] ?? 2;
    o = {
      ...o,
      tries: { ...o.tries, [role]: tries },
      retryAt: { ...o.retryAt, [role]: w.now + Math.max(wait, kind === "lost" ? T.settle : 0) },
    };
    const warn = tries >= T.warnAfter || tries >= T.tries;
    if (warn && !o.warned) allowed.push("refused");
    if (tries >= T.tries) {
      o = { ...o, gaveUp: { ...o.gaveUp, [role]: true } };
      // What each decision ends as, given up.
      if (o.kind === "admit" && role === "trigger") {
        o = {
          ...o,
          stage: "cancelled",
          kind: null,
          wants: {},
          expect: { ...o.expect, trigger: w.gh.trigger, failed: w.gh.failed },
        };
      } else if (o.kind === "admit" && role === "failed") {
        o = { ...o, stage: "done", mark: null, expect: { ...o.expect, failed: w.gh.failed } };
        if (o.requeue) allowed.push("requeued");
      } else if (role === "failed") {
        o = { ...o, mark: null, expect: { ...o.expect, failed: w.gh.failed } };
      } else {
        o = { ...o, stuck: true, expect: { ...o.expect, trigger: w.gh.trigger } };
      }
    }
  }
  let x = hear(
    { ...w, inflight: null },
    M.step(w.record, { kind, write: f.write }, w.now, T),
    allowed,
  );
  const said = {
    refused: x.o.saidRefused - o0.saidRefused,
    requeued: x.o.saidRequeued - o0.saidRequeued,
  };
  if (allowed.includes("refused") && said.refused !== 1) flag("not warned at the warning");
  if (allowed.includes("requeued") && said.requeued !== 1)
    flag("a re-queue GitHub shows, not said");
  o = {
    ...o,
    saidRefused: x.o.saidRefused,
    saidRequeued: x.o.saidRequeued,
    warned: o.warned || allowed.includes("refused"),
  };
  x = { ...x, o };
  return x;
};

/** The writer: reads the PR, then sends the one write the module gives, if any. */
const send = (w: World, alternative = false): World => {
  const x = applyRead(w, {
    pr: true,
    labels: labelsOf(w.gh),
    state: w.gh.state,
    readAt: w.now,
    beyond: false,
  });
  const write = M.nextWrite(x.record, fresh(x), x.now);
  if (write === null) return x;
  void alternative;
  const o = x.o;
  if (x.gh.state !== "open") flag("a write sent to a PR not open");
  if (o.wants[write.role] !== write.value || !eligible(o, write.role))
    flag("a write the latest decision does not call for");
  if (
    o.kind === "out" &&
    write.role === "trigger" &&
    eligible(o, "failed") &&
    x.now >= (o.retryAt.failed ?? 0)
  ) {
    flag("an ejection's trigger written before its failed");
  }
  if (x.now < (o.retryAt[write.role] ?? 0)) flag("due before its backoff");
  if (o.personAfter[write.role]) flag("a person's change after the queue's write undone");
  const sent = hear(x, M.step(x.record, { kind: "sent", write }, x.now, T));
  if (M.nextWrite(sent.record, fresh(sent), sent.now) !== null)
    flag("a second write while one is in flight");
  return { ...sent, inflight: { write, stale: false, landed: false } };
};

/** The lane's sync on a fresh snapshot, with the git ref read beside it (W1, W3). */
const tick = (w: World): World => {
  let x = applyRead(
    { ...w, reads: [] },
    { pr: false, labels: labelsOf(w.gh), state: w.gh.state, readAt: w.now, beyond: false },
  );
  // A re-queue not yet written in full, the PR pushed since: the queue backs out, failed on again.
  const o0 = x.o;
  const backOut =
    o0.kind === "admit" &&
    o0.requeueHead !== null &&
    o0.requeueHead !== x.gh.head &&
    x.now > o0.at &&
    admitting(o0) &&
    o0.answered.failed === undefined;
  const headRead: MembershipEvent = { kind: "headRead", head: h(x.gh.head), readAt: x.now };
  x = backOut
    ? {
        ...decided(x, headRead, "out", { trigger: false, failed: true }),
        o: { ...decided(x, headRead, "out", { trigger: false, failed: true }).o, mark: o0.mark },
      }
    : hear(x, M.step(x.record, headRead, x.now, T));
  const observed = fresh(x);
  const leave = (y: World): World => ({
    ...y,
    lane: false,
    pin: y.pin === null ? null : M.pinLeft(y.pin, y.now, T),
    o: {
      ...y.o,
      joinedAt: null,
      queuedHeads: y.o.queuedHeads.filter((q) => q.at + T.settle > y.now),
      published: [],
    },
  });
  if (observed.state !== "open")
    return { ...leave(x), pin: null, o: { ...leave(x).o, queuedHeads: [] } };
  const wanted = listed(observed) && M.inQueue(x.record, observed, T) !== null;
  if (!wanted) return leave(x);
  if (!x.fork) return { ...x, lane: true };
  const judged = M.judgePin(
    x.pin ?? Pins.NO_PIN,
    { head: h(x.gh.head), inLane: x.lane, webhooks: x.webhooks, now: x.now },
    T,
  );
  if (judged.verdict === "keep" || judged.verdict === "join") {
    const head = x.gh.head;
    // P6: in only at a head a person queued since it last left, or the queue's own push.
    const ok = x.lane
      ? head === x.o.joinedAt || x.o.published.includes(head)
      : x.webhooks
        ? x.o.queuedHeads.some((q) => q.head === head)
        : true;
    if (!ok) flag("a fork in the lane at a head nobody queued");
    const joinedAt = x.lane ? x.o.joinedAt : head;
    return {
      ...x,
      lane: true,
      pin: judged.pin,
      o: { ...x.o, joinedAt, queuedHeads: x.lane ? x.o.queuedHeads : [] },
    };
  }
  if (x.webhooks && !x.lane && x.o.queuedHeads.some((q) => q.head === x.gh.head)) {
    flag("a fork not let in at the head its label went on at");
  }
  if (
    judged.verdict === "drop" &&
    x.lane &&
    (x.gh.head === x.o.joinedAt || x.o.published.includes(x.gh.head))
  ) {
    flag("a fork dropped at a head it may merge");
  }
  if (judged.verdict === "wait") return { ...x, lane: false, pin: judged.pin };
  const y = drop({ ...x, pin: judged.pin });
  return { ...leave(y), pin: judged.pin };
};

/** The re-queue pass on a ref read: checks passed on its head. */
const verdict = (w: World, ref: Ref): World => {
  const observed = fresh(w);
  const before = w.record;
  const next = M.step(
    w.record,
    { kind: "checksPassed", head: h(ref.head), readAt: ref.readAt, observed },
    w.now,
    T,
  );
  if (JSON.stringify(next.record) === JSON.stringify(before)) return hear(w, next);
  // P7: only a mark, for another head, read after the ejection that set it, never a fork.
  const o = w.o;
  if (o.mark === null) flag("re-queued with no retry mark");
  else if (ref.head === o.mark) flag("re-queued on the head that failed");
  else if (ref.beforeEject) flag("re-queued on a ref read older than the ejection");
  if (w.fork) flag("a fork re-queued");
  if (w.gh.state !== "open") flag("re-queued, not open");
  if (admitting(o)) flag("re-queued while being taken in");
  return decided(
    w,
    { kind: "checksPassed", head: h(ref.head), readAt: ref.readAt, observed },
    "admit",
    { trigger: true, failed: false },
    ref.head,
  );
};

// ---------------------------------------------------------------------------------------------
// What can happen.

type Action = readonly [string, (w: World) => World];

const actions = (w: World, without: ReadonlyArray<string>): ReadonlyArray<Action> => {
  const out: Array<Action> = [];
  const open = w.gh.state === "open";
  const push = (name: string, f: (w: World) => World) => out.push([name, f]);
  // People.
  if (w.gh.state !== "merged") {
    for (const role of ROLES) {
      const value = !w.gh[role];
      const name = `${value ? "add" : "remove"} ${role}`;
      if (role === "trigger" && value && w.fork && w.webhooks && open) {
        push(name, (x) => ({ ...personSets(x, role, value), hook: x.gh.head }));
        push(`${name} (webhook lost)`, (x) => personSets(x, role, value));
      } else push(name, (x) => personSets(x, role, value));
    }
    if (open && w.gh.trigger)
      push("relabel trigger", (x) => personSets(personSets(x, "trigger", false), "trigger", true));
  }
  if (open && w.gh.head + 1 < w.heads)
    push("push", (x) => ({ ...x, gh: { ...x.gh, head: x.gh.head + 1 } }));
  if (open && w.gh.head > 0) push("force-push back", (x) => ({ ...x, gh: { ...x.gh, head: 0 } }));
  if (open) push("close", (x) => change(x, { state: "closed" }));
  if (w.gh.state === "closed") push("reopen", (x) => change(x, { state: "open" }));
  if (open) push("merge", (x) => change(x, { state: "merged" }));
  // CI on the head.
  if (w.ci[w.gh.head] === "pending") {
    push("ci passed", (x) => ({ ...x, ci: x.ci.map((c, i) => (i === x.gh.head ? "passed" : c)) }));
    push("ci failed", (x) => ({ ...x, ci: x.ci.map((c, i) => (i === x.gh.head ? "failed" : c)) }));
  }
  // Snapshot reads, taken now and applied in this instant in the order taken (W1); or a
  // replica's, with the labels and the state from before the last change.
  const taken =
    (beyond: boolean, g: { trigger: boolean; failed: boolean; state: State }) =>
    (x: World): World => ({
      ...x,
      reads: [
        ...x.reads,
        {
          pr: false,
          labels: { trigger: g.trigger, failed: g.failed },
          state: g.state,
          readAt: x.now,
          beyond,
        },
      ],
    });
  if (w.reads.length < 2) {
    push("take a read", taken(false, w.gh));
    const recent = w.now - w.gh.changedAt < T.settle;
    const prev = w.gh.prev;
    const same =
      prev.trigger === w.gh.trigger && prev.failed === w.gh.failed && prev.state === w.gh.state;
    if (!same && recent) push("take a lagging read", taken(false, prev));
    if (!same && !recent && w.now - w.gh.changedAt < PAST)
      push("take a read lagging past settle", taken(true, prev));
  }
  const [oldest] = w.reads;
  if (oldest !== undefined)
    push("apply a read", (x) => applyRead({ ...x, reads: x.reads.slice(1) }, oldest));
  if (w.reads.length === 0) push("tick", tick);
  // The git ref for the re-queue pass, judged now or a tick later.
  if (w.ref === null && w.ci[w.gh.head] === "passed") {
    push("take a ref read", (x) => ({
      ...x,
      ref: { head: x.gh.head, readAt: x.now, beforeEject: false },
    }));
  }
  const ref = w.ref;
  if (ref !== null && w.ci[ref.head] === "passed")
    push("checks passed on the ref read", (x) => verdict({ ...x, ref: null }, ref));
  // The lane's decisions.
  if (w.lane && open) {
    if (w.ci[w.gh.head] === "failed") {
      push("eject for checks", (x) => {
        const y = decided(
          x,
          { kind: "ejected", checksFailedAt: h(x.gh.head), fork: x.fork },
          "out",
          { trigger: false, failed: true },
        );
        const ref = y.ref === null ? null : { ...y.ref, beforeEject: true };
        const bothOffSince = !x.gh.trigger && !x.gh.failed;
        return {
          ...y,
          ref,
          o: { ...y.o, mark: x.fork ? null : x.gh.head, bothOffSince, lagEnded: false },
        };
      });
    }
    push("eject not for checks", (x) => {
      const y = decided(x, { kind: "ejected", checksFailedAt: null, fork: x.fork }, "out", {
        trigger: false,
        failed: true,
      });
      return { ...y, o: { ...y.o, mark: null } };
    });
    if (w.ci[w.gh.head] === "passed") {
      push("the queue merges", (x) => {
        const y = hear(
          change(x, { state: "merged" }),
          M.step(x.record, { kind: "merged" }, x.now, T),
        );
        return {
          ...y,
          lane: false,
          o: {
            ...y.o,
            kind: null,
            wants: {},
            stage: null,
            mark: null,
            shut: true,
            stuck: false,
            expect: labelsOf(x.gh),
          },
        };
      });
    }
    if (w.fork && w.gh.head + 1 < w.heads) {
      push("publish to the fork", (x) => ({
        ...x,
        gh: { ...x.gh, head: x.gh.head + 1 },
        pin: M.pinPublished(x.pin ?? Pins.NO_PIN, h(x.gh.head + 1)),
        o: { ...x.o, published: [...x.o.published, x.gh.head + 1] },
      }));
    }
  }
  if (w.layer && w.lane)
    push("drop: the sibling was ejected", (x) => ({ ...drop(x), lane: false }));
  if (w.layer && !w.lane && open) {
    push("join", (x) => decided(x, { kind: "joined" }, "admit", { trigger: true, failed: false }));
  }
  // Writes, one in flight (the module's).
  // The writer wakes when a write is armed and due, reads the PR, and sends what the module gives.
  const armed = M.nextWriteAt(w.record, w.now);
  if (w.inflight === null && armed !== null && armed <= w.now) push("send", (x) => send(x));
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
      pin: M.pinLabeled(x.pin ?? Pins.NO_PIN, h(hook), x.now),
      o: {
        ...x.o,
        queuedHeads: [...x.o.queuedHeads.filter((q) => q.head !== hook), { head: hook, at: x.now }],
      },
    }));
  }
  push("time", passTime);
  return out.flatMap(([name, f]): ReadonlyArray<Action> => {
    if (without.some((x) => name.startsWith(x))) return [];
    const kind = budgetOf(name);
    if (kind === null) return [[name, f]];
    if (w.budget[kind] <= 0) return [];
    return [[name, (x: World) => f({ ...x, budget: { ...x.budget, [kind]: x.budget[kind] - 1 } })]];
  });
};

const budgetKinds = new Map<string, keyof Budget | null>();
/** Which bound an action spends. */
const budgetOf = (name: string): keyof Budget | null => {
  const known = budgetKinds.get(name);
  if (known !== undefined) return known;
  const kind = budgetKind(name);
  budgetKinds.set(name, kind);
  return kind;
};
const budgetKind = (name: string): keyof Budget | null => {
  if (/^(add|remove|relabel|push|force|close|reopen|merge)\b/.test(name)) return "person";
  if (/^(eject|drop|join|checks passed|the queue merges)\b/.test(name)) return "decide";
  if (/^take /.test(name)) return "read";
  if (/^write (refused|lost)|^write's answer lost/.test(name)) return "refuse";
  return null;
};

/** A unit of the DO's clock: reads not applied are never applied (W1); a ref read lives a tick. */
const passTime = (w: World): World => {
  // A person's change to a GitHub-open PR makes it shown open again: the module's memory of a
  // close ends with the reopen.
  const o = w.gh.state === "open" && w.o.shut ? { ...w.o, shut: false } : w.o;
  return {
    ...w,
    now: w.now + 1,
    reads: [],
    ref: w.ref !== null && w.now + 1 - w.ref.readAt > 1 ? null : w.ref,
    o,
  };
};

// ---------------------------------------------------------------------------------------------
// Properties of every reachable state.

const everyHead = [h(0), h(1), h(2)];

const properties = (w: World) => {
  const observed = fresh(w);
  // P5: a read of a PR not open says it is out, with nothing to write and no checks awaited.
  for (const o of [observed, ...w.reads.map((r) => observedOf(w, r))]) {
    if (o.state === "open") continue;
    if (M.inQueue(w.record, o, T) !== null) flag("in, not open");
    if (M.nextWrite(w.record, o, w.now) !== null) flag("a write due on a PR not open");
    if (everyHead.some((x) => M.awaitsChecks(w.record, o, x, T))) flag("awaits checks, not open");
  }
  // P7: no retry mark from nothing.
  if (w.o.mark === null && everyHead.some((x) => M.awaitsChecks(w.record, observed, x, T))) {
    if (!w.o.lagEnded || w.o.mark !== null) flag("awaits checks with no retry mark");
  }
  // P10: the wakeup is never in the past, and something due has a time armed for it.
  const at = M.nextWriteAt(w.record, w.now);
  if (at !== null && at < w.now) flag("nextWriteAt in the past");
  const pendingRoles = ROLES.filter((r) => eligible(w.o, r));
  if (w.gh.state === "open" && w.inflight === null && pendingRoles.length > 0 && at === null) {
    flag("a write pending with no time armed for it");
  }
  // P4: due once its backoff has passed.
  if (
    w.gh.state === "open" &&
    w.inflight === null &&
    pendingRoles.some((r) => w.now >= (w.o.retryAt[r] ?? 0))
  ) {
    if (M.nextWrite(w.record, observed, w.now) === null)
      flag("not due when its backoff has passed");
  }
  // P9: a record that can go changes nothing by going.
  if (w.record !== null && M.prunable(w.record)) {
    const ask = (r: MembershipRecord | null) =>
      JSON.stringify([
        M.inQueue(r, observed, T),
        M.nextWrite(r, observed, w.now),
        M.nextWriteAt(r, w.now),
        M.settlesAt(r, T),
        everyHead.map((x) => M.awaitsChecks(r, observed, x, T)),
      ]);
    if (ask(w.record) !== ask(null)) flag("pruned, it would differ");
  }
  rest(w);
};

const rested = new Set<number>();

/**
 * Liveness: with no person acting, the queue alone comes to rest, writes answered, every held
 * label settled and read, and then GitHub, the lane and the record agree with the history.
 */
const rest = (w0: World) => {
  // From a state with a read, ref read, webhook or write pending, rest begins by doing what an
  // action of the search does: its result is that of a state the search reaches and checks.
  if (w0.reads.length > 0 || w0.ref !== null || w0.hook !== null || w0.inflight !== null) return;
  const k = hash(key(w0));
  if (rested.has(k)) return;
  rested.add(k);
  let x: World = { ...w0, ref: null };
  if (w0.hook !== null) {
    const hook = w0.hook;
    x = {
      ...x,
      hook: null,
      pin: M.pinLabeled(x.pin ?? Pins.NO_PIN, h(hook), x.now),
      o: {
        ...x.o,
        queuedHeads: [...x.o.queuedHeads.filter((q) => q.head !== hook), { head: hook, at: x.now }],
      },
    };
  }
  for (const r of w0.reads) x = applyRead({ ...x, reads: [] }, r);
  x = { ...x, reads: [] };
  let still = false;
  for (let i = 0; i < 16 && !still; i++) {
    const f = x.inflight;
    if (f !== null)
      x = answer(f.landed ? x : { ...lands(x, f), inflight: { ...f, landed: true } }, "written");
    const at = M.nextWriteAt(x.record, x.now);
    if (at !== null) {
      x = { ...x, now: Math.max(x.now, at) };
      const y = send(x);
      if (y.inflight !== null) {
        x = y;
        continue;
      }
      // Nothing sent: its read was in the decision's instant, or showed it not open. Time passes.
      x = { ...y, now: y.now + 1 };
    }
    const settles = M.settlesAt(x.record, T);
    if (settles !== null && settles > x.now + 100) break;
    x = { ...x, now: Math.max(x.now, settles ?? x.now) };
    const before = JSON.stringify([x.record, x.lane, x.pin]);
    x = tick(x);
    if (x.fork && !x.lane && x.pin?.waitingSince !== null && x.pin?.waitingSince !== undefined) {
      x = tick({ ...x, now: x.now + T.pinWait });
    }
    still =
      JSON.stringify([x.record, x.lane, x.pin]) === before &&
      M.nextWriteAt(x.record, x.now) === null &&
      M.settlesAt(x.record, T) === null &&
      x.inflight === null;
  }
  if (!still) return flag("never comes to rest");
  const observed = fresh(x);
  const o = x.o;
  if (x.gh.state !== "open") {
    if (!M.prunable(x.record)) flag("at rest a PR not open keeps a record");
    if (x.lane) flag("at rest a PR not open in the lane");
    return;
  }
  // P8, P2: GitHub shows the last word on each label: a person's, or the latest decision's.
  const gh = labelsOf(x.gh);
  if (gh.trigger !== o.expect.trigger || gh.failed !== o.expect.failed) {
    flag(
      `at rest GitHub shows ${JSON.stringify(gh)}, the last word was ${JSON.stringify(o.expect)}`,
    );
  }
  // P1: the next read alone decides, except an ejection GitHub refused, out until a person acts.
  const queued = M.inQueue(x.record, observed, T) !== null;
  if (o.stuck ? queued : queued !== gh.trigger)
    flag("at rest the queue and GitHub disagree on the trigger");
  if (x.lane !== queued) flag("at rest the lane and membership disagree");
  // P9: a record ends once nothing is pending, unless a retry mark or a refused ejection stands.
  const keep = o.mark !== null || o.stuck;
  if (M.prunable(x.record) === keep)
    flag(keep ? "at rest the retry mark lost" : "at rest a record that cannot end");
  // P7: at rest, checks passing on another head re-queue it exactly when the history says so.
  for (const head of everyHead) {
    // An ejection whose trigger GitHub refused is out, whatever the label says.
    const due =
      o.mark !== null && head !== h(o.mark) && !x.fork && gh.failed && (o.stuck || !gh.trigger);
    if (M.awaitsChecks(x.record, observed, head, T) !== due) {
      flag(
        due ? "at rest not awaiting the checks it should" : "at rest awaiting checks it should not",
      );
    }
  }
};

// ---------------------------------------------------------------------------------------------
// The search.

/** A 52-bit hash of a key: two FNV-1a passes. At a few million states a collision is unlikely. */
const hash = (k: string): number => {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < k.length; i++) {
    const c = k.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return (a >>> 0) * 0x100000 + ((b >>> 0) & 0xfffff);
};

const serialized = new WeakMap<object, readonly [number, string]>();
/** `opaque`, remembered per object and clock: most steps leave the record as it was. */
const opaqueOf = (v: object | null, now: number): string => {
  if (v === null) return "_";
  const hit = serialized.get(v);
  if (hit !== undefined && hit[0] === now) return hit[1];
  const out = opaque(v, now);
  serialized.set(v, [now, out]);
  return out;
};

/** The record and pin, generically: times as distances from now, older ones all alike. */
const opaque = (v: unknown, now: number): string => {
  if (v === null || v === undefined) return "_";
  if (typeof v === "number")
    return String(v >= T0 / 2 ? Math.max(-PAST, Math.min(PAST * 3, v - now)) : v);
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "1" : "0";
  if (Array.isArray(v)) return `[${v.map((x) => opaque(x, now)).join(",")}]`;
  // A field by its first letter and length: no two fields of one object share both.
  let out = "{";
  for (const k in v as Record<string, unknown>)
    out += `${k[0]}${k.length}${opaque((v as Record<string, unknown>)[k], now)}`;
  return `${out}}`;
};

const rel = (t: number | undefined, now: number) =>
  t === undefined ? "_" : Math.max(-PAST, Math.min(PAST * 3, t - now));

/** A direct key: the world, its times relative to now, dead history forgotten. */
const key = (w: World): string => {
  const g = w.gh;
  const o = w.o;
  const age = w.now - g.changedAt;
  const lag = age < T.settle ? "r" : age < PAST ? "l" : "o";
  const prev = lag === "o" ? "" : `${+g.prev.trigger}${+g.prev.failed}${g.prev.state[0]}`;
  const live = o.kind !== null || w.inflight !== null;
  const t = (m: Partial<Record<Role, unknown>>, f: (v: unknown) => unknown) =>
    `${m.trigger === undefined ? "_" : f(m.trigger)},${m.failed === undefined ? "_" : f(m.failed)}`;
  const num = (v: unknown) => rel(v as number, w.now);
  const one = () => 1;
  const oracle = live
    ? `${o.kind}${t(o.wants, (v) => +(v as boolean))}${o.requeue ? "q" : ""}|${t(o.answered, num)}|${t(o.tries, String)}|${t(o.retryAt, num)}|${t(o.gaveUp, one)}|${t(o.ended, one)}|${o.stage}|${t(o.personAfter, one)}|${o.saidRefused}${o.saidRequeued}${+o.warned}|${rel(o.at, w.now)}`
    : "";
  return [
    `${+g.trigger}${+g.failed}${g.state[0]}${g.head}${lag}${prev}`,
    w.ci.map((c) => c[0]).join(""),
    `${+w.fork}${+w.webhooks}${+w.layer}${+w.lane}`,
    opaqueOf(w.record, w.now),
    opaqueOf(w.pin, w.now),
    w.reads
      .map((r) => `${+r.pr}${+r.labels.trigger}${+r.labels.failed}${r.state[0]}${+r.beyond}`)
      .join(";"),
    w.ref === null ? "" : `${w.ref.head}${rel(w.ref.readAt, w.now)}${+w.ref.beforeEject}`,
    w.inflight === null
      ? ""
      : `${w.inflight.write.role[0]}${+w.inflight.write.value}${+w.inflight.stale}${+w.inflight.landed}${rel(w.inflight.write.id, w.now)}`,
    `${w.hook ?? ""}`,
    oracle,
    `${o.mark ?? "_"}${+o.bothOffSince}${+o.lagEnded}${+o.expect.trigger}${+o.expect.failed}${+o.stuck}${+o.shut}`,
    `${o.queuedHeads.map((q) => `${q.head}${rel(q.at, w.now)}`).join("")}/${o.published.join("")}/${o.joinedAt ?? "_"}${o.requeueHead ?? "_"}`,
  ].join("|");
};

/** The search stops here rather than run out of memory. */
const CAP = Number(process.env.MODEL_CAP ?? 2_500_000);
/** Each start's size and time, for the log. */
const sizes: Array<string> = [];

interface Result {
  readonly states: number;
  /** "property: path" for each property broken. */
  readonly failures: ReadonlyArray<string>;
}

/** Breadth first to a fixpoint; for a wrong module, until `want` are all broken, `perStart` each. */
const explore = (
  impl: Impl,
  starts: ReadonlyArray<Start>,
  want: ReadonlyArray<string> = [],
  perStart = Number.POSITIVE_INFINITY,
): Result => {
  M = impl;
  failures = new Map();
  rested.clear();
  const done = () =>
    want.length === 0
      ? failures.size > 0
      : want.every((x) => [...failures.keys()].some((k) => k.startsWith(x)));
  let states = 0;
  const only = process.env.MODEL_START;
  for (const s of starts.filter((_, i) => only === undefined || String(i) === only)) {
    const before = states;
    const t0 = performance.now();
    // Each state by the hash of its key; its parent and the action that led to it, by index.
    const seen = new Map<number, number>();
    const parent: Array<number> = [-1];
    const via: Array<string> = [s.name];
    seen.set(hash(key(start(s))), 0);
    const trace = (i: number, last: string) => {
      const steps: Array<string> = [last];
      for (let at = i; at > 0; at = parent[at] ?? 0) steps.push(via[at] ?? "");
      return [s.name, ...steps.reverse()].join(" > ");
    };
    let frontier: Array<readonly [World, number]> = [[start(s), 0]];
    path = () => s.name;
    properties(start(s));
    while (frontier.length > 0 && !done() && states - before < perStart) {
      const next: Array<readonly [World, number]> = [];
      for (const [w, i] of frontier) {
        for (const [name, f] of actions(w, s.without ?? [])) {
          path = () => trace(i, name);
          const x = f(w);
          const kx = hash(
            `${key(x)}#${x.budget.person}${x.budget.decide}${x.budget.read}${x.budget.refuse}`,
          );
          if (seen.has(kx)) continue;
          seen.set(kx, parent.length);
          next.push([x, parent.length]);
          parent.push(i);
          via.push(name);
          states += 1;
          properties(x);
          if (done()) break;
        }
        if (done()) break;
      }
      frontier = next;
      if (states > CAP) throw new Error(`${s.name}: more than ${CAP} states`);
    }
    sizes.push(`${s.name}: ${states - before} states, ${Math.round(performance.now() - t0)} ms`);
    if (want.length === 0 && perStart === Number.POSITIVE_INFINITY && states - before < 1_000)
      flag(`${s.name}: explored only ${states - before} states`);
    rested.clear();
    if (done()) break;
  }
  M = REAL;
  return { states, failures: [...failures].map(([what, at]) => `${what}: ${at}`) };
};

// ---------------------------------------------------------------------------------------------
// Wrong modules, each with properties of the model it must break.

const FOREVER = 1e12;
const slow = (t: Timing, over: Partial<Timing>): Timing => ({ ...t, ...over });
const lift =
  (over: Partial<Timing>) =>
  (impl: Impl): Impl => ({
    ...impl,
    step: (r, e, now, t) => impl.step(r, e, now, slow(t, over)),
    inQueue: (r, o, t) => impl.inQueue(r, o, slow(t, over)),
    settlesAt: (r, t) => impl.settlesAt(r, slow(t, over)),
    awaitsChecks: (r, o, head, t) => impl.awaitsChecks(r, o, head, slow(t, over)),
  });
const withStep = (
  f: (r: MembershipRecord | null, e: MembershipEvent, now: number, t: Timing) => Next | null,
): Impl => ({
  ...REAL,
  step: (r, e, now, t) => f(r, e, now, t) ?? REAL.step(r, e, now, t),
});

const WRONG: ReadonlyArray<readonly [string, Impl, ReadonlyArray<string>]> = [
  [
    "does nothing",
    {
      ...REAL,
      step: () => ({ record: null, say: [] }),
      inQueue: () => null,
      nextWrite: () => null,
      nextWriteAt: () => null,
      settlesAt: () => null,
      awaitsChecks: () => false,
      prunable: () => true,
    },
    ["at rest the queue and GitHub disagree on the trigger"],
  ],
  [
    "does everything",
    {
      ...REAL,
      step: (r) => ({ record: r, say: ["refused", "requeued"] }),
      inQueue: (_, o) => o.base,
      nextWrite: () => ({ id: 0, role: "trigger", value: true }),
      nextWriteAt: (_, now) => now,
      awaitsChecks: () => true,
      prunable: () => true,
    },
    ['said "refused" when nothing called for it', "in, not open"],
  ],
  ["never prunes", { ...REAL, prunable: () => false }, ["at rest a record that cannot end"]],
  [
    "ignores forks",
    {
      ...REAL,
      judgePin: (pin, at) => ({ verdict: at.inLane ? "keep" : "join", pin }),
      awaitsChecks: (r, o, head, t) => REAL.awaitsChecks(r, { ...o, fork: false }, head, t),
    },
    ["a fork in the lane at a head nobody queued"],
  ],
  [
    "ignores webhooks",
    { ...REAL, pinLabeled: (pin) => pin },
    ["a fork not let in at the head its label went on at"],
  ],
  ["never settles", lift({ settle: FOREVER })(REAL), ["never comes to rest"]],
  [
    "never retries a write",
    lift({ firstBackoff: FOREVER, ceiling: FOREVER })(REAL),
    ["not due when its backoff has passed"],
  ],
  // The reviewer's seven (review of ee22ad39), as they apply to this API.
  [
    "never takes back an unwritten re-queue on a push (W_NO_BACKOUT)",
    withStep((r, e) => (e.kind === "headRead" ? { record: r, say: [] } : null)),
    ["at rest GitHub shows"],
  ],
  [
    "writes an ejection's trigger first (W_TRIGGER_FIRST)",
    {
      ...REAL,
      nextWrite: (r, o, now) => {
        const w = REAL.nextWrite(r, o, now);
        return w !== null && w.role === "failed" && w.value
          ? { ...w, role: "trigger", value: false }
          : w;
      },
    },
    ["an ejection's trigger written before its failed"],
  ],
  [
    "keeps the mark on an ejection not for checks (W_KEEP_MARK_ON_NONCHECKS_EJECT)",
    withStep((r, e, now, t) =>
      e.kind === "ejected" && e.checksFailedAt === null
        ? REAL.step(r, { ...e, checksFailedAt: r?.failedAt?.head ?? null }, now, t)
        : null,
    ),
    ["at rest awaiting checks it should not"],
  ],
  [
    "forgets a lost answer (W_FORGET_LOST)",
    withStep((r, e) =>
      e.kind === "lost" ? { record: r === null ? null : { ...r, sending: null }, say: [] } : null,
    ),
    ["due before its backoff"],
  ],
  [
    "never accepts the queue's own push to a fork (W_FORK_NO_PUBLISH)",
    { ...REAL, pinPublished: (pin) => pin },
    ["a fork dropped at a head it may merge"],
  ],
  [
    "reads statelessly and never writes (W_STATELESS_NO_WRITES)",
    {
      ...REAL,
      step: () => ({ record: null, say: [] }),
      inQueue: (_, o) => (o.state === "open" && o.labels.trigger ? o.base : null),
      nextWrite: () => null,
      nextWriteAt: () => null,
      settlesAt: () => null,
      awaitsChecks: () => false,
      prunable: () => true,
    },
    ["at rest GitHub shows", "an ejection overturned by a read before it settled"],
  ],
];

describe("membership model", () => {
  it("every property on every reachable state, from every start", { timeout: 600_000 }, () => {
    const t0 = performance.now();
    const result = explore(REAL, STARTS);
    console.log(
      `membership model: ${result.states} states, ${Math.round(performance.now() - t0)} ms\n  ${sizes.join("\n  ")}`,
    );
    for (const f of result.failures) console.log(f);
    expect(result.failures).toEqual([]);
  });

  for (const [name, impl, fails] of WRONG) {
    it(`a module that ${name} breaks what it must`, { timeout: 600_000 }, () => {
      // Each start searched only so far: a wrong module breaks its properties early or not at all.
      const result = explore(impl, STARTS, fails, 60_000);
      console.log(
        `a module that ${name}: ${result.states} states\n  ${result.failures.join("\n  ")}`,
      );
      for (const f of fails) expect(result.failures.some((x) => x.startsWith(f))).toBe(true);
    });
  }
});
