// The rules of job slots, as pure functions: who may take a slot, which leases reconcile asks
// about, and what an answer does to a lease.
import { describe, expect, it } from "@effect/vitest";
import * as Slots from "../src/slots.ts";

const MIN = 60_000;
const request = (
  key: string,
  installationId = 1,
  acceptedAt = 0,
  attempt = 1,
): Slots.AcquireRequest => ({ key, installationId, attempt, acceptedAt });

const holding = (requests: ReadonlyArray<Slots.AcquireRequest>): Slots.Leases =>
  new Map(requests.map((r) => [r.key, Slots.leaseOf(r)]));

const none: Slots.Seens = new Map();
/** `acquire` at the time of acceptance, with nothing seen but what is held. */
const take = (leases: Slots.Leases, req: Slots.AcquireRequest, seen = none, now = req.acceptedAt) =>
  Slots.acquire(leases, seen, req, now);

describe("acquire", () => {
  it("a lease covers the whole job: its ceiling is JOB_CEILING after acceptance, plus grace", () => {
    expect(take(new Map(), request("k", 1, 5 * MIN, 3))).toEqual({
      _tag: "Acquired",
      lease: {
        key: "k",
        installationId: 1,
        attempt: 3,
        ceiling: 95 * MIN,
        expiresAt: 105 * MIN,
        failures: 0,
      },
    });
    expect(Slots.JOB_CEILING_MS).toBe(90 * MIN);
  });

  it("a replayed acquire returns the lease it holds, with its first ceiling", () => {
    const leases = holding([request("k", 1, 0, 1)]);
    expect(take(leases, request("k", 1, 30_000, 1))).toEqual({
      _tag: "Held",
      lease: Slots.leaseOf(request("k", 1, 0, 1)),
    });
  });

  it("attempts are ordered by their number, not by a time: a retry in the same millisecond is later", () => {
    const leases = holding([request("k", 1, 1_000, 1)]);
    const held = leases.get("k") as Slots.Lease;
    // A later attempt never replaces a lease by itself: its runner must confirm the old one stopped.
    expect(take(leases, request("k", 1, 1_000, 2))).toEqual({ _tag: "Confirm", held });
    // A later time is no later attempt.
    expect(take(leases, request("k", 1, 1_001, 1))).toEqual({ _tag: "Held", lease: held });
  });

  it("an earlier attempt is refused whenever it arrives: while a later one holds, or after it is gone", () => {
    const seen: Slots.Seens = new Map([["k", { attempt: 2, released: true, at: 2_000 }]]);
    expect(take(new Map(), request("k", 1, 1_500, 1), seen, 2_100)).toEqual({ _tag: "Superseded" });
    expect(take(holding([request("k", 1, 2_000, 2)]), request("k", 1, 1_500, 1))).toEqual({
      _tag: "Superseded",
    });
    // Nor does a released attempt come back.
    expect(take(new Map(), request("k", 1, 2_000, 2), seen, 2_100)).toEqual({ _tag: "Superseded" });
    // A later one may: nothing holds the key.
    expect(take(new Map(), request("k", 1, 2_200, 3), seen, 2_200)._tag).toBe("Acquired");
  });

  it("an acquire accepted further ahead than ACQUIRE_WITHIN, by a clock ahead of this one, is stale", () => {
    const now = 10 * Slots.ACQUIRE_WITHIN_MS;
    const ahead = (by: number) => request("k", 1, now + by, 1);
    expect(take(new Map(), ahead(Slots.ACQUIRE_WITHIN_MS + 1), none, now)._tag).toBe("Stale");
    expect(take(new Map(), ahead(Slots.ACQUIRE_WITHIN_MS), none, now)._tag).toBe("Acquired");
  });

  it("an acquire accepted longer ago than ACQUIRE_WITHIN is refused as stale", () => {
    expect(take(new Map(), request("k", 1, 0, 1), none, Slots.ACQUIRE_WITHIN_MS + 1)).toEqual({
      _tag: "Stale",
    });
    expect(take(new Map(), request("k", 1, 0, 1), none, Slots.ACQUIRE_WITHIN_MS)._tag).toBe(
      "Acquired",
    );
  });

  it("a confirmed replacement takes no second slot, however full the installation is", () => {
    const full = holding(
      Array.from({ length: Slots.PER_INSTALLATION }, (_, i) => request(`k${i}`)),
    );
    expect(take(full, request("k0", 1, 0, 2))._tag).toBe("Confirm");
  });

  it("both bounds full: the installation's is the one named", () => {
    const full = holding(
      Array.from({ length: Slots.TOTAL }, (_, i) =>
        request(`k${i}`, i < Slots.PER_INSTALLATION ? 0 : i),
      ),
    );
    expect(take(full, request("more", 0))).toEqual({ _tag: "AtCapacity", scope: "installation" });
  });

  it("a key held for one installation is refused to another", () => {
    expect(take(holding([request("k", 1)]), request("k", 2, 0, 2))).toEqual({ _tag: "KeyReused" });
  });

  it("an installation holds at most PER_INSTALLATION", () => {
    const full = holding(
      Array.from({ length: Slots.PER_INSTALLATION }, (_, i) => request(`k${i}`, 1)),
    );
    expect(take(full, request("more", 1))).toEqual({ _tag: "AtCapacity", scope: "installation" });
    expect(take(full, request("other", 2))._tag).toBe("Acquired");
  });

  it("all installations together hold at most TOTAL", () => {
    const full = holding(Array.from({ length: Slots.TOTAL }, (_, i) => request(`k${i}`, i)));
    expect(take(full, request("more", 999))).toEqual({ _tag: "AtCapacity", scope: "total" });
    expect(take(full, request("k3", 3))._tag).toBe("Held");
  });
});

describe("seen", () => {
  it("a key's highest attempt is kept for SEEN_FOR after it last changed, and only while no lease holds it", () => {
    const seen: Slots.Seens = new Map([
      ["gone", { attempt: 1, released: true, at: 0 }],
      ["recent", { attempt: 1, released: true, at: Slots.SEEN_FOR_MS }],
      ["held", { attempt: 1, released: false, at: 0 }],
    ]);
    expect(Slots.forgotten(seen, holding([request("held")]), Slots.SEEN_FOR_MS)).toEqual(["gone"]);
    expect(Slots.SEEN_FOR_MS).toBeGreaterThan(Slots.ACQUIRE_WITHIN_MS);
  });
});

describe("due", () => {
  it("is the leases past their expiry, the oldest first", () => {
    const leases = holding([
      request("b", 1, 2 * MIN),
      request("a", 1, 0),
      request("c", 1, 9 * MIN),
    ]);
    const at = Slots.JOB_CEILING_MS + Slots.GRACE_MS;
    expect(Slots.due(leases, at - 1).map((l) => l.key)).toEqual([]);
    expect(Slots.due(leases, at).map((l) => l.key)).toEqual(["a"]);
    expect(Slots.due(leases, at + 2 * MIN).map((l) => l.key)).toEqual(["a", "b"]);
    const tied = holding([request("y"), request("x"), request("z")]);
    expect(Slots.due(tied, at).map((l) => l.key)).toEqual(["x", "y", "z"]);
  });
});

describe("judge", () => {
  const lease = Slots.leaseOf(request("k"));

  it("a runner that confirms its container stopped frees the lease", () => {
    expect(Slots.judge(lease, { _tag: "Stopped" })).toEqual({ _tag: "Release" });
  });

  it("anything else counts a failure, and the FAILURES_MAX-th abandons the lease", () => {
    const answers: ReadonlyArray<Slots.Answer> = [
      { _tag: "Running" },
      { _tag: "Failed", reason: "threw" },
      { _tag: "Failed", reason: "no answer" },
    ];
    let current = lease;
    for (const [i, answer] of answers.entries()) {
      const verdict = Slots.judge(current, answer);
      if (i < Slots.FAILURES_MAX - 1) {
        expect(verdict).toEqual({ _tag: "Keep", lease: { ...current, failures: i + 1 } });
        if (verdict._tag === "Keep") current = verdict.lease;
      } else expect(verdict).toEqual({ _tag: "Abandon" });
    }
  });
});
