// The rules of job slots, as pure functions: who may take a slot, which leases reconcile asks
// about, and what an answer does to a lease.
import { describe, expect, it } from "@effect/vitest";
import * as Slots from "../src/slots.ts";

const MIN = 60_000;
const request = (
  key: string,
  installationId = 1,
  acceptedAt = 0,
  attempt = `a${acceptedAt}`,
): Slots.AcquireRequest => ({ key, installationId, attempt, acceptedAt });

const holding = (requests: ReadonlyArray<Slots.AcquireRequest>): Slots.Leases =>
  new Map(requests.map((r) => [r.key, Slots.leaseOf(r)]));

describe("acquire", () => {
  it("a lease covers the whole job: its ceiling is JOB_CEILING after acceptance, plus grace", () => {
    const got = Slots.acquire(new Map(), request("k", 1, 5 * MIN));
    expect(got).toEqual({
      _tag: "Acquired",
      lease: {
        key: "k",
        installationId: 1,
        attempt: `a${5 * MIN}`,
        ceiling: 95 * MIN,
        expiresAt: 105 * MIN,
        failures: 0,
      },
    });
    expect(Slots.JOB_CEILING_MS).toBe(90 * MIN);
  });

  it("a replayed acquire returns the lease it holds, with its first ceiling", () => {
    const leases = holding([request("k", 1, 0)]);
    expect(Slots.acquire(leases, request("k", 1, 7 * MIN, "a0"))).toEqual({
      _tag: "Held",
      lease: Slots.leaseOf(request("k", 1, 0)),
    });
  });

  it("a later attempt of the same job replaces its lease; an earlier one is refused", () => {
    const leases = holding([request("k", 1, 5 * MIN)]);
    expect(Slots.acquire(leases, request("k", 1, 9 * MIN))).toEqual({
      _tag: "Acquired",
      lease: Slots.leaseOf(request("k", 1, 9 * MIN)),
    });
    expect(Slots.acquire(leases, request("k", 1, 2 * MIN))).toEqual({ _tag: "Superseded" });
    expect(Slots.acquire(leases, request("k", 1, 5 * MIN, "other"))).toEqual({
      _tag: "Superseded",
    });
    // A replacement takes no second slot, however full the installation is.
    const full = holding(
      Array.from({ length: Slots.PER_INSTALLATION }, (_, i) => request(`k${i}`)),
    );
    expect(Slots.acquire(full, request("k0", 1, MIN))._tag).toBe("Acquired");
  });

  it("both bounds full: the installation's is the one named", () => {
    const full = holding(
      Array.from({ length: Slots.TOTAL }, (_, i) =>
        request(`k${i}`, i < Slots.PER_INSTALLATION ? 0 : i),
      ),
    );
    expect(Slots.acquire(full, request("more", 0))).toEqual({
      _tag: "AtCapacity",
      scope: "installation",
    });
  });

  it("a key held for one installation is refused to another", () => {
    expect(Slots.acquire(holding([request("k", 1)]), request("k", 2))).toEqual({
      _tag: "KeyReused",
    });
  });

  it("an installation holds at most PER_INSTALLATION", () => {
    const full = holding(
      Array.from({ length: Slots.PER_INSTALLATION }, (_, i) => request(`k${i}`, 1)),
    );
    expect(Slots.acquire(full, request("more", 1))).toEqual({
      _tag: "AtCapacity",
      scope: "installation",
    });
    expect(Slots.acquire(full, request("other", 2))._tag).toBe("Acquired");
  });

  it("all installations together hold at most TOTAL", () => {
    const full = holding(Array.from({ length: Slots.TOTAL }, (_, i) => request(`k${i}`, i)));
    expect(Slots.acquire(full, request("more", 999))).toEqual({
      _tag: "AtCapacity",
      scope: "total",
    });
    expect(Slots.acquire(full, request("k3", 3))._tag).toBe("Held");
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
