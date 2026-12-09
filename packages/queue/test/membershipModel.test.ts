// The membership table, model-checked: a small model of GitHub's side of a PR and of the queue's
// lanes, and an explorer that walks every reachable state of it, breadth first to a fixpoint, under
// every interleaving of what people, CI, GitHub and the queue can do. Each property is checked on
// every state reached. Time is relative: each state's clock is now, and a record's next attempt is
// how long from now.
import { describe, expect, it } from "vitest";
import {
  backoff,
  inQueue,
  type MembershipEvent,
  type MembershipRecord,
  type Observed,
  ROLES,
  type Role,
  reconcile,
  step,
  WARN_AFTER,
  writes,
} from "../src/Membership.ts";

type Check = "pending" | "passed" | "failed";
const TRUNKS = ["main", "release"] as const;
type Trunk = (typeof TRUNKS)[number];
/** Heads are numbered by push; at most `MAX_HEAD` pushes. */
const MAX_HEAD = 2;
const LIMIT = 30_000;

/** One PR, as GitHub has it, the queue holds it, and what the properties need to remember. */
interface World {
  readonly gh: {
    readonly trigger: boolean;
    readonly failed: boolean;
    readonly head: number;
    readonly state: "open" | "closed" | "merged";
    readonly base: Trunk;
  };
  /** CI's verdict on each head. */
  readonly checks: ReadonlyArray<Check>;
  readonly record: MembershipRecord | null;
  /** Which lane holds the PR, as each lane last synced. */
  readonly lanes: { readonly main: boolean; readonly release: boolean };
  /** Heads the queue decided against since a person last asked it in. */
  readonly against: ReadonlyArray<number>;
  /** The head a pending re-queue was decided at, by the queue, on green checks. */
  readonly requeuedAt: number | null;
}

const h = (n: number) => `h${n}`;
const observed = (w: World): Observed => ({
  labels: { trigger: w.gh.trigger, failed: w.gh.failed },
  head: h(w.gh.head),
  state: w.gh.state,
  base: w.gh.base,
});
const isIn = (w: World) => inQueue(w.record, observed(w));
const decisionKey = (r: MembershipRecord | null) =>
  r === null ? "none" : JSON.stringify([r.why, r.want, r.failedAt]);

/**
 * Applies a membership event. What it says, it says once a decision: only as the record's own mark
 * of having said it goes on, which only a new decision takes off.
 */
const apply = (w: World, event: MembershipEvent): World => {
  const next = step(w.record, event, 0);
  const before = w.record;
  const after = next.record;
  const fresh = decisionKey(after) !== decisionKey(before);
  for (const say of next.say) {
    const mark = say === "requeued" ? "said" : "warned";
    const once = after?.[mark] === true && (before === null || !before[mark] || fresh);
    told.push(once ? null : `${say} said twice`);
  }
  return { ...w, record: after };
};
const told: Array<string | null> = [];
/** A decision a write of its own, landing unrecorded, undid. */
const lostDecisions: Array<number> = [];

/** A person's label change, with its `labeled` webhook delivered or not. */
const label = (w: World, role: Role, on: boolean, webhook: boolean): World => {
  let next: World = { ...w, gh: { ...w.gh, [role]: on } };
  if (on && webhook) next = apply(next, { kind: "labeled", role, observed: observed(next) });
  // A person who puts the trigger on, or leaves it on and failed off, asked for the PR.
  if ((role === "trigger" && on) || (next.gh.trigger && !next.gh.failed)) {
    next = { ...next, against: [] };
  }
  return next;
};

/** A read of GitHub by the tick of `trunks`: the record reconciled, and those lanes synced. */
const read = (w: World, trunks: ReadonlyArray<Trunk>): World => {
  let next = apply(w, { kind: "observed", observed: observed(w) });
  const inq = isIn(next);
  const lanes = { ...next.lanes };
  for (const t of trunks) {
    if (lanes[t] && !(inq && next.gh.base === t)) lanes[t] = false;
  }
  for (const t of trunks) {
    const elsewhere = TRUNKS.some((o) => o !== t && lanes[o]);
    if (inq && next.gh.base === t && !elsewhere) lanes[t] = true;
  }
  next = { ...next, lanes };
  if (next.record !== null && next.record.why !== "requeued") next = { ...next, requeuedAt: null };
  return next;
};

/** The queue decides the PR out at what GitHub shows, and its lane lets it go in that commit. */
const decideOut = (w: World, event: MembershipEvent): World => ({
  ...apply(w, event),
  lanes: { main: false, release: false },
  against: [...new Set([...w.against, w.gh.head])].sort(),
  requeuedAt: null,
});

type Action = readonly [string, (w: World) => World];

/**
 * After a re-queue pass read the checks of `head`: a re-queue decided now stands only for the head
 * GitHub shows, whose checks passed.
 */
const requeued = (x: World, before: World, after: World, head: number): World => {
  if (after.record?.why !== "requeued" || before.record?.why === "requeued") return after;
  if (after.record.head !== h(x.gh.head) || x.checks[x.gh.head] !== "passed") {
    staleRequeues.push(`decided for h${head} at h${x.gh.head}`);
  }
  return { ...after, requeuedAt: head };
};
const staleRequeues: Array<string> = [];

/** Everything that can happen next, by whom. */
const actions = (w: World, opts: { persons: boolean } = { persons: true }): Array<Action> => {
  const out: Array<Action> = [];
  const open = w.gh.state === "open";
  if (w.gh.state === "merged") return out;
  // People.
  if (opts.persons) {
    for (const role of ROLES) {
      for (const webhook of [true, false]) {
        if (open && !w.gh[role]) {
          out.push([
            `add ${role}${webhook ? "" : " (webhook missed)"}`,
            (x) => label(x, role, true, webhook),
          ]);
        }
      }
      if (open && w.gh[role]) out.push([`remove ${role}`, (x) => label(x, role, false, false)]);
    }
    // The trigger taken off and put back between two reads: only the webhook shows it.
    if (open && w.gh.trigger) {
      out.push(["relabel trigger", (x) => label(x, "trigger", true, true)]);
    }
    if (open && w.gh.head < MAX_HEAD) {
      out.push([
        "push",
        (x) => ({
          ...x,
          gh: { ...x.gh, head: x.gh.head + 1 },
          checks: x.checks.map((c, i) => (i === x.gh.head + 1 ? "pending" : c)),
        }),
      ]);
    }
    if (open) out.push(["close", (x) => ({ ...x, gh: { ...x.gh, state: "closed" } })]);
    // Merged, by the queue or outside it.
    if (open) out.push(["merged", (x) => ({ ...x, gh: { ...x.gh, state: "merged" } })]);
    if (w.gh.state === "closed")
      out.push(["reopen", (x) => ({ ...x, gh: { ...x.gh, state: "open" } })]);
    if (open) {
      out.push([
        "retarget",
        (x) => ({ ...x, gh: { ...x.gh, base: x.gh.base === "main" ? "release" : "main" } }),
      ]);
    }
  }
  // CI.
  // A failed run run again may pass, on the same head.
  if (w.checks[w.gh.head] === "failed") {
    out.push([
      "ci rerun passed",
      (x) => ({ ...x, checks: x.checks.map((v, i) => (i === x.gh.head ? "passed" : v)) }),
    ]);
  }
  if (w.checks[w.gh.head] === "pending") {
    for (const c of ["passed", "failed"] as const) {
      out.push([
        `ci ${c}`,
        (x) => ({ ...x, checks: x.checks.map((v, i) => (i === x.gh.head ? c : v)) }),
      ]);
    }
  }
  // The queue reads: the tick syncs both lanes; a running lane syncs only its own.
  out.push(["tick", (x) => read(x, TRUNKS)]);
  for (const t of TRUNKS) out.push([`sync ${t}`, (x) => read(x, [t])]);
  // The re-queue pass reads the checks of a PR waiting for them.
  const r = reconcile(w.record, observed(w));
  if (r !== null && open) {
    const verdict = w.checks[w.gh.head];
    if (verdict === "passed") {
      out.push([
        "checks passed",
        (x) => {
          const z = read(x, []);
          const y = apply(z, { kind: "checksPassed", head: h(x.gh.head) });
          return requeued(x, z, y, x.gh.head);
        },
      ]);
    }
    // The pass read the checks before a push, and decides after it.
    const before = w.gh.head - 1;
    if (before >= 0 && w.checks[before] === "passed") {
      out.push([
        "checks passed (read before a push)",
        (x) => {
          const z = read(x, []);
          const y = apply(z, { kind: "checksPassed", head: h(before) });
          return requeued(x, z, y, before);
        },
      ]);
    }
    if (verdict === "failed") {
      out.push([
        "checks failed",
        (x) => apply(read(x, []), { kind: "checksFailed", head: h(x.gh.head) }),
      ]);
    }
  }
  // A lane's job decides on what it read of the PR, a read that may lag a push: eject, for checks
  // only those that failed, or drop.
  if (w.lanes.main || w.lanes.release) {
    const heads = [...new Set([w.gh.head, Math.max(0, w.gh.head - 1)])];
    for (const head of heads) {
      const seen = (x: World): Observed => ({ ...observed(x), head: h(head) });
      const lag = head === w.gh.head ? "" : " (read lagging)";
      for (const forChecks of [true, false]) {
        if (forChecks && w.checks[w.gh.head] !== "failed") continue;
        out.push([
          `eject${forChecks ? " for checks" : ""}${lag}`,
          (x) =>
            decideOut(x, {
              kind: "ejected",
              observed: seen(x),
              checksFailedAt: forChecks ? h(x.gh.head) : null,
            }),
        ]);
      }
      out.push([`drop${lag}`, (x) => decideOut(x, { kind: "dropped", observed: seen(x) })]);
    }
  }
  // A stack's queue takes the PR in as a layer.
  // It relays a person's label on another layer: that person asked for this one too.
  if (open)
    out.push([
      "join",
      (x) => ({ ...apply(x, { kind: "joined", observed: observed(x) }), against: [] }),
    ]);
  // GitHub answers the first write due.
  const [first] = writes(w.record, observed(w), 0);
  if (first !== undefined) {
    const land = (x: World): World => ({ ...x, gh: { ...x.gh, [first.role]: first.value } });
    out.push([
      `write ${first.role}=${first.value} ok`,
      (x) => apply(land(read(x, [])), { kind: "written", ...first }),
    ]);
    out.push([
      `write ${first.role}=${first.value} refused`,
      (x) => apply(read(x, []), { kind: "refused" }),
    ]);
    out.push([
      `write ${first.role}=${first.value} rate limited`,
      (x) => apply(read(x, []), { kind: "limited", until: LIMIT }),
    ]);
    // GitHub made it, and the step that asked was evicted before it committed: the next read sees
    // it, and keeps the decision.
    out.push([
      `write ${first.role}=${first.value} lost`,
      (x) => {
        const before = read(x, []);
        const after = read(land(before), []);
        if (decisionKey(after.record) !== decisionKey(before.record)) lostDecisions.push(1);
        return after;
      },
    ]);
  }
  // Time passes to the record's next attempt.
  if (w.record !== null && w.record.nextAt > 0) {
    out.push([
      "time",
      (x) => (x.record === null ? x : { ...x, record: { ...x.record, nextAt: 0 } }),
    ]);
  }
  return out;
};

/**
 * The state as the explorer tells states apart. Past `WARN_AFTER` refusals more change nothing but
 * the backoff's length, and a retry's time matters only as due or not: those are kept as such.
 */
const canonical = (w: World): World => ({
  ...w,
  // Heads only move on, and only the current head's checks, or the one before, are ever read.
  checks: w.checks.map((c, i) => (i < w.gh.head - 1 ? "failed" : c)),
  // What a property asks of these is only whether they are the current head.
  against: w.against.filter((a) => a === w.gh.head),
  requeuedAt: w.requeuedAt === w.gh.head ? w.requeuedAt : null,
  record:
    w.record === null
      ? null
      : {
          ...w.record,
          attempts: Math.min(w.record.attempts, WARN_AFTER),
          nextAt: w.record.nextAt > 0 ? 1 : 0,
        },
});
const key = (w: World) => JSON.stringify(w);

const start = (labels: { trigger: boolean; failed: boolean }): World => ({
  gh: { ...labels, head: 0, state: "open", base: "main" },
  checks: Array.from({ length: MAX_HEAD + 1 }, (_, i) => (i === 0 ? "failed" : "pending")),
  record: null,
  lanes: { main: false, release: false },
  against: [],
  requeuedAt: null,
});

const STARTS: ReadonlyArray<World> = [
  start({ trigger: true, failed: false }),
  start({ trigger: false, failed: false }),
  start({ trigger: false, failed: true }),
  start({ trigger: true, failed: true }),
];

/**
 * Every state reachable from `starts`, breadth first to a fixpoint, `visit`ed as it is found with
 * the path to it, shortest first.
 */
const explore = (
  starts: ReadonlyArray<World>,
  visit: (w: World, path: () => ReadonlyArray<string>) => void,
) => {
  const parents = new Map<string, readonly [string | null, string]>();
  const path = (k: string) => () => {
    const out: Array<string> = [];
    for (let at: string | null = k; at !== null; ) {
      const [parent, action]: readonly [string | null, string] = parents.get(at) ?? [null, ""];
      if (parent !== null) out.unshift(action);
      at = parent;
    }
    return out;
  };
  let frontier: Array<World> = [];
  for (const w of starts) {
    const c = canonical(w);
    const k = key(c);
    if (parents.has(k)) continue;
    parents.set(k, [null, "start"]);
    frontier.push(c);
    visit(c, path(k));
  }
  let depth = 0;
  while (frontier.length > 0) {
    const next: Array<World> = [];
    for (const world of frontier) {
      const from = key(world);
      for (const [name, act] of actions(world)) {
        const raw = act(world);
        // A retry is never sooner than its backoff, or a rate limit.
        if (
          raw.record !== null &&
          raw.record.nextAt > 0 &&
          world.record?.nextAt !== raw.record.nextAt
        ) {
          const ok = raw.record.nextAt >= Math.min(backoff(1), LIMIT);
          if (!ok) check(false, "retried sooner than its backoff", [...path(from)(), name]);
        }
        const to = canonical(raw);
        const k = key(to);
        if (parents.has(k)) continue;
        parents.set(k, [from, name]);
        next.push(to);
        visit(to, path(k));
      }
    }
    frontier = next;
    if (next.length > 0) depth += 1;
  }
  return { states: parents.size, depth };
};

/** Only the queue, with GitHub taking every write: where a state comes to rest, if it does. */
const quiesce = (w: World, limit = 12): World | null => {
  let x = w;
  for (let i = 0; i < limit; i++) {
    x = read(x, TRUNKS);
    if (x.gh.state !== "open") return x;
    // Time passes to any retry.
    if (x.record !== null && x.record.nextAt > 0) x = { ...x, record: { ...x.record, nextAt: 0 } };
    const [first] = writes(x.record, observed(x), 0);
    if (first === undefined) {
      const again = read(x, TRUNKS);
      return key(again) === key(x) ? x : null;
    }
    x = apply({ ...x, gh: { ...x.gh, [first.role]: first.value } }, { kind: "written", ...first });
  }
  return null;
};

/** A person's actions, each followed by a read, GitHub refusing every write and every webhook missed. */
const byHand = (w: World, steps: ReadonlyArray<(x: World) => World | null>): World | null => {
  let x: World | null = w;
  for (const s of steps) {
    if (x === null) return null;
    x = s(x);
    if (x !== null) x = read(x, TRUNKS);
  }
  return x;
};
const add = (role: Role) => (x: World) => (x.gh[role] ? null : label(x, role, true, false));
const remove = (role: Role) => (x: World) => (x.gh[role] ? label(x, role, false, false) : null);
const reopen = (x: World) =>
  x.gh.state === "closed" ? { ...x, gh: { ...x.gh, state: "open" as const } } : x;

/** A person who does nothing but wait for the queue's next read. */
const wait = (x: World) => x;
const OUT_BY_HAND = [
  [wait, remove("trigger")],
  [wait, add("trigger"), remove("trigger")],
  [wait, add("failed")],
];
const IN_BY_HAND = [
  [reopen, add("trigger")],
  [reopen, remove("trigger"), add("trigger")],
  [reopen, remove("failed")],
];

const failures: Array<string> = [];
const check = (ok: boolean, what: string, path: ReadonlyArray<string>) => {
  if (!ok && failures.length < 20) failures.push(`${what}: ${path.join(" > ")}`);
};

/** Every property, on one reachable state. */
const properties = (w: World, path: () => ReadonlyArray<string>) => {
  const o = observed(w);
  const r = reconcile(w.record, o);
  const inq = isIn(w);
  const at = (ok: boolean, what: string) => {
    if (!ok) check(false, what, path());
  };
  // Only an open PR is in; a merged one leaves nothing behind.
  at(!inq || w.gh.state === "open", "a PR not open is in");
  at(w.gh.state !== "merged" || r === null, "a merged PR keeps a record");
  // Only an ejection puts the failed label on.
  if (r?.want.failed && !r.seen.failed)
    at(r.why === "ejected", "failed put on by no ejection");
  // A person's trigger, told by its webhook, takes the PR in.
  if (w.gh.state === "open" && w.gh.trigger) {
    at(
      isIn(read(label(w, "trigger", true, true), TRUNKS)),
      "a labeled trigger does not take it in",
    );
  }
  // A PR is in one lane at most.
  at(!(w.lanes.main && w.lanes.release), "in two lanes");
  // The queue never takes in a PR it decided against at that head, unless a person asked since.
  at(!(inq && w.against.includes(w.gh.head)), "taken in at a head decided against");
  // A head whose checks have not passed is never in on the strength of an older decision: a
  // re-queue not yet written stands only at the head it was decided for, whose checks passed.
  if (
    inq &&
    r?.why === "requeued" &&
    (r.want.trigger !== r.seen.trigger || r.want.failed !== r.seen.failed)
  ) {
    at(
      w.requeuedAt === w.gh.head && w.checks[w.gh.head] === "passed",
      "queued again at a head whose checks did not pass",
    );
  }
  // No fast loop: a write waiting for its retry is not made, and a read changes nothing twice.
  if (r !== null && r.nextAt > 0)
    at(writes(w.record, o, 0).length === 0, "written before its retry");
  at(key(read(read(w, TRUNKS), TRUNKS)) === key(read(w, TRUNKS)), "a read changes it twice");
  // Quiescence converges: the queue alone brings the labels to the decision, and rest.
  const rested = quiesce(w);
  at(rested !== null, "never comes to rest");
  if (rested !== null && rested.gh.state === "open" && rested.record !== null) {
    const rr = rested.record;
    at(
      rr.want.trigger === rested.gh.trigger && rr.want.failed === rested.gh.failed,
      "at rest with the labels not as decided",
    );
    at(rr.want.trigger === rr.seen.trigger && rr.want.failed === rr.seen.failed, "never at rest");
  }
  if (w.gh.state === "merged") return;
  // A person can always get it out, and back in, by hand, in a few steps.
  const out = OUT_BY_HAND.map((steps) => byHand(w, steps)).some((x) => x !== null && !isIn(x));
  at(out || w.gh.state === "closed", "a person cannot get it out");
  const back = IN_BY_HAND.map((steps) => byHand(w, steps)).some((x) => x !== null && isIn(x));
  at(back, "a person cannot get it back in");
};

/** Plays `names`, each the name of an action enabled at its turn, checking every state on the way. */
const play = (from: World, names: ReadonlyArray<string>): World => {
  let w = canonical(from);
  const done: Array<string> = [];
  properties(w, () => done);
  for (const name of names) {
    const found = actions(w).find(([n]) => n === name);
    if (found === undefined) {
      throw new Error(
        `${name} is not possible after ${done.join(" > ")}; possible: ${actions(w)
          .map(([n]) => n)
          .join(", ")}`,
      );
    }
    w = canonical(found[1](w));
    done.push(name);
    properties(w, () => [...done]);
  }
  return w;
};

/** Two PRs, each its own world, but for GitHub's rate limit and the lanes, which they share. */
interface Two {
  readonly a: World;
  readonly b: World;
}
const TWO_ACTIONS = new Set([
  "tick",
  "remove trigger",
  "add trigger (webhook missed)",
  "eject for checks",
  "time",
]);
const twoActions = (t: Two): Array<readonly [string, (t: Two) => Two]> => {
  const out: Array<readonly [string, (t: Two) => Two]> = [];
  for (const side of ["a", "b"] as const) {
    const other = side === "a" ? "b" : "a";
    for (const [name, act] of actions(t[side])) {
      const keep = TWO_ACTIONS.has(name) || name.startsWith("write ");
      if (!keep || name.endsWith(" lost")) continue;
      out.push([
        `${side}: ${name}`,
        (x) => {
          const mine = act(x[side]);
          // GitHub's rate limit is the repo's: it holds the other PR's writes too.
          const theirs = name.endsWith("rate limited")
            ? apply(x[other], { kind: "limited", until: LIMIT })
            : x[other];
          return { [side]: mine, [other]: theirs } as unknown as Two;
        },
      ]);
    }
  }
  return out;
};

describe("membership model", () => {
  it("holds for two PRs: one's refusals and failures never hold the other", () => {
    const starts: Array<Two> = [
      { a: start({ trigger: true, failed: false }), b: start({ trigger: true, failed: false }) },
    ];
    const seen = new Set(starts.map((t) => key(t.a) + key(t.b)));
    let frontier = starts;
    let states = 1;
    const t0 = performance.now();
    while (frontier.length > 0) {
      const next: Array<Two> = [];
      for (const t of frontier) {
        for (const [name, act] of twoActions(t)) {
          const raw = act(t);
          const to = { a: canonical(raw.a), b: canonical(raw.b) };
          // A refusal or a failure of one PR's write changes nothing of the other's.
          if (name.includes("refused") || name.includes(" ok")) {
            const other = name.startsWith("a:") ? "b" : "a";
            if (key(to[other]) !== key(canonical(t[other])))
              failures.push(`${name} changed the other PR`);
          }
          // The other's due writes are never held by this one's.
          for (const side of ["a", "b"] as const) {
            const r = reconcile(to[side].record, observed(to[side]));
            const due =
              r !== null &&
              r.nextAt === 0 &&
              writes(to[side].record, observed(to[side]), 0).length > 0;
            const enabled = twoActions(to).some(([n]) => n.startsWith(`${side}: write `));
            if (due && !enabled) failures.push(`${side}'s due write is held after ${name}`);
          }
          const k = key(to.a) + key(to.b);
          if (seen.has(k)) continue;
          seen.add(k);
          states += 1;
          next.push(to);
        }
      }
      frontier = next;
    }
    console.log(
      `membership model, two PRs: ${states} states, ${Math.round(performance.now() - t0)} ms`,
    );
    expect(failures).toEqual([]);
  });

  // The re-check's sequences, in the explorer's alphabet: each reachable, and each held.
  const queued = start({ trigger: true, failed: false });
  const failedAt0 = ["tick", "eject for checks", "write trigger=false ok", "write failed=true ok"];

  it("B1: an ejection judged on a lagging read never loops", () => {
    const w = play(queued, [
      "tick",
      "push",
      "ci failed",
      "eject for checks (read lagging)",
      "tick",
      "tick",
    ]);
    expect(isIn(w)).toBe(false);
    // The head it now shows is read once, its checks failed, and it is not read again.
    const after = play(w, [
      "write trigger=false ok",
      "write failed=true ok",
      "checks failed",
      "tick",
    ]);
    expect(reconcile(after.record, observed(after))?.failedAt).toBe("h1");
    expect(actions(after).some(([n]) => n === "checks failed")).toBe(true);
    expect(isIn(play(after, ["checks failed", "tick"]))).toBe(false);
  });

  it("B2: a re-queue whose removal of failed GitHub keeps refusing stays one decision", () => {
    const w = play(queued, [
      ...failedAt0,
      "push",
      "ci passed",
      "checks passed",
      "write trigger=true ok",
      "write failed=false refused",
      "time",
      "write failed=false refused",
      "time",
      "write failed=false refused",
      "tick",
      "tick",
    ]);
    expect(w.record?.why).toBe("requeued");
    expect(isIn(w)).toBe(true);
  });

  it("B3: a running lane's sync takes in no PR the queue decided out", () => {
    const w = play(queued, [
      "tick",
      "eject for checks",
      "write trigger=false refused",
      "push",
      "sync main",
      "sync release",
    ]);
    expect(w.lanes).toEqual({ main: false, release: false });
  });

  it("B4: a person's failed label on a PR the queue let go keeps it out", () => {
    const w = play(queued, [
      "tick",
      "eject for checks",
      "write trigger=false refused",
      "add failed",
      "tick",
    ]);
    expect(isIn(w)).toBe(false);
  });

  it("B5: between an ejection's two writes, what failed is kept", () => {
    const w = play(queued, [
      "tick",
      "eject for checks",
      "write trigger=false ok",
      "tick",
      "write failed=true ok",
      "push",
      "ci passed",
      "checks passed",
    ]);
    expect(w.record?.why).toBe("requeued");
  });

  it("B6: a re-queue half written, then a push, waits for the new head's checks", () => {
    const w = play(queued, [
      ...failedAt0,
      "push",
      "ci passed",
      "checks passed",
      "write trigger=true ok",
      "push",
      "tick",
    ]);
    expect(isIn(w)).toBe(false);
    expect(w.record?.failedAt).toBe("h1");
  });

  it("B8: a person who takes the trigger off while their own re-queue is written gets it out", () => {
    const w = play(start({ trigger: false, failed: true }), [
      "tick",
      "add trigger (webhook missed)",
      "tick",
      "write failed=false refused",
      "remove trigger",
      "tick",
    ]);
    expect(isIn(w)).toBe(false);
    expect(writes(w.record, observed(w), 0)).toEqual([]);
  });

  it("a PR first seen with both labels is a person's retry: in, failed to come off", () => {
    const w = play(start({ trigger: true, failed: true }), ["tick"]);
    expect(isIn(w)).toBe(true);
    expect(writes(w.record, observed(w), 0)).toEqual([{ role: "failed", value: false }]);
  });

  it("B9: a refused write waits its backoff, however soon the next read", () => {
    const w = play(queued, [
      "tick",
      "eject for checks",
      "write trigger=false refused",
      "tick",
      "tick",
    ]);
    expect(actions(w).some(([n]) => n.startsWith("write "))).toBe(false);
  });

  it("B10: no label is written on a PR closed or merged meanwhile", () => {
    const w = play(queued, [
      "tick",
      "eject for checks",
      "write trigger=false refused",
      "close",
      "time",
      "tick",
    ]);
    expect(writes(w.record, observed(w), 0)).toEqual([]);
  });

  it("holds every property on every reachable state, every interleaving", () => {
    const t0 = performance.now();
    const { states, depth } = explore(STARTS, properties);
    const ms = Math.round(performance.now() - t0);
    console.log(`membership model: ${states} states, depth ${depth}, ${ms} ms`);
    expect(told.filter((t) => t !== null)).toEqual([]);
    expect(lostDecisions).toEqual([]);
    expect(staleRequeues).toEqual([]);
    expect(failures).toEqual([]);
    expect(states).toBeGreaterThan(1000);
  });
});
