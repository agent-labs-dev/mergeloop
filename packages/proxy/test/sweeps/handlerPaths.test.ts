// Every turn of every other way a call goes (review 8, family 6), the companion of
// `handlerInterleavings.test.ts`: the CLI hanging up, the job's deadline, the call's lease and the
// job's end, each at every microtask turn, on each path that file does not take, from a job over at
// its first ask to a CLI cancelling mid-read; on each path that sends, for each way the record's
// end writes go. Each path records which of `Held`'s methods it reaches, and the last test fails
// if any method on `Held`'s prototype is reached by none. The checks are `handlerHarness.ts`'s
// (`checked`), and the body's room is given back whole.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Held } from "../../src/handler.ts";
import { checked, eventsOf, MODEL, TRIGGERS, WRITES } from "../handlerHarness.ts";
import { ANSWERED, PATHS, type Path, run, SENT } from "../handlerPathRun.ts";
import { type Captured, capture } from "../upstream.ts";

let streamed: Captured;

/** The `Held` methods reached: by every run, and by each path's. */
const reached = new Set<string>();
const byPath = new Map<Path, Set<string>>();
let current: Set<string> | undefined;
const METHODS = Object.getOwnPropertyNames(Held.prototype).filter((n) => n !== "constructor");
const proto = Held.prototype as unknown as Record<string, (...a: Array<unknown>) => unknown>;
const originals = new Map<string, (...a: Array<unknown>) => unknown>();

beforeAll(() => {
  for (const name of METHODS) {
    const f = proto[name] as (...a: Array<unknown>) => unknown;
    originals.set(name, f);
    proto[name] = function (this: unknown, ...a: Array<unknown>) {
      reached.add(name);
      current?.add(name);
      return f.apply(this, a);
    };
  }
});
afterAll(() => {
  for (const [name, f] of originals) proto[name] = f;
});

describe("every turn of every other way a call goes (review 8, family 6)", () => {
  it("records a stream to relay", async () => {
    streamed = await capture("messages", { text: "Done." }, MODEL);
    expect(eventsOf(streamed).length).toBe(6);
  });

  for (const path of PATHS)
    it(`${path}: every trigger at every turn`, async () => {
      const mine = new Set<string>();
      byPath.set(path, mine);
      let cases = 0;
      for (const trigger of TRIGGERS)
        for (const writes of SENT.has(path) ? WRITES : WRITES.slice(0, 1)) {
          current = mine;
          const dry = await run(streamed, path, trigger, writes, undefined);
          expect(dry.ticks).toBeGreaterThan(path === "the job over at its first ask" ? 5 : 20);
          if (ANSWERED.has(path) && trigger !== "lease")
            expect([path, writes, dry.status]).toEqual([path, writes, ANSWERED.get(path)]);
          for (let at = 0; at <= dry.ticks; at++) {
            const r = await run(streamed, path, trigger, writes, at);
            const label = JSON.stringify({ path, trigger, writes, at });
            checked(r, label, trigger);
            expect([label, r.bodies.used]).toEqual([label, 0]);
            cases++;
          }
        }
      current = undefined;
      expect(cases).toBeGreaterThan(path === "the job over at its first ask" ? 20 : 80);
    });

  it("reaches every one of `Held`'s methods", () => {
    if (process.env.HELD_REACHED !== undefined)
      console.log(
        JSON.stringify(
          Object.fromEntries([...byPath].map(([p, s]) => [p, [...s].sort()])),
          null,
          1,
        ),
      );
    expect(METHODS.length).toBeGreaterThan(20);
    expect(METHODS.filter((m) => !reached.has(m))).toEqual([]);
  });
});
