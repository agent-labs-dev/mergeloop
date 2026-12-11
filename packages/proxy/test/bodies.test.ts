// The isolate's bound on request bodies held, and each job's: no job takes the isolate, a body
// waits its turn without starving, and the accounting only ever adds what was held and releases
// what was added.
import { describe, expect, it } from "vitest";
import { AGED_MS, Bodies } from "../src/bodies.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the bodies held", () => {
  it("are bounded per job as well as per isolate: one job's waiting bodies leave room for others", async () => {
    const bodies = new Bodies(24, 12);
    const a1 = await bodies.acquire("a", 8);
    let a2 = false;
    void bodies.acquire("a", 8).then(() => {
      a2 = true;
    });
    // Job A's second body would take it past its own bound: it waits, and job B goes.
    const b = await bodies.acquire("b", 8);
    await tick();
    expect([a2, bodies.used]).toEqual([false, 16]);
    a1.release();
    await tick();
    expect(a2).toBe(true);
    b.release();
  });

  it("releases only what it holds: never a negative amount, never twice", async () => {
    const bodies = new Bodies(24, 12);
    const h = await bodies.acquire("a", 8);
    h.release(-5);
    expect(bodies.used).toBe(8);
    h.release(3);
    h.release(100);
    h.release();
    expect(bodies.used).toBe(0);
  });

  it("lets a smaller body pass a waiting one only until that one has waited AGED_MS", async () => {
    let now = 0;
    const bodies = new Bodies(10, 10, () => now);
    const held = await bodies.acquire("a", 6);
    let big = false;
    void bodies.acquire("b", 6).then(() => {
      big = true;
    });
    // A small one fits beside what is held: it passes the big one, which is young.
    const small = await bodies.acquire("c", 2);
    small.release();
    now = AGED_MS;
    let late = false;
    void bodies.acquire("c", 2).then(() => {
      late = true;
    });
    await tick();
    // The big one has waited long enough: nothing passes it now.
    expect([big, late]).toEqual([false, false]);
    held.release();
    await tick();
    expect([big, late]).toEqual([true, true]);
  });

  it("gives up a waiting body when its signal aborts, and lets the rest go", async () => {
    const bodies = new Bodies(10, 10);
    const held = await bodies.acquire("a", 6);
    const gone = new AbortController();
    const waiting = bodies.acquire("b", 6, gone.signal);
    gone.abort();
    await expect(waiting).rejects.toThrow();
    held.release();
    expect(bodies.used).toBe(0);
  });

  it("refuses at once a body no bound could ever hold", async () => {
    const bodies = new Bodies(24, 12);
    await expect(bodies.acquire("a", 13)).rejects.toThrow();
  });
});

describe("ageing, against what keeps a waiter out (review 3, R5)", () => {
  it("a waiter held back by its own job's bound never delays another job, however long it waits", async () => {
    let now = 0;
    const bodies = new Bodies(24, 12, () => now);
    const a1 = await bodies.acquire("a", 8);
    let a2 = false;
    void bodies.acquire("a", 8).then(() => {
      a2 = true;
    });
    now = AGED_MS * 10;
    // Job B goes: the isolate has room, and only job A's own bound keeps its call out.
    const b = await bodies.acquire("b", 8);
    // Job A's smaller call does not pass its own aged one.
    let a3 = false;
    void bodies.acquire("a", 2).then(() => {
      a3 = true;
    });
    await tick();
    expect([a2, a3]).toEqual([false, false]);
    a1.release();
    await tick();
    expect([a2, a3]).toEqual([true, true]);
    b.release();
  });

  it("a waiter held back by the isolate's bound is passed by no one once aged", async () => {
    let now = 0;
    const bodies = new Bodies(12, 12, () => now);
    const held = await bodies.acquire("a", 8);
    let big = false;
    void bodies.acquire("b", 8).then(() => {
      big = true;
    });
    now = AGED_MS;
    let small = false;
    void bodies.acquire("c", 2).then(() => {
      small = true;
    });
    await tick();
    expect([big, small]).toEqual([false, false]);
    held.release();
    await tick();
    expect([big, small]).toEqual([true, true]);
  });
});
