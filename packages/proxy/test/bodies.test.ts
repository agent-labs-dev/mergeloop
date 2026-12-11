// The isolate's bound on request bodies held, and each job's: no job takes the isolate, a body
// waits its turn without starving, and the accounting only ever adds what was held and releases
// what was added.
import { describe, expect, it } from "vitest";
import { AGED_MS, Bodies } from "../src/bodies.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));
/** Every promise a step resolved, and what they resolved, run: no timer, no wall clock. */
const settled = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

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
    const bodies = new Bodies(20, 10, () => now);
    // Two jobs' bodies leave no room for a third's 6.
    const held = await bodies.acquire("a", 10);
    const other = await bodies.acquire("x", 8);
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
    other.release();
  });

  it("gives up a waiting body when its signal aborts, and lets the rest go", async () => {
    const bodies = new Bodies(12, 6);
    const held = await bodies.acquire("a", 6);
    const other = await bodies.acquire("x", 6);
    const gone = new AbortController();
    const waiting = bodies.acquire("b", 6, gone.signal);
    gone.abort();
    await expect(waiting).rejects.toThrow();
    held.release();
    other.release();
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
    const bodies = new Bodies(24, 12, () => now);
    // Two jobs' bodies fill the isolate: no one job's can.
    const held = await bodies.acquire("a", 12);
    const other = await bodies.acquire("d", 12);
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
    other.release();
  });
});

describe("one job's bodies never make another job wait (R5)", () => {
  it("refuses an isolate one job's bodies could fill", () => {
    expect(() => new Bodies(23, 12)).toThrow();
    expect(() => new Bodies(24, 12)).not.toThrow();
  });

  it("at the edge: one job at its bound with an aged waiter, the other fills the isolate exactly", async () => {
    let now = 0;
    const bodies = new Bodies(24, 12, () => now);
    const a = await bodies.acquire("a", 12);
    let aWaiter = false;
    void bodies.acquire("a", 12).then(() => {
      aWaiter = true;
    });
    now = AGED_MS * 100;
    // Job B takes all the rest at once, in parts, its own bound reached exactly.
    const b1 = await bodies.acquire("b", 11);
    const b2 = await bodies.acquire("b", 1);
    expect([bodies.used, aWaiter]).toEqual([24, false]);
    // Past its own bound, B waits: on itself alone.
    let b3 = false;
    void bodies.acquire("b", 1).then(() => {
      b3 = true;
    });
    await tick();
    expect(b3).toBe(false);
    b1.release(1);
    await tick();
    expect([b3, aWaiter]).toEqual([true, false]);
    a.release();
    await tick();
    expect(aWaiter).toBe(true);
    b1.release();
    b2.release();
  });

  it("two jobs, any order of holds, releases and time: a waiting body waits only on its own job", async () => {
    // mulberry32, seeded: the same orders every run.
    let seed = 1;
    const random = (n: number) => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n) | 0;
    };
    for (let run = 0; run < 200; run++) {
      let now = 0;
      const bodies = new Bodies(24, 12, () => now);
      const held = { a: 0, b: 0 };
      const holds: Array<{ job: "a" | "b"; n: number; release: () => void }> = [];
      const waiting: Array<{ job: "a" | "b"; n: number; done: boolean }> = [];
      for (let step = 0; step < 40; step++) {
        const op = random(4);
        if (op <= 1) {
          const job: "a" | "b" = random(2) === 0 ? "a" : "b";
          const n = 1 + random(12);
          const entry = { job, n, done: false };
          waiting.push(entry);
          void bodies.acquire(job, n).then((h) => {
            entry.done = true;
            held[job] += n;
            holds.push({
              job,
              n,
              release: () => {
                held[job] -= n;
                h.release();
              },
            });
          });
        } else if (op === 2 && holds.length > 0) {
          const [h] = holds.splice(random(holds.length), 1);
          h?.release();
        } else {
          now += random(2 * AGED_MS);
        }
        await settled();
        expect(bodies.used).toBeLessThanOrEqual(24);
        expect(Math.max(held.a, held.b)).toBeLessThanOrEqual(12);
        // Every body still waiting waits on its own job: its job's bound, or an earlier body of
        // its own job still waiting. Never on the other job's bodies.
        const pending = waiting.filter((w) => !w.done);
        pending.forEach((w, i) => {
          const ownBound = held[w.job] + w.n > 12;
          const behindOwn = pending.slice(0, i).some((e) => e.job === w.job);
          expect({ run, step, w, ownBound, behindOwn }).toMatchObject(
            ownBound || behindOwn ? {} : { never: true },
          );
        });
      }
      for (const h of holds) h.release();
    }
  });
});

describe("what a body may ask for, and ageing at the job's bound exactly (review 4, F7)", () => {
  it("refuses a size that is no whole number of bytes", async () => {
    const bodies = new Bodies(24, 12);
    for (const n of [-5, Number.NaN, 1.5, Number.POSITIVE_INFINITY])
      await expect(bodies.acquire("a", n)).rejects.toThrow();
    expect(bodies.used).toBe(0);
    const zero = await bodies.acquire("a", 0);
    zero.release();
    expect(bodies.used).toBe(0);
  });

  it("an aged waiter that fits its own job's bound exactly, kept out by the isolate, stops everyone", async () => {
    let now = 0;
    const bodies = new Bodies(24, 12, () => now);
    // Jobs A and B hold 16; job C holds 4 and waits for 8 more: 12, its bound exactly, past the
    // isolate's 24.
    const a = await bodies.acquire("a", 10);
    const b = await bodies.acquire("b", 6);
    const c = await bodies.acquire("c", 4);
    let cWaiter = false;
    void bodies.acquire("c", 8).then(() => {
      cWaiter = true;
    });
    now = AGED_MS;
    // Only the isolate keeps C's waiter out: it holds back a small call of job D's that would fit.
    let d = false;
    void bodies.acquire("d", 1).then(() => {
      d = true;
    });
    await settled();
    expect([cWaiter, d]).toEqual([false, false]);
    a.release();
    await settled();
    expect([cWaiter, d]).toEqual([true, true]);
    b.release();
    c.release();
  });
});
