// Membership rows: each a named sequence of events on the module, as the wiring would send them.
// The holes the review of 68a4bd30 found are named after it (H.., NEW-.., Addition ..); what
// 68a4bd30 did on each is in test/fixtures/membership-holes.md.
import { describe, expect, it } from "@effect/vitest";
import { judgePin, NO_PIN, pinLabeled, pinPublished } from "../src/ForkPin.ts";
import {
  awaitsChecks,
  inQueue,
  type Labels,
  type MembershipEvent,
  type MembershipRecord,
  nextWriteAt,
  type Observed,
  prunable,
  type Say,
  settlesAt,
  step,
  type Timing,
  writes,
} from "../src/Membership.ts";

const T: Timing = { settle: 10, firstBackoff: 60, ceiling: 3600, warnAfter: 3, pinWait: 300 };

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
const on = (p: Pr, event: MembershipEvent): Pr => {
  const next = step(p.record, event, p.now, T);
  return { ...p, record: next.record, said: [...p.said, ...next.say] };
};
const later = (p: Pr, by: number): Pr => ({ ...p, now: p.now + by });
const tick = (p: Pr, was: Was = {}): Pr => on(p, { kind: "observed", observed: read(p, was) });
/** A person changes a label on GitHub. */
const person = (p: Pr, labels: Partial<Labels>): Pr => ({
  ...p,
  labels: { ...p.labels, ...labels },
});
/** GitHub takes every write due, in the order given, each answered. */
const written = (p: Pr): Pr => {
  let q = p;
  for (const w of writes(q.record, read(q), q.now)) {
    q = person(q, { [w.role]: w.value });
    q = on(q, { kind: "written", ...w });
  }
  return q;
};
const queued = (p: Pr, was: Was = {}) => inQueue(p.record, read(p, was), T);
const ejected = (p: Pr, checksFailedAt: string | null = "h0") =>
  on(p, { kind: "ejected", checksFailedAt });
/** An ejection for checks at h0, written and settled. */
const settledOut = (): Pr => tick(later(written(ejected(pr({ trigger: true }))), T.settle));
const passed = (p: Pr, head: string, readAt = p.now) =>
  on(p, { kind: "checksPassed", head, readAt, observed: read(p) });

describe("membership rows", () => {
  describe("no standing disagreement", () => {
    it("NEW-1: a person putting the trigger back after an ejection is in after settle and one read", () => {
      let p = written(ejected(pr({ trigger: true })));
      p = person(later(p, 3), { trigger: true });
      // Within settle of the eject's writes: the eject holds.
      expect(queued(tick(p))).toBeNull();
      p = tick(later(p, T.settle));
      expect(queued(p)).toBe("main");
      expect(writes(p.record, read(p), p.now)).toEqual([]);
    });

    it("NEW-1: a person taking failed off after an ejection opts out after settle and one read", () => {
      let p = written(ejected(pr({ trigger: true })));
      p = person(later(p, 3), { failed: false });
      p = tick(later(p, T.settle));
      expect(awaitsChecks(p.record, read(p), "h1", T)).toBe(false);
      expect(prunable(p.record)).toBe(true);
    });

    it("NEW-2, Addition 3: a person's change in the same GitHub second as another counts the same", () => {
      // Reads carry no updatedAt: a second shared with a comment changes nothing.
      let p = settledOut();
      p = person(p, { trigger: true });
      p = tick(later(p, 1));
      expect(queued(p)).toBe("main");
    });

    it("NEW-8: a person's failed on a dropped PR the drop did not write counts at once", () => {
      let p = written(on(pr({ trigger: true }), { kind: "dropped" }));
      p = person(later(p, 1), { failed: true });
      p = tick(p);
      expect(queued(p)).toBeNull();
      expect(writes(p.record, read(p), p.now)).toEqual([]);
      p = tick(later(p, T.settle));
      expect(prunable(p.record)).toBe(true);
    });

    it("Addition 5B: a layer dropped for its sibling and labeled again by a person is in after settle", () => {
      let p = written(on(pr({ trigger: true }), { kind: "dropped" }));
      p = person(later(p, 2), { trigger: true });
      expect(queued(tick(p))).toBeNull();
      p = tick(later(p, T.settle));
      expect(queued(p)).toBe("main");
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
      expect(awaitsChecks(p.record, read(p), "h1", T)).toBe(true);
    });

    it("NEW-3: a replica lagging past settle lets it in for that read, and the next read heals it", () => {
      let p = written(ejected(pr({ trigger: true })));
      // Past settle, a replica still shows the state before the eject.
      p = tick(later(p, T.settle + 1), { trigger: true, failed: false });
      expect(queued(p, { trigger: true, failed: false })).toBe("main");
      // The mark survives: a read showing the trigger on is no opt-out.
      p = tick(later(p, 1));
      expect(queued(p)).toBeNull();
      expect(awaitsChecks(p.record, read(p), "h1", T)).toBe(true);
    });

    it("NEW-3: a replica lagging past settle with the state between the eject's writes keeps the mark", () => {
      // Writes go failed first for an ejection, so no state between them shows both labels off.
      let p = ejected(pr({ trigger: true }));
      expect(writes(p.record, read(p), p.now)).toEqual([
        { role: "failed", value: true },
        { role: "trigger", value: false },
      ]);
      p = written(p);
      p = tick(later(p, T.settle + 1), { trigger: true, failed: true });
      p = tick(later(p, 1));
      expect(awaitsChecks(p.record, read(p), "h1", T)).toBe(true);
    });
  });

  describe("writes", () => {
    it("a refused write is retried at its backoff, warned once, and nextWriteAt arms it", () => {
      let p = ejected(pr({ trigger: true }));
      for (let i = 1; i <= 4; i++) {
        const [first] = writes(p.record, read(p), p.now);
        expect(first).toBeDefined();
        if (first === undefined) return;
        p = on(p, { kind: "refused", ...first });
        expect(writes(p.record, read(p), p.now)).toEqual([]);
        const at = nextWriteAt(p.record, read(p), p.now);
        expect(at).toBe(p.now + Math.min(T.firstBackoff * 2 ** (i - 1), T.ceiling));
        p = later(p, (at ?? p.now) - p.now);
      }
      expect(p.said).toEqual(["refused"]);
      expect(writes(p.record, read(p), p.now).length).toBe(2);
    });

    it("a rate limit waits until it lifts, and never shortens a backoff", () => {
      let p = ejected(pr({ trigger: true }));
      p = on(p, { kind: "refused", role: "failed", value: true });
      p = on(p, { kind: "limited", until: p.now + 1 });
      expect(nextWriteAt(p.record, read(p), p.now)).toBe(p.now + T.firstBackoff);
      p = on(p, { kind: "limited", until: p.now + 500 });
      expect(nextWriteAt(p.record, read(p), p.now)).toBe(p.now + 500);
    });

    it("a write whose answer is lost is sent again only after settle", () => {
      let p = ejected(pr({ trigger: true }));
      p = on(p, { kind: "lost", role: "failed", value: true });
      expect(nextWriteAt(p.record, read(p), p.now)).toBe(p.now + T.settle);
    });

    it("Addition 2C: an older write's answer after a newer decision leaves the newer one pending", () => {
      let p = on(pr(), { kind: "joined" });
      p = on(later(p, 1), { kind: "dropped" });
      p = written(p);
      // The join's trigger write lands after the drop's, and is answered.
      p = person(p, { trigger: true });
      p = on(p, { kind: "written", role: "trigger", value: true });
      expect(writes(p.record, read(p), p.now)).toEqual([{ role: "trigger", value: false }]);
      p = tick(later(written(p), T.settle));
      expect(queued(p)).toBeNull();
      expect(p.labels.trigger).toBe(false);
    });

    it("writes go to an open PR only", () => {
      const p = ejected(pr({ trigger: true }));
      expect(writes(p.record, read(p, { state: "closed" }), p.now)).toEqual([]);
      expect(nextWriteAt(p.record, read(p, { state: "merged" }), p.now)).toBeNull();
    });
  });

  describe("merged and closed", () => {
    it("H1c/H6: a stale open read after the merged read makes no record", () => {
      let p = written(ejected(pr({ trigger: true })));
      const stale = read(p, { trigger: true, failed: false });
      p = tick(later(p, 1), { state: "merged" });
      expect(p.record).toBeNull();
      p = on(later(p, 1), { kind: "observed", observed: stale });
      expect(p.record).toBeNull();
      // Applied out of the order reads started, the stale read alone says "in": W1 forbids it.
      expect(inQueue(p.record, stale, T)).toBe("main");
    });

    it("NEW-9: a late ejection on a merged PR writes nothing, and the next read ends it", () => {
      let p = pr({ trigger: true }, { state: "merged" });
      p = ejected(p);
      expect(writes(p.record, read(p), p.now)).toEqual([]);
      expect(queued(p)).toBeNull();
      p = tick(p);
      expect(p.record).toBeNull();
    });

    it("a retry mark outlives a close, and failed taken off while closed ends it", () => {
      let p = settledOut();
      p = tick(later(p, 1), { state: "closed" });
      expect(prunable(p.record)).toBe(false);
      p = person({ ...p, state: "closed" }, { failed: false });
      p = tick(later(p, 1));
      expect(prunable(p.record)).toBe(true);
    });
  });

  describe("the retry mark", () => {
    it("re-queued when checks pass on another head, said once GitHub shows it", () => {
      let p = passed(settledOut(), "h1");
      expect(queued(p)).toBeNull();
      p = written(p);
      expect(p.said).toEqual(["requeued"]);
      expect(queued(p)).toBe("main");
      expect(awaitsChecks(p.record, read(p, { trigger: false, failed: true }), "h2", T)).toBe(
        false,
      );
    });

    it("not re-queued on the head that failed", () => {
      const p = settledOut();
      expect(awaitsChecks(p.record, read(p), "h0", T)).toBe(false);
      expect(passed(p, "h0").record).toEqual(p.record);
    });

    it("H2b: a verdict on a ref read started before the eject changes nothing", () => {
      let p = pr({ trigger: true });
      const refReadAt = p.now;
      p = written(ejected(later(p, 1), "h1"));
      const q = passed(p, "h0", refReadAt);
      expect(writes(q.record, read(q), q.now)).toEqual([]);
    });

    it("a person taking failed off opts out, and putting it back does not opt in", () => {
      let p = settledOut();
      p = tick(later(person(p, { failed: false }), 1));
      p = tick(later(person(p, { failed: true }), 1));
      expect(awaitsChecks(p.record, read(p), "h1", T)).toBe(false);
    });

    it("NEW-7: the re-queue's failed write landed, its trigger refused, then a push: failed back on", () => {
      let p = passed(settledOut(), "h1");
      // Failed first, then the trigger, the order the wiring may also take.
      p = on(person(p, { failed: false }), { kind: "written", role: "failed", value: false });
      p = on(p, { kind: "refused", role: "trigger", value: true });
      expect(awaitsChecks(p.record, read(p), "h1", T)).toBe(false);
      p = on(later(p, 1), { kind: "headRead", head: "h2", readAt: p.now + 1 });
      p = tick(later(written(later(p, T.ceiling)), T.settle));
      expect(p.labels).toEqual({ trigger: false, failed: true });
      expect(awaitsChecks(p.record, read(p), "h2", T)).toBe(true);
    });

    it("a re-queue fully written is not taken back by a push", () => {
      let p = written(passed(settledOut(), "h1"));
      p = on(later(p, 1), { kind: "headRead", head: "h2", readAt: p.now + 1 });
      expect(writes(p.record, read(p), p.now)).toEqual([]);
      expect(queued(p)).toBe("main");
    });

    it("Addition 5A: a failed layer joined then dropped before its writes keeps failed and its mark", () => {
      let p = on(settledOut(), { kind: "joined" });
      p = on(person(p, { failed: false }), { kind: "written", role: "failed", value: false });
      p = on(later(p, 1), { kind: "dropped" });
      p = tick(later(written(p), T.settle));
      expect(p.labels).toEqual({ trigger: false, failed: true });
      expect(awaitsChecks(p.record, read(p), "h1", T)).toBe(true);
    });

    it("a join that lands ends the mark, and is not said as a re-queue (V46)", () => {
      let p = written(on(settledOut(), { kind: "joined" }));
      expect(queued(p)).toBe("main");
      expect(p.said).toEqual([]);
      p = tick(later(p, T.settle));
      expect(prunable(p.record)).toBe(true);
    });
  });

  describe("forks", () => {
    const fork = (labels: Partial<Labels> = {}) => pr(labels, { fork: true });
    const judge = (
      pin: Parameters<typeof judgePin>[0],
      head: string,
      inLane: boolean,
      webhooks: boolean,
      now: number,
    ) => judgePin(pin, { head, inLane, webhooks, now }, T);

    it("NEW-5: a fork is never re-queued by a push", () => {
      let p = written(ejected(fork({ trigger: true })));
      p = tick(later(p, T.settle));
      expect(awaitsChecks(p.record, read(p), "h1", T)).toBe(false);
      expect(passed(p, "h1").record).toEqual(p.record);
    });

    it("NEW-4: the labeled webhook pins its head with no record, before or after the poll", () => {
      expect(judge(pinLabeled(NO_PIN, "h1"), "h1", false, true, 0).verdict).toBe("join");
      // The poll first: it waits for the webhook.
      const waiting = judge(NO_PIN, "h1", false, true, 0);
      expect(waiting.verdict).toBe("wait");
      expect(judge(pinLabeled(waiting.pin, "h1"), "h1", false, true, 5).verdict).toBe("join");
    });

    it("Addition 4: webhooks off, a fork is pinned at the head it is first judged at", () => {
      const first = judge(NO_PIN, "h1", false, false, 0);
      expect(first.verdict).toBe("join");
      expect(judge(first.pin, "h1", true, false, 1).verdict).toBe("keep");
    });

    it("a fork's author pushing off its pin is dropped at once; the queue's own push is kept", () => {
      const pin = judge(pinLabeled(NO_PIN, "h1"), "h1", false, true, 0).pin;
      expect(judge(pin, "h2", true, true, 1).verdict).toBe("drop");
      expect(judge(pinPublished(pin, "h3"), "h3", true, true, 1).verdict).toBe("keep");
    });

    it("no pin past pinWait is dropped", () => {
      const waiting = judge(NO_PIN, "h1", false, true, 0).pin;
      expect(judge(waiting, "h1", false, true, T.pinWait - 1).verdict).toBe("wait");
      expect(judge(waiting, "h1", false, true, T.pinWait).verdict).toBe("drop");
    });

    it("NEW-6: a fork's record ends like any other", () => {
      let p = written(on(fork({ trigger: true }), { kind: "dropped" }));
      p = tick(later(p, T.settle));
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

    it("Addition 1C: two reads applied in either order leave the same record", () => {
      const p = written(ejected(pr({ trigger: true }), null));
      const r1 = read(later(p, T.settle), { trigger: true });
      const r2 = read(later(p, T.settle + 1));
      const a = on(on(p, { kind: "observed", observed: r1 }), { kind: "observed", observed: r2 });
      const b = on(on(p, { kind: "observed", observed: r2 }), { kind: "observed", observed: r1 });
      expect(a.record).toEqual(b.record);
    });
  });
  describe("the mutants' missing rows", () => {
    it("V01: warned at the warning even when the backoff reaches its ceiling sooner", () => {
      const quick: Timing = { ...T, firstBackoff: 60, ceiling: 60 };
      let p = ejected(pr({ trigger: true }));
      for (let i = 0; i < 3; i++) {
        const next = step(p.record, { kind: "refused", role: "failed", value: true }, p.now, quick);
        p = later({ ...p, record: next.record, said: [...p.said, ...next.say] }, 60);
      }
      expect(p.said).toEqual(["refused"]);
    });

    it("V06: a read started exactly settle after the answer says the same before and after it is applied", () => {
      let p = written(ejected(pr({ trigger: true })));
      p = person(later(p, T.settle), { trigger: true });
      expect(queued(p)).toBe("main");
      expect(queued(tick(p))).toBe("main");
    });

    it("V09, V29: an ejection whose failed write is refused still awaits checks on a new head", () => {
      let p = ejected(pr({ trigger: true }));
      p = on(p, { kind: "refused", role: "failed", value: true });
      p = on(person(p, { trigger: false }), { kind: "written", role: "trigger", value: false });
      // GitHub shows neither label: failed is still the queue's, and the trigger off is its own.
      expect(awaitsChecks(p.record, read(p), "h1", T)).toBe(true);
      p = passed(later(p, 1), "h1");
      expect(writes(p.record, read(p), p.now)).toContainEqual({ role: "trigger", value: true });
    });

    it("V36: a ref read started before the re-queue, showing the old head, does not take it back", () => {
      let p = passed(settledOut(), "h1");
      p = on(p, { kind: "refused", role: "trigger", value: true });
      p = on(later(p, 1), { kind: "headRead", head: "h0", readAt: p.now - 1 });
      p = later(p, T.ceiling);
      expect(writes(p.record, read(p), p.now)).toContainEqual({ role: "trigger", value: true });
    });

    it("V38: an ejection not for checks ends an earlier retry mark", () => {
      let p = written(ejected(settledOut(), null));
      p = tick(later(p, T.settle));
      expect(awaitsChecks(p.record, read(p), "h1", T)).toBe(false);
      expect(prunable(p.record)).toBe(true);
    });

    it("V53: never in on a read of a PR not open", () => {
      const p = pr({ trigger: true });
      expect(queued(p, { state: "closed" })).toBeNull();
      expect(queued(p, { state: "merged" })).toBeNull();
    });

    it("V61: settlesAt is when the first label answered can be read", () => {
      let p = ejected(pr({ trigger: true }), null);
      p = on(person(p, { failed: true }), { kind: "written", role: "failed", value: true });
      const first = p.now;
      p = later(p, 5);
      p = on(person(p, { trigger: false }), { kind: "written", role: "trigger", value: false });
      expect(settlesAt(p.record, T)).toBe(first + T.settle);
    });

    it("V31: a second answer for a label already answered does not move when it settles", () => {
      let p = written(on(pr({ trigger: true }), { kind: "dropped" }));
      const at = settlesAt(p.record, T);
      p = on(later(p, 3), { kind: "written", role: "trigger", value: false });
      expect(settlesAt(p.record, T)).toBe(at);
    });

    it("V33: a write GitHub took ends the wait, so the other is due at once", () => {
      let p = ejected(pr({ trigger: true }));
      p = on(p, { kind: "refused", role: "failed", value: true });
      p = on(person(p, { trigger: false }), { kind: "written", role: "trigger", value: false });
      expect(writes(p.record, read(p), p.now)).toEqual([{ role: "failed", value: true }]);
    });

    it("V45: a re-queue answered again after an older answer undid it is said once", () => {
      let p = written(passed(settledOut(), "h1"));
      expect(p.said).toEqual(["requeued"]);
      // The ejection's trigger write, answered late: GitHub may show it off again.
      p = on(person(p, { trigger: false }), { kind: "written", role: "trigger", value: false });
      p = written(p);
      expect(p.said).toEqual(["requeued"]);
      expect(queued(p)).toBe("main");
    });
  });
});
