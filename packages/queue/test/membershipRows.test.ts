// The membership rows the model does not explore: a fork's pin, the layers of a stack, and reads
// from replicas on GitHub's clock of whole seconds. Each is a named sequence of events on the
// module, as the wiring would send them.
import { describe, expect, it } from "@effect/vitest";
import {
  inQueue,
  type MembershipEvent,
  type MembershipRecord,
  type Observed,
  prunable,
  step,
  type Timing,
  writes,
} from "../src/Membership.ts";

const T: Timing = { settle: 10, firstBackoff: 60, ceiling: 3600, warnAfter: 3, pinWait: 300 };

/** One PR as the wiring sees it: GitHub's side, and the record. */
interface Pr {
  readonly now: number;
  readonly trigger: boolean;
  readonly failed: boolean;
  readonly updatedAt: number;
  readonly fork: boolean;
  readonly base: string;
  readonly record: MembershipRecord | null;
}

const pr = (over: Partial<Pr> = {}): Pr => ({
  now: 1_000,
  trigger: false,
  failed: false,
  updatedAt: 1,
  fork: false,
  base: "main",
  record: null,
  ...over,
});

const read = (p: Pr): Observed => ({
  labels: { trigger: p.trigger, failed: p.failed },
  state: "open",
  base: p.base,
  fork: p.fork,
  readAt: p.now,
  updatedAt: p.updatedAt,
});

const on = (p: Pr, event: MembershipEvent): Pr => ({
  ...p,
  record: step(p.record, event, p.now, T).record,
});
const later = (p: Pr, by: number): Pr => ({ ...p, now: p.now + by });
const tick = (p: Pr): Pr => on(p, { kind: "observed", observed: read(p) });
const ref = (p: Pr, head: string): Pr => on(p, { kind: "headRead", head, readAt: p.now });
/** A person puts the trigger on, its webhook delivered with the head on its payload. */
const labeled = (p: Pr, head: string): Pr => {
  const q = { ...p, trigger: true, updatedAt: p.updatedAt + 1 };
  return on(q, { kind: "labeled", role: "trigger", open: true, updatedAt: q.updatedAt, head });
};
/** GitHub takes every write due. */
const written = (p: Pr): Pr => {
  let q = p;
  for (const w of writes(q.record, read(q), q.now, T)) {
    q = { ...q, [w.role]: w.value, updatedAt: q.updatedAt + 1 };
    q = on(q, { kind: "written", ...w });
  }
  return q;
};
const queued = (p: Pr) => inQueue(p.record, read(p), p.now, T);
/** A read from a replica: labels and `updatedAt` as GitHub had them then, started now. */
const replica = (p: Pr, was: Partial<Pr>): Pr =>
  on(p, { kind: "observed", observed: read({ ...p, ...was }) });

describe("membership rows", () => {
  describe("fork pin", () => {
    // Fields: `fork` (from the read), `pin` (the head the queue may take), `unpinnedSince` (how
    // long it has waited for one), and `head` from the pull ref.
    const forkPr = () => tick(pr({ fork: true }));

    it("fork: the labeled webhook pins its payload's head, and the pull ref showing it lets it in", () => {
      let p = labeled(later(forkPr(), 20), "h1");
      expect(p.record?.pin).toBe("h1");
      expect(queued(p)).toBeNull();
      p = ref(later(p, 1), "h1");
      expect(queued(p)).toBe("main");
    });

    it("fork: the pull ref lagging the label waits, and comes in when it catches up", () => {
      let p = ref(later(forkPr(), 1), "h0");
      p = labeled(later(p, 20), "h1");
      p = tick(later(p, 20));
      expect(queued(p)).toBeNull();
      expect(p.record?.unpinnedSince).not.toBeNull();
      p = ref(later(p, 100), "h1");
      expect(queued(p)).toBe("main");
      expect(p.record?.unpinnedSince).toBeNull();
    });

    it("fork: no pin past pinWait is let go, as the Rust's unpinned", () => {
      let p = tick(later(forkPr(), 20));
      p = { ...p, trigger: true, updatedAt: p.updatedAt + 1 };
      // Seen by a read only: no webhook, no pin.
      p = tick(later(p, 20));
      expect(p.record?.want.trigger).toBe(true);
      p = ref(p, "h1");
      expect(queued(p)).toBeNull();
      p = tick(later(p, T.pinWait - 1));
      expect(p.record?.why).toBe("person");
      p = tick(later(p, 2));
      expect(p.record?.why).toBe("dropped");
      expect(writes(p.record, read(p), p.now, T)).toEqual([{ role: "trigger", value: false }]);
    });

    it("fork: the queue's own push pins its head", () => {
      let p = ref(labeled(later(forkPr(), 20), "h1"), "h1");
      p = on(later(p, 1), { kind: "published", head: "h2" });
      p = ref(p, "h2");
      expect(queued(p)).toBe("main");
    });

    it("fork: a push by its author takes it out at once, and is let go", () => {
      let p = ref(labeled(later(forkPr(), 20), "h1"), "h1");
      expect(queued(p)).toBe("main");
      p = ref(later(p, 1), "h2");
      expect(queued(p)).toBeNull();
      expect(p.record?.why).toBe("dropped");
      p = written(p);
      expect(p.trigger).toBe(false);
    });
  });

  describe("stack of two layers", () => {
    // The lane entry owns the stack: which layers it has, which are labeled (`labeled`), and when
    // a layer joins or is dropped. Each layer's labels are its own membership record, and the lane
    // tells the record what it decided, on the read it decided on.
    const layer = () => tick(pr());

    it("stack: a join writes both labels, and a layer is in once GitHub shows them", () => {
      let p = on(later(layer(), 20), { kind: "joined", observed: read(later(layer(), 20)) });
      expect(queued(p)).toBeNull();
      expect(writes(p.record, read(p), p.now, T)).toEqual([
        { role: "trigger", value: true },
        { role: "failed", value: false },
      ]);
      p = written(p);
      expect(queued(p)).toBe("main");
    });

    it("stack: a drop after a join, before its writes landed, is out at once and writes the trigger off", () => {
      let p = later(layer(), 20);
      p = on(p, { kind: "joined", observed: read(p) });
      p = on(later(p, 1), { kind: "dropped", observed: read(later(p, 1)) });
      expect(queued(p)).toBeNull();
      expect(writes(p.record, read(p), p.now, T)).toContainEqual({ role: "trigger", value: false });
      p = written(p);
      expect(p.trigger).toBe(false);
      expect(queued(tick(later(p, 20)))).toBeNull();
    });

    it("stack: a drop after a join landed is out at once", () => {
      let p = later(layer(), 20);
      p = written(on(p, { kind: "joined", observed: read(p) }));
      expect(queued(p)).toBe("main");
      p = later(p, 20);
      p = on(p, { kind: "dropped", observed: read(p) });
      expect(queued(p)).toBeNull();
      p = written(p);
      expect([p.trigger, p.failed]).toEqual([false, false]);
    });

    it("stack: a layer's unwritten re-queue reverts under a push, to its failed head", () => {
      let p = ref(tick(pr({ trigger: true })), "h0");
      p = later(p, 20);
      p = written(on(p, { kind: "ejected", observed: read(p), checksFailedAt: "h0" }));
      p = ref(later(p, 20), "h1");
      p = on(p, { kind: "checksPassed", head: "h1" });
      expect(p.record?.why).toBe("requeued");
      // The trigger lands, failed is refused: GitHub does not show the re-queue.
      const [first] = writes(p.record, read(p), p.now, T);
      expect(first).toEqual({ role: "trigger", value: true });
      p = on(
        { ...p, trigger: true, updatedAt: p.updatedAt + 1 },
        { kind: "written", role: "trigger", value: true },
      );
      p = on(p, { kind: "refused" });
      expect(queued(p)).toBeNull();
      // Its layer below is rebased: the push moves this layer's head.
      p = ref(later(p, 1), "h2");
      expect(p.record?.why).toBe("ejected");
      expect(p.record?.failedAt).toBe("h1");
      expect(queued(p)).toBeNull();
      p = written(later(p, T.ceiling));
      expect([p.trigger, p.failed]).toEqual([false, true]);
    });
  });
  describe("reads from replicas", () => {
    // GitHub's `updatedAt` counts whole seconds: two states may share one, and a replica may
    // answer with a state the record already knows to be old. Fields: `changedAt`, `knownAt`,
    // `readUpdatedAt`, `asOf`, and the protection of a standing decision (`queued`).

    it("replica: a state of the same second, before a change the record saw, is old", () => {
      let p = tick(pr());
      p = tick({ ...later(p, 100), trigger: true, updatedAt: 2 });
      expect(queued(p)).toBe("main");
      // Same second, from before the label went on: within settle of the change, a replica's.
      p = replica(later(p, 1), { trigger: false });
      expect(p.record?.want.trigger).toBe(true);
      expect(queued(p)).toBe("main");
    });

    it("replica: a state between the decision's read and its writes is old, the decision stands", () => {
      let p = tick(pr({ trigger: true, updatedAt: 2 }));
      p = later(p, 20);
      p = on(p, { kind: "ejected", observed: read(p), checksFailedAt: null });
      // GitHub changes something else before the eject's writes land.
      p = written({ ...p, updatedAt: 3 });
      expect([p.trigger, p.failed]).toEqual([false, true]);
      // Past settle, a replica still answers with that state: newer than the decision's read,
      // older than its writes.
      p = replica(later(p, 15), { trigger: true, failed: false, updatedAt: 3 });
      expect(p.record?.why).toBe("ejected");
      expect(queued(p)).toBeNull();
    });

    it("replica: an older state read late does not make the record's clock settled", () => {
      let p = tick(pr({ trigger: true, updatedAt: 2 }));
      p = later(p, 20);
      p = on(p, { kind: "ejected", observed: read(p), checksFailedAt: null });
      p = written({ ...p, updatedAt: 3 });
      // A replica far behind, past settle: it says nothing of when the record knew GitHub.
      p = replica(later(p, 15), { trigger: true, failed: false, updatedAt: 1 });
      p = replica(later(p, 1), { trigger: true, failed: false, updatedAt: 3 });
      expect(p.record?.why).toBe("ejected");
      expect(queued(p)).toBeNull();
    });

    it("replica: an older state does not take the record's clock back", () => {
      let p = tick(pr({ trigger: true, updatedAt: 2 }));
      p = later(p, 20);
      p = on(p, { kind: "ejected", observed: read(p), checksFailedAt: null });
      p = written({ ...p, updatedAt: 3 });
      // A read of GitHub as it is, past settle: the eject stands, and is settled.
      p = tick(later(p, 15));
      p = replica(later(p, 1), { trigger: true, failed: false, updatedAt: 1 });
      p = replica(later(p, 1), { trigger: true, failed: false, updatedAt: 3 });
      expect(p.record?.why).toBe("ejected");
      expect(queued(p)).toBeNull();
    });

    it("replica: a state of the same second, before a change a webhook told, is old", () => {
      let p = tick(pr());
      p = labeled(later(p, 100), "h0");
      expect(queued(p)).toBe("main");
      p = replica(later(p, 1), { trigger: false });
      expect(queued(p)).toBe("main");
    });

    it("replica: a read started before the reopen, showing it closed, changes nothing", () => {
      let p = tick(pr({ trigger: true }));
      const closedRead: Observed = { ...read(later(p, 10)), state: "closed" };
      p = tick({ ...later(p, 20), updatedAt: 3 });
      p = later(p, 10);
      p = on(p, { kind: "ejected", observed: read(p), checksFailedAt: null });
      p = on(later(p, 1), { kind: "observed", observed: closedRead });
      expect(p.record?.why).toBe("ejected");
      expect(writes(p.record, read(p), p.now, T)).toContainEqual({ role: "trigger", value: false });
    });
  });

  describe("pruning", () => {
    it("prune: not before settle, when a replica could still bring the old labels back", () => {
      let p = tick(pr({ trigger: true }));
      p = tick({ ...later(p, 100), trigger: false, updatedAt: 2 });
      expect(queued(p)).toBeNull();
      const record = p.record;
      if (record === null) throw new Error("no record");
      expect(prunable(record, p.now + 1, T)).toBe(false);
      // Pruned now, a replica's old state would make a new record that wants it in.
      const pruned = replica({ ...later(p, 1), record: null }, { trigger: true, updatedAt: 1 });
      expect(pruned.record?.want.trigger).toBe(true);
      // Kept, the same read is old.
      const kept = replica(later(p, 1), { trigger: true, updatedAt: 1 });
      expect(kept.record?.want.trigger).toBe(false);
      expect(prunable(record, p.now + T.settle, T)).toBe(true);
    });
  });

  describe("revert", () => {
    it("revert: failed a person took off a re-queue GitHub does not show stays off", () => {
      let p = ref(tick(pr({ trigger: true })), "h0");
      p = later(p, 20);
      p = written(on(p, { kind: "ejected", observed: read(p), checksFailedAt: "h0" }));
      p = ref(later(p, 20), "h1");
      p = on(p, { kind: "checksPassed", head: "h1" });
      p = on(p, { kind: "refused" });
      // Settled, a person takes failed off by hand, read.
      p = tick(later(p, 20));
      p = tick({ ...later(p, 20), failed: false, updatedAt: p.updatedAt + 1 });
      p = ref(later(p, 1), "h2");
      expect(p.record?.why).toBe("ejected");
      expect(p.record?.want).toEqual({ trigger: false, failed: false });
    });
  });

  describe("writes in flight", () => {
    it("write: an answer for a value a newer decision no longer wants leaves it to write", () => {
      let p = later(tick(pr()), 20);
      p = on(p, { kind: "joined", observed: read(p) });
      // Dropped while the join's trigger write is out; then its answer comes.
      p = on(later(p, 1), { kind: "dropped", observed: read(later(p, 1)) });
      p = on(
        { ...p, trigger: true, updatedAt: p.updatedAt + 1 },
        { kind: "written", role: "trigger", value: true },
      );
      expect(writes(p.record, read(p), p.now, T)).toContainEqual({ role: "trigger", value: false });
    });
  });

  describe("admission", () => {
    // `seen` and `shown`: the queue's own admission counts once GitHub shows it.

    it("admission: a join whose failed write is refused is not in, its trigger shown", () => {
      let p = later(tick(pr({ failed: true })), 20);
      p = on(p, { kind: "joined", observed: read(p) });
      p = on(
        { ...p, trigger: true, updatedAt: p.updatedAt + 1 },
        { kind: "written", role: "trigger", value: true },
      );
      p = on(p, { kind: "refused" });
      expect(queued(p)).toBeNull();
    });

    it("admission: a person's failed on a join GitHub does not show keeps it out", () => {
      let p = later(tick(pr()), 20);
      p = on(p, { kind: "joined", observed: read(p) });
      p = on(p, { kind: "refused" });
      // Settled: a person's change against the join counts.
      p = tick(later(p, 20));
      p = tick({ ...later(p, 20), failed: true, updatedAt: p.updatedAt + 1 });
      expect(p.record?.why).toBe("person");
      expect(p.trigger).toBe(false);
      expect(queued(p)).toBeNull();
    });
  });
});
