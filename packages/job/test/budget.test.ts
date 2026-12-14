// A step's budget: bytes, entries and time, checked before each read and each entry, spent by
// every one, and failing past any bound.
import { describe, expect, it } from "@effect/vitest";
import * as Budget from "../src/budget.ts";

const bounds = { bytes: 10, entries: 2, ms: 1_000 };
const spent = (f: () => void) => {
  try {
    f();
  } catch (e) {
    if (e instanceof Budget.Spent) return e;
    throw e;
  }
  throw new Error("not spent");
};

describe("a step's budget", () => {
  it("lets a step read up to its bytes, and fails it one past", () => {
    const b = Budget.of("a read", bounds, 0);
    Budget.read(b, 10);
    expect(b.bytes).toBe(10);
    const e = spent(() => Budget.read(b, 1));
    expect([e.bound, e.message]).toEqual(["bytes", "a read: past 10 bytes"]);
  });

  it("lets a step at its bound find the end, and fails it on one byte more", () => {
    const b = Budget.of("a read", bounds);
    Budget.read(b, 10);
    Budget.check(b);
    expect(Budget.readable(b, 64)).toBe(1);
    Budget.read(b, 0);
    expect(spent(() => Budget.read(b, 1)).bound).toBe("bytes");
    expect(spent(() => Budget.check(b)).bound).toBe("bytes");
  });

  it("never asks a read for more than is left, and one more", () => {
    const b = Budget.of("a read", bounds);
    expect(Budget.readable(b, 64)).toBe(11);
    expect(Budget.readable(b, 4)).toBe(4);
    Budget.read(b, 7);
    expect(Budget.readable(b, 64)).toBe(4);
    b.bytes = 12;
    expect(Budget.readable(b, 64)).toBe(0);
  });

  it("counts every entry, failing one past its bound", () => {
    const b = Budget.of("a listing", bounds);
    Budget.entry(b);
    Budget.entry(b);
    const e = spent(() => Budget.entry(b));
    expect([e.bound, e.message, b.entries]).toEqual(["entries", "a listing: past 2 entries", 3]);
  });

  it("fails a read or an entry once its time is up, whatever else is left", () => {
    const b = Budget.of("a scan", bounds, performance.now() - 1_001);
    expect(spent(() => Budget.check(b)).message).toBe("a scan: past 1s");
    expect(spent(() => Budget.entry(b)).bound).toBe("time");
    expect(spent(() => Budget.read(b, 0)).bound).toBe("time");
    expect(Budget.msLeft(b)).toBe(0);
  });

  it("says the time it has left", () => {
    const b = Budget.of("a scan", bounds, 100);
    expect(Budget.msLeft(b, 600)).toBe(500);
    expect(Budget.past(b, 1_100)).toBeUndefined();
    expect(Budget.past(b, 1_101)).toBe("time");
  });
});
