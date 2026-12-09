// Membership rows: each a named sequence of events on the module, as the wiring would send them.
// The holes the reviews found are named after them (H.., NEW-.., Addition .. of 68a4bd30's;
// HOLE .. of ee22ad39's); what the reviewed commit did on each is in
// test/fixtures/membership-holes.md. Mutants a row was written for are named after it (V.., N..).
import { describe, expect, it } from "@effect/vitest";
import {
  type ForkPin,
  judgePin,
  NO_PIN,
  pinLabeled,
  pinLeft,
  pinPublished,
} from "../src/ForkPin.ts";
import {
  awaitsChecks,
  backoff,
  inQueue,
  type Labels,
  type MembershipEvent,
  type MembershipRecord,
  nextWrite,
  nextWriteAt,
  type Observed,
  prunable,
  type Say,
  settlesAt,
  step,
  type Timing,
  type Write,
} from "../src/Membership.ts";

const T: Timing = {
  settle: 10,
  firstBackoff: 60,
  ceiling: 3600,
  warnAfter: 3,
  tries: 5,
  pinWait: 300,
};

/** One PR: GitHub's side, the record, the clock, and what was said. */
interface Pr {
  readonly now: number;
  readonly labels: Labels;
  readonly state: Observed["state"];
  readonly fork: boolean;
  readonly record: MembershipRecord | null;
  readonly said: ReadonlyArray<Say>;
}

const pr = (labels: Partial<Labels> = {}, over: Partial<Pr> = {}): Pr => ({
  now: 1_000,
  labels: { trigger: false, failed: false, ...labels },
  state: "open",
  fork: false,
  record: null,
  said: [],
  ...over,
});

type Was = Partial<Labels> & { readonly state?: Observed["state"] };

/** A read started now: GitHub as it is, or as a replica still had it. */
const read = (p: Pr, was: Was = {}): Observed => ({
  labels: { trigger: was.trigger ?? p.labels.trigger, failed: was.failed ?? p.labels.failed },
  state: was.state ?? p.state,
  base: "main",
  fork: p.fork,
  readAt: p.now,
});
const on = (p: Pr, event: MembershipEvent, t: Timing = T): Pr => {
  const next = step(p.record, event, p.now, t);
  return { ...p, record: next.record, said: [...p.said, ...next.say] };
};
const later = (p: Pr, by: number): Pr => ({ ...p, now: p.now + by });
const tick = (p: Pr, was: Was = {}): Pr => on(p, { kind: "observed", observed: read(p, was) });
const absent = (p: Pr): Pr => on(p, { kind: "absent", readAt: p.now });
/** A person changes a label on GitHub. */
const person = (p: Pr, labels: Partial<Labels>): Pr => ({
  ...p,
  labels: { ...p.labels, ...labels },
});
const due = (p: Pr): Write | null => nextWrite(p.record, read(p), p.now);
/** The writer sends the next write; GitHub answers. A written write lands; the others do not. */
const send = (p: Pr, answer: "written" | "refused" | "lost" = "written", t: Timing = T): Pr => {
  const w = due(p);
  if (w === null) throw new Error("no write due");
  let q = on(p, { kind: "sent", write: w }, t);
  if (answer === "written") q = person(q, { [w.role]: w.value });
  return on(q, { kind: answer, write: w }, t);
};
/** Every write due now, each written. */
const written = (p: Pr): Pr => {
  let q = p;
  while (due(q) !== null) q = send(q);
  return q;
};
/** A read `settle` later. */
const settled = (p: Pr): Pr => tick(later(p, T.settle));
/** A re-queue or join written in full: the trigger, a read showing it on, then failed. */
const admitted = (p: Pr): Pr => written(settled(written(p)));
const queued = (p: Pr, was: Was = {}) => inQueue(p.record, read(p, was), T);
const ejected = (p: Pr, checksFailedAt: string | null = "h0") =>
  on(p, { kind: "ejected", checksFailedAt, fork: p.fork });
const dropped = (p: Pr) => on(p, { kind: "dropped", observed: read(p) });
/** An ejection for checks at h0, written and settled. */
const settledOut = (): Pr => settled(written(ejected(pr({ trigger: true }))));
const passed = (p: Pr, head: string, readAt = p.now) =>
  on(p, { kind: "checksPassed", head, readAt, observed: read(p) });
const awaits = (p: Pr, head: string, was: Was = {}) =>
  awaitsChecks(p.record, read(p, was), head, T);

describe("membership rows", () => {
  describe("no standing disagreement", () => {
    it("NEW-1: a person putting the trigger back after an ejection is in after settle and one read", () => {
      let p = written(ejected(pr({ trigger: true })));
      p = person(later(p, 3), { trigger: true });
      expect(queued(tick(p))).toBeNull();
      p = tick(later(p, T.settle));
      expect(queued(p)).toBe("main");
      expect(due(p)).toBeNull();
    });

    it("NEW-1: a person taking failed off after an ejection opts out after settle and one read", () => {
      let p = written(ejected(pr({ trigger: true })));
      p = person(later(p, 3), { failed: false });
      p = tick(later(p, T.settle));
      expect(awaits(p, "h1")).toBe(false);
      expect(prunable(p.record)).toBe(true);
    });

    it("NEW-2, Addition 3: a person's change in the same GitHub second as another counts the same", () => {
      let p = settledOut();
      p = tick(later(person(p, { trigger: true }), 1));
      expect(queued(p)).toBe("main");
    });

    it("NEW-8: a person's failed on a dropped PR the drop did not write counts at once", () => {
      let p = written(dropped(pr({ trigger: true })));
      p = tick(person(later(p, 1), { failed: true }));
      expect(queued(p)).toBeNull();
      expect(due(p)).toBeNull();
      p = settled(p);
      expect(prunable(p.record)).toBe(true);
    });

    it("Addition 5B: a layer dropped for its sibling and labeled again by a person is in after settle", () => {
      let p = written(dropped(pr({ trigger: true })));
      p = person(later(p, 2), { trigger: true });
      expect(queued(tick(p))).toBeNull();
      expect(queued(settled(p))).toBe("main");
    });
  });

  describe("the queue's decision against lag", () => {
    it("H1a: a read started before the eject, applied after it, does not undo it", () => {
      let p = pr({ trigger: true });
      const before = read(p);
      p = written(ejected(later(p, 1)));
      p = on(p, { kind: "observed", observed: before });
      expect(queued(p, { trigger: true, failed: false })).toBeNull();
    });

    it("H1b: a replica within settle of the eject's writes does not undo it", () => {
      let p = written(ejected(pr({ trigger: true })));
      p = tick(later(p, T.settle - 1), { trigger: true, failed: false });
      expect(queued(p, { trigger: true, failed: false })).toBeNull();
      expect(awaits(p, "h1")).toBe(true);
    });

    it("NEW-3: a replica lagging past settle lets it in for that read, and the next read heals it", () => {
      let p = written(ejected(pr({ trigger: true })));
      p = tick(later(p, T.settle + 1), { trigger: true, failed: false });
      expect(queued(p, { trigger: true, failed: false })).toBe("main");
      p = tick(later(p, 1));
      expect(queued(p)).toBeNull();
      expect(awaits(p, "h1")).toBe(true);
    });

    it("NEW-3, N44: an ejection writes failed first, a re-queue the trigger first: one write at a time", () => {
      let p = ejected(pr({ trigger: true }));
      expect(due(p)).toMatchObject({ role: "failed", value: true });
      p = on(p, { kind: "sent", write: due(p) as Write });
      expect(due(p)).toBeNull();
      expect(nextWriteAt(p.record, p.now)).toBeNull();
      const q = passed(settled(written(ejected(pr({ trigger: true })))), "h1");
      expect(due(q)).toMatchObject({ role: "trigger", value: true });
    });
  });

  describe("an answer belongs to the decision that asked", () => {
    it("HOLE 1A: an older decision's answer of the same value does not answer a newer ejection", () => {
      let p = dropped(pr({ trigger: true }));
      const w1 = due(p) as Write;
      p = on(p, { kind: "sent", write: w1 });
      // It lands; a person puts the trigger back; the queue ejects; then the drop's answer comes.
      p = person(person(p, { trigger: false }), { trigger: true });
      p = ejected(later(p, 1));
      expect(due(p)).toBeNull();
      p = on(p, { kind: "written", write: w1 });
      p = settled(written(p));
      expect(p.labels).toEqual({ trigger: false, failed: true });
      expect(queued(p)).toBeNull();
    });

    it("HOLE 1B: an older decision's answer does not complete a newer re-queue", () => {
      let p = passed(settledOut(), "h1");
      const w1 = due(p) as Write;
      p = on(person(on(p, { kind: "sent", write: w1 }), { trigger: true }), {
        kind: "written",
        write: w1,
      });
      p = person(later(p, 1), { trigger: false });
      p = on(later(p, 1), { kind: "headRead", head: "h2", readAt: p.now + 1 });
      p = written(p);
      p = passed(settled(p), "h2");
      expect(p.said).toEqual([]);
      expect(awaits(p, "h3")).toBe(false);
      p = admitted(p);
      expect(p.said).toEqual(["requeued"]);
      expect(queued(p)).toBe("main");
    });

    it("N23: an older decision's answer does not reset the newer one's backoff", () => {
      let p = on(pr(), { kind: "joined" });
      const w1 = due(p) as Write;
      p = on(p, { kind: "sent", write: w1 });
      p = dropped(later(p, 1));
      p = on(person(p, { trigger: true }), { kind: "written", write: w1 });
      p = send(p, "refused");
      const at = nextWriteAt(p.record, p.now);
      expect(at).toBe(p.now + T.firstBackoff);
    });

    it("N35, N40: a refusal or a lost answer that is not for the write in flight changes nothing", () => {
      let p = ejected(pr({ trigger: true }));
      const w = due(p) as Write;
      p = send(p);
      const before = p.record;
      p = on(p, { kind: "refused", write: w });
      p = on(p, { kind: "lost", write: w });
      expect(p.record).toEqual(before);
      expect(due(p)).toMatchObject({ role: "trigger", value: false });
    });

    it("V31: a second answer for the same write changes nothing", () => {
      let p = dropped(pr({ trigger: true }));
      const w = due(p) as Write;
      p = send(p);
      const at = settlesAt(p.record, T);
      p = on(later(p, 3), { kind: "written", write: w });
      expect(settlesAt(p.record, T)).toBe(at);
    });

    it("Addition 2C: an older write landing after a newer decision's is written again", () => {
      let p = on(pr(), { kind: "joined" });
      const w1 = due(p) as Write;
      p = on(p, { kind: "sent", write: w1 });
      p = dropped(later(p, 1));
      // The join's trigger write lands and is answered after the drop was decided.
      p = on(person(p, { trigger: true }), { kind: "written", write: w1 });
      expect(due(p)).toMatchObject({ role: "trigger", value: false });
      p = settled(written(p));
      expect(queued(p)).toBeNull();
      expect(p.labels.trigger).toBe(false);
    });
  });

  describe("writes", () => {
    it("a refused write backs off, is warned once, and is given up at its tries", () => {
      let p = ejected(pr({ trigger: true }));
      p = send(p);
      for (let i = 1; i < T.tries; i++) {
        p = send(p, "refused");
        expect(due(p)).toBeNull();
        const at = nextWriteAt(p.record, p.now);
        expect(at).toBe(p.now + backoff(i, T));
        p = later(p, (at ?? p.now) - p.now);
      }
      expect(p.said).toEqual(["refused"]);
      p = send(p, "refused");
      expect(due(p)).toBeNull();
      expect(nextWriteAt(p.record, p.now)).toBeNull();
    });

    it("N02: the backoff stops at its ceiling", () => {
      const t: Timing = { ...T, tries: 10 };
      expect(backoff(6, t)).toBe(1920);
      expect(backoff(7, t)).toBe(3600);
      expect(backoff(9, t)).toBe(3600);
    });

    it("HOLE 5: a lost answer backs off and is warned of like a refusal", () => {
      let p = dropped(pr({ trigger: true }));
      for (let i = 1; i < T.tries; i++) {
        p = send(p, "lost");
        const at = nextWriteAt(p.record, p.now);
        expect(at).toBe(p.now + Math.max(T.settle, backoff(i, T)));
        p = later(p, (at ?? p.now) - p.now);
      }
      expect(p.said).toEqual(["refused"]);
    });

    it("HOLE 5: one label's refusal does not stop the other's write from being tried", () => {
      let p = ejected(pr({ trigger: true }));
      p = send(p, "refused");
      expect(due(p)).toMatchObject({ role: "trigger", value: false });
    });

    it("HOLE 5: an ejection whose trigger write is given up stays out until a person takes the trigger off", () => {
      let p = send(ejected(pr({ trigger: true })));
      for (let i = 1; i <= T.tries; i++) p = later(send(p, "refused"), T.ceiling);
      expect(due(p)).toBeNull();
      expect(nextWriteAt(p.record, p.now)).toBeNull();
      expect(queued(tick(p))).toBeNull();
      p = tick(person(p, { trigger: false }));
      p = tick(person(later(p, T.settle), { trigger: true }));
      expect(queued(p)).toBe("main");
      expect(due(p)).toBeNull();
    });

    it("HOLE 5: an ejection whose failed write is given up ends its mark, and the record can end", () => {
      let p = ejected(pr({ trigger: true }));
      for (let i = 1; i <= T.tries; i++) {
        p = send(p, "refused");
        if (i === 1) p = send(p);
        p = later(p, T.ceiling);
      }
      p = settled(p);
      expect(awaits(p, "h1")).toBe(false);
      expect(prunable(p.record)).toBe(true);
    });

    it("HOLE 5: a re-queue whose trigger write is given up is cancelled: failed and the mark kept", () => {
      let p = passed(settledOut(), "h1");
      for (let i = 1; i <= T.tries; i++) p = later(send(p, "refused"), T.ceiling);
      expect(p.labels).toEqual({ trigger: false, failed: true });
      expect(due(p)).toBeNull();
      expect(awaits(tick(p), "h1")).toBe(true);
    });

    it("N46: nextWriteAt is never in the past", () => {
      const p = ejected(pr({ trigger: true }));
      expect(nextWriteAt(p.record, p.now)).toBe(p.now);
    });

    it("writes go to an open PR only", () => {
      const p = ejected(pr({ trigger: true }));
      expect(nextWrite(p.record, read(p, { state: "closed" }), p.now)).toBeNull();
    });
  });

  describe("merged and closed", () => {
    it("HOLE 2: a PR the queue merged stays out against a replica still showing it open, for settle", () => {
      let p = on(pr({ trigger: true }), { kind: "merged" });
      p = later(p, 5);
      expect(queued(tick(p, { state: "open" }), { state: "open" })).toBeNull();
      expect(prunable(p.record)).toBe(false);
      p = later(p, T.settle);
      p = tick(p, { state: "merged" });
      expect(prunable(p.record)).toBe(true);
    });

    it("H1c/H6: a stale open read after the merged read does not bring it back", () => {
      let p = written(ejected(pr({ trigger: true })));
      const stale = read(p, { trigger: true, failed: false });
      p = tick(later(p, 1), { state: "merged" });
      p = on(later(p, 1), { kind: "observed", observed: stale });
      expect(inQueue(p.record, stale, T)).toBeNull();
    });

    it("a read of a merged PR with no record holds it out for settle", () => {
      let p = tick(pr({ trigger: true }, { state: "merged" }));
      expect(queued(later(p, 5), { state: "open" })).toBeNull();
      p = settled(p);
      expect(prunable(p.record)).toBe(true);
    });

    it("NEW-9: a late ejection on a merged PR writes nothing, and the next reads end it", () => {
      let p = ejected(pr({ trigger: true }, { state: "merged" }));
      expect(due(p)).toBeNull();
      expect(queued(p)).toBeNull();
      // The read in the ejection's instant is older than it; the next one holds it shut for settle.
      p = settled(tick(later(p, 1)));
      expect(prunable(p.record)).toBe(true);
    });

    it("HOLE 6b: a closed PR ends its record, its retry mark with it", () => {
      let p = settledOut();
      p = tick(person(later(p, 1), { trigger: true, failed: false }));
      p = tick({ ...later(p, 1), state: "closed" });
      p = settled({ ...p, state: "closed" });
      expect(prunable(p.record)).toBe(true);
    });

    it("a closed PR reopened within settle of the close read waits out settle", () => {
      let p = tick(pr({ trigger: true }, { state: "closed" }));
      p = { ...later(p, 3), state: "open" };
      expect(queued(tick(p))).toBeNull();
      expect(queued(settled(p))).toBe("main");
    });

    it("V53: never in on a read of a PR not open", () => {
      const p = pr({ trigger: true });
      expect(queued(p, { state: "closed" })).toBeNull();
      expect(queued(p, { state: "merged" })).toBeNull();
    });
  });

  describe("a PR absent from the snapshot", () => {
    it("an opt-out is seen: both labels taken off, the PR drops out of the snapshot", () => {
      let p = settledOut();
      p = absent(later(person(p, { failed: false }), 1));
      expect(prunable(p.record)).toBe(true);
    });

    it("a closed PR with failed on ends its mark: absent from the snapshot", () => {
      let p = settledOut();
      p = absent({ ...later(p, 1), state: "closed" });
      expect(prunable(p.record)).toBe(true);
    });

    it("a pending write survives absence, and stops at the writer's read of a closed PR", () => {
      let p = send(ejected(pr({ trigger: true })), "refused");
      p = send(p);
      // Trigger off, failed not yet: the snapshot does not list it.
      p = absent(later(p, 1));
      p = later(p, T.ceiling);
      expect(due(p)).toMatchObject({ role: "failed", value: true });
      const closed = tick({ ...p, state: "closed" });
      expect(due(closed)).toBeNull();
      expect(prunable(settled(closed).record)).toBe(true);
    });

    it("a re-queue a person took out is cancelled by the snapshot not listing it", () => {
      let p = written(passed(settledOut(), "h1"));
      p = absent(later(person(p, { trigger: false, failed: false }), T.settle));
      expect(p.said).toEqual([]);
      expect(due(p)).toBeNull();
    });
  });

  describe("the retry mark", () => {
    it("re-queued when checks pass on another head, said once GitHub shows it", () => {
      let p = passed(settledOut(), "h1");
      expect(queued(p)).toBeNull();
      p = written(p);
      expect(p.said).toEqual([]);
      expect(queued(p)).toBeNull();
      p = admitted(p);
      expect(p.said).toEqual(["requeued"]);
      expect(queued(p)).toBe("main");
      expect(awaits(p, "h2", { trigger: false, failed: true })).toBe(false);
    });

    it("not re-queued on the head that failed", () => {
      const p = settledOut();
      expect(awaits(p, "h0")).toBe(false);
      expect(passed(p, "h0").record).toEqual(p.record);
    });

    it("H2b: a verdict on a ref read started before the eject changes nothing", () => {
      let p = pr({ trigger: true });
      const refReadAt = p.now;
      p = written(ejected(later(p, 1), "h1"));
      expect(due(passed(p, "h0", refReadAt))).toBeNull();
    });

    it("a person taking failed off opts out, and putting it back does not opt in", () => {
      let p = settledOut();
      p = tick(later(person(p, { failed: false }), 1));
      p = tick(later(person(p, { failed: true }), 1));
      expect(awaits(p, "h1")).toBe(false);
    });

    it("HOLE 3: a person taking a half-written re-queue out after settle: nothing stripped, kept, said", () => {
      let p = passed(settledOut(), "h1");
      p = send(p);
      p = person(later(p, T.settle - 5), { trigger: false });
      p = settled(p);
      expect(due(p)).toBeNull();
      expect(p.labels).toEqual({ trigger: false, failed: true });
      expect(p.said).toEqual([]);
      expect(awaits(p, "h1")).toBe(true);
    });

    it("HOLE 3: before settle as after it: the read settle later decides", () => {
      let p = send(passed(settledOut(), "h1"));
      p = tick(person(later(p, 1), { trigger: false }));
      expect(due(p)).toBeNull();
      p = settled(p);
      expect(due(p)).toBeNull();
      expect(p.said).toEqual([]);
      expect(awaits(p, "h1")).toBe(true);
    });

    it("NEW-7: a push before the re-queue is written takes it back: failed kept on", () => {
      let p = passed(settledOut(), "h1");
      p = send(p, "refused");
      expect(awaits(p, "h1")).toBe(false);
      p = on(later(p, 1), { kind: "headRead", head: "h2", readAt: p.now + 1 });
      p = settled(written(later(p, T.ceiling)));
      expect(p.labels).toEqual({ trigger: false, failed: true });
      expect(awaits(p, "h2")).toBe(true);
    });

    it("N26, V36: a ref read in or before the re-queue's instant does not take it back", () => {
      let p = passed(settledOut(), "h1");
      const at = p.now;
      p = on(p, { kind: "headRead", head: "h0", readAt: at });
      p = on(later(p, 1), { kind: "headRead", head: "h0", readAt: at - 1 });
      expect(due(p)).toMatchObject({ role: "trigger", value: true });
    });

    it("a re-queue fully written is not taken back by a push", () => {
      let p = admitted(passed(settledOut(), "h1"));
      p = on(later(p, 1), { kind: "headRead", head: "h2", readAt: p.now + 1 });
      expect(due(p)).toBeNull();
      expect(queued(p)).toBe("main");
    });

    it("Addition 5A: a failed layer joined then dropped before its writes keeps failed and its mark", () => {
      let p = on(settledOut(), { kind: "joined" });
      p = dropped(send(p));
      p = settled(written(p));
      expect(p.labels).toEqual({ trigger: false, failed: true });
      expect(awaits(p, "h1")).toBe(true);
    });

    it("a join that lands ends the mark, and is not said as a re-queue (V46)", () => {
      const p = admitted(on(settledOut(), { kind: "joined" }));
      expect(queued(p)).toBe("main");
      expect(p.said).toEqual([]);
      expect(prunable(settled(p).record)).toBe(true);
    });

    it("HOLE 6a: a person taking failed off while queued; a drop does not put it back, and ends the mark", () => {
      let p = settledOut();
      p = settled(person(later(p, 1), { trigger: true, failed: false }));
      expect(queued(p)).toBe("main");
      p = settled(written(dropped(p)));
      expect(p.labels).toEqual({ trigger: false, failed: false });
      expect(prunable(p.record)).toBe(true);
    });

    it("a drop never writes failed back over a person who took it off within settle of the ejection", () => {
      let p = written(ejected(settled(pr({ trigger: true }))));
      p = person(later(p, 2), { failed: false });
      p = written(dropped(later(p, 1)));
      expect(p.labels.failed).toBe(false);
      p = settled(settled(p));
      expect(prunable(p.record)).toBe(true);
    });

    it("a drop carries an ejection's failed write still pending", () => {
      let p = send(ejected(pr({ trigger: true })), "refused");
      p = dropped(later(p, 1));
      p = written(later(p, T.ceiling));
      expect(p.labels).toEqual({ trigger: false, failed: true });
      expect(awaits(settled(p), "h1")).toBe(true);
    });

    it("N22: failed taken off by a person while the ejection's trigger is refused: no checks awaited", () => {
      let p = send(ejected(pr({ trigger: true })));
      p = send(settled(p), "refused");
      p = tick(person(later(p, 1), { failed: false }));
      expect(awaits(p, "h1")).toBe(false);
    });

    it("V09, V29: an ejection whose failed write is refused still awaits checks on a new head", () => {
      let p = ejected(pr({ trigger: true }));
      p = send(send(p, "refused"));
      expect(awaits(p, "h1")).toBe(true);
      p = passed(later(p, 1), "h1");
      expect(due(p)).toMatchObject({ role: "trigger", value: true });
    });

    it("V38: an ejection not for checks ends an earlier retry mark", () => {
      const p = settled(written(ejected(settledOut(), null)));
      expect(awaits(p, "h1")).toBe(false);
      expect(prunable(p.record)).toBe(true);
    });
  });

  describe("forks", () => {
    const fork = (labels: Partial<Labels> = {}) => pr(labels, { fork: true });
    const judge = (pin: ForkPin, head: string, inLane: boolean, webhooks: boolean, now: number) =>
      judgePin(pin, { head, inLane, webhooks, now }, T);

    it("NEW-5: a fork is never re-queued by a push", () => {
      const p = settled(written(ejected(fork({ trigger: true }))));
      expect(awaits(p, "h1")).toBe(false);
    });

    it("HOLE 7: a fork ejected for checks keeps no retry mark, and its record ends", () => {
      const p = settled(written(ejected(fork({ trigger: true }))));
      expect(prunable(p.record)).toBe(true);
    });

    it("NEW-4: the labeled webhook pins its head with no record, before or after the poll", () => {
      expect(judge(pinLabeled(NO_PIN, "h1", 0), "h1", false, true, 0).verdict).toBe("join");
      const waiting = judge(NO_PIN, "h1", false, true, 0);
      expect(waiting.verdict).toBe("wait");
      expect(judge(pinLabeled(waiting.pin, "h1", 5), "h1", false, true, 5).verdict).toBe("join");
    });

    it("NEW-4: a webhook racing a poll that does not show the label yet survives the leave", () => {
      const pin = pinLeft(pinLabeled(NO_PIN, "h1", 100), 105, T);
      expect(judge(pin, "h1", false, true, 106).verdict).toBe("join");
      expect(pinLeft(pinLabeled(NO_PIN, "h1", 100), 100 + T.settle, T).labeled).toBeNull();
    });

    it("Addition 4: webhooks off, a fork is pinned at the head it is first judged at", () => {
      const first = judge(NO_PIN, "h1", false, false, 0);
      expect(first.verdict).toBe("join");
      expect(judge(first.pin, "h1", true, false, 1).verdict).toBe("keep");
    });

    it("a fork's author pushing off its pin is dropped at once; the queue's own push is kept", () => {
      const pin = judge(pinLabeled(NO_PIN, "h1", 0), "h1", false, true, 0).pin;
      expect(judge(pin, "h2", true, true, 1).verdict).toBe("drop");
      expect(judge(pinPublished(pin, "h3"), "h3", true, true, 1).verdict).toBe("keep");
    });

    it("HOLE 4: a head accepted before a drop is not accepted after it: a force-push back is dropped", () => {
      let pin = judge(pinLabeled(NO_PIN, "h0", 0), "h0", false, true, 0).pin;
      pin = judge(pin, "h1", true, true, 1).pin;
      pin = judge(pinLabeled(pin, "h1", 500), "h1", false, true, 500).pin;
      expect(judge(pin, "h0", true, true, 501).verdict).toBe("drop");
      // And out of the lane, a force-push back to a head no person queued since waits for one.
      const out = pinLeft(judge(pin, "h0", true, true, 501).pin, 600, T);
      expect(judge(out, "h1", false, true, 600).verdict).toBe("wait");
    });

    it("no pin past pinWait is dropped", () => {
      const waiting = judge(NO_PIN, "h1", false, true, 0).pin;
      expect(judge(waiting, "h1", false, true, T.pinWait - 1).verdict).toBe("wait");
      expect(judge(waiting, "h1", false, true, T.pinWait).verdict).toBe("drop");
    });

    it("N48, N49: each wait starts fresh, after a join and after a drop", () => {
      let pin = judge(NO_PIN, "h1", false, true, 0).pin;
      pin = judge(pinLabeled(pin, "h1", 10), "h1", false, true, 10).pin;
      pin = pinLeft(pin, 1000, T);
      expect(judge(pin, "h2", false, true, 2000).verdict).toBe("wait");
      const timedOut = judge(
        judge(NO_PIN, "h1", false, true, 0).pin,
        "h1",
        false,
        true,
        T.pinWait,
      ).pin;
      expect(judge(timedOut, "h1", false, true, 5000).verdict).toBe("wait");
    });

    it("NEW-6: a fork's record ends like any other", () => {
      const p = settled(written(dropped(fork({ trigger: true }))));
      expect(prunable(p.record)).toBe(true);
    });
  });

  describe("records end", () => {
    it("settlesAt says when a read ends what the record holds", () => {
      let p = written(ejected(pr({ trigger: true }), null));
      expect(settlesAt(p.record, T)).toBe(p.now + T.settle);
      p = tick(later(p, T.settle));
      expect(prunable(p.record)).toBe(true);
    });

    it("V61: settlesAt is when the first label answered can be read", () => {
      let p = ejected(pr({ trigger: true }), null);
      p = send(p);
      const first = p.now;
      p = send(later(p, 5));
      expect(settlesAt(p.record, T)).toBe(first + T.settle);
    });

    it("Addition 1C: two reads applied in either order leave the same record", () => {
      const p = written(ejected(pr({ trigger: true }), null));
      const r1 = read(later(p, T.settle), { trigger: true });
      const r2 = read(later(p, T.settle + 1));
      const a = on(on(p, { kind: "observed", observed: r1 }), { kind: "observed", observed: r2 });
      const b = on(on(p, { kind: "observed", observed: r2 }), { kind: "observed", observed: r1 });
      expect(a.record).toEqual(b.record);
    });

    it("V01: warned at the warning even when the backoff reaches its ceiling sooner", () => {
      const quick: Timing = { ...T, firstBackoff: 60, ceiling: 60 };
      let p = send(ejected(pr({ trigger: true })), "written", quick);
      for (let i = 0; i < 3; i++) p = later(send(p, "refused", quick), 60);
      expect(p.said).toEqual(["refused"]);
    });

    it("V06: a read started exactly settle after the answer says the same before and after it is applied", () => {
      let p = written(ejected(pr({ trigger: true })));
      p = person(later(p, T.settle), { trigger: true });
      expect(queued(p)).toBe("main");
      expect(queued(tick(p))).toBe("main");
    });
  });
  describe("the mutants' missing rows", () => {
    const giveUp = (p0: Pr, t: Timing = T): Pr => {
      let p = p0;
      for (let i = 0; i < t.tries; i++) p = later(send(p, "refused", t), t.ceiling);
      return p;
    };

    it("N35: a second answer of a write refused counts once", () => {
      let p = dropped(pr({ trigger: true }));
      const w = due(p) as Write;
      p = send(p, "refused");
      const at = nextWriteAt(p.record, p.now);
      p = on(p, { kind: "refused", write: w });
      p = on(p, { kind: "lost", write: w });
      expect(nextWriteAt(p.record, p.now)).toBe(at);
    });

    it("X06: a read of the PR closed, started before a reopen and a decision, says nothing of it", () => {
      let p = pr({ trigger: true });
      const closed = read(p, { state: "closed" });
      p = ejected(later(p, 1));
      p = on(p, { kind: "observed", observed: closed });
      expect(due(p)).toMatchObject({ role: "failed", value: true });
      expect(awaits(settled(written(p)), "h1")).toBe(true);
    });

    it("X17: a re-queue whose failed write is given up ends the mark: out later, no re-queue", () => {
      let p = settled(send(passed(settledOut(), "h1")));
      p = giveUp(p);
      p = tick(person(later(p, 1), { trigger: false }));
      expect(awaits(p, "h2")).toBe(false);
    });

    it("X20: giving up warns, if the warning was not given before", () => {
      const t: Timing = { ...T, warnAfter: 5, tries: 5 };
      const p = giveUp(dropped(pr({ trigger: true })), t);
      expect(p.said).toEqual(["refused"]);
    });

    it("X25: a lost answer waits at least settle, longer than a refusal would", () => {
      const t: Timing = { ...T, settle: 100 };
      const p = send(dropped(pr({ trigger: true })), "lost", t);
      expect(nextWriteAt(p.record, p.now)).toBe(p.now + 100);
    });

    it("X36: a drop with failed taken off ends the mark, though its trigger is given up", () => {
      let p = settled(person(later(settledOut(), 1), { trigger: true, failed: false }));
      p = giveUp(dropped(p));
      p = tick(person(later(p, 1), { failed: true }));
      expect(awaits(p, "h1")).toBe(false);
    });

    it("X41: a verdict on a ref read from before a re-queue was taken back changes nothing", () => {
      let p = passed(settledOut(), "h1");
      const refAt = p.now + 1;
      p = on(later(p, 2), { kind: "headRead", head: "h2", readAt: p.now + 2 });
      p = passed(p, "h1", refAt);
      expect(due(p)).toMatchObject({ role: "failed", value: true });
    });

    it("X55: a record with a write in flight does not end, even past a close's hold", () => {
      let p = dropped(pr({ trigger: true }));
      const w = due(p) as Write;
      p = on(p, { kind: "sent", write: w });
      p = tick({ ...later(p, 1), state: "closed" });
      p = tick(later(p, T.settle));
      expect(prunable(p.record)).toBe(false);
      p = on(p, { kind: "lost", write: w });
      expect(prunable(p.record)).toBe(true);
    });
  });
});
