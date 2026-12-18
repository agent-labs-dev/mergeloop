// What the runner's machine relies on of the job slots when its object sends an acquire again
// after an eviction: the same attempt is told the lease it holds, never "at capacity", whatever
// else holds the slots, and however late it comes. A key another installation holds is told so
// before the request's age is judged. So `Stale` says no lease of the attempt is written.
import { describe, expect, it } from "@effect/vitest";
import * as Slots from "../src/slots.ts";

const request = (attempt: number, key = "k", installationId = 7): Slots.AcquireRequest => ({
  key,
  installationId,
  attempt,
  acceptedAt: 0,
});

describe("an acquire sent again for the same attempt", () => {
  it("is told the lease it holds, though every slot is taken", () => {
    const mine = Slots.leaseOf(request(3));
    const leases = new Map([
      ["k", mine],
      ["other", Slots.leaseOf(request(1, "other"))],
    ]);
    const full = { perInstallation: 2, total: 2 };
    // Another attempt or job would be refused: the slots are full.
    expect(Slots.acquire(leases, new Map(), request(1, "new"), 1, full)).toMatchObject({
      _tag: "AtCapacity",
    });
    // The same attempt, sent again, holds what it held.
    expect(Slots.acquire(leases, new Map(), request(3), 1, full)).toEqual({
      _tag: "Held",
      lease: mine,
    });
  });

  it("is held past ACQUIRE_WITHIN_MS: stale says no lease of the attempt is written", () => {
    const mine = Slots.leaseOf(request(3));
    const leases = new Map([["k", mine]]);
    expect(Slots.acquire(leases, new Map(), request(3), Slots.ACQUIRE_WITHIN_MS + 1)).toEqual({
      _tag: "Held",
      lease: mine,
    });
    expect(Slots.acquire(new Map(), new Map(), request(3), Slots.ACQUIRE_WITHIN_MS + 1)).toEqual({
      _tag: "Stale",
    });
  });

  it("is told the key is another installation's before its age is judged", () => {
    const theirs = Slots.leaseOf(request(3, "k", 8));
    const leases = new Map([["k", theirs]]);
    for (const now of [1, Slots.ACQUIRE_WITHIN_MS + 1]) {
      expect(Slots.acquire(leases, new Map(), request(3), now), `${now}`).toEqual({
        _tag: "KeyReused",
      });
    }
  });
});
