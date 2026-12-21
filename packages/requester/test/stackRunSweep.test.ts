// The alarm's sweep of a stack's run (`stackRun.ts`, `sweepDue`): due on its own schedule, it
// settles again what the run's steps left owing, and gives up, loudly and once, on a run past its
// job that still owes something after `SWEEPS_MAX` sweeps.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import { FIRST, requesterIdOf, runKeyOf } from "../src/request.ts";
import { restackRef } from "../src/stack.ts";
import { SWEEP_FIRST_MS, SWEEP_WAIT_MAX_MS, SWEEPS_MAX, sweepDueAt } from "../src/stackRun.ts";
import { C1, C2, ID, out, rid, stack, world } from "./stackWorld.ts";
import { failure } from "./support.ts";

type World = ReturnType<typeof world>;

const close = (w: World) =>
  w.jobs.set(ID, { spec: stack(), open: false, startedAt: 0, deadline: Number.MAX_SAFE_INTEGER });

/** Sweeps the run each time it is due, from `at`, until it answers none or `max` sweeps ran. */
const sweptUntilDone = (w: World, at: number, max: number) =>
  Effect.gen(function* () {
    let now = at;
    let ran = 0;
    for (let i = 0; i < max * 2; i++) {
      const s = yield* w.run.sweepDue(ID, now);
      if (s.ran) ran++;
      if (s.next === undefined || ran >= max) return { ran, now };
      now = s.next;
    }
    return { ran, now };
  });

describe("a stack's run, swept by the alarm", () => {
  it("is due a minute after it is first seen, its wait doubling up to half an hour", () => {
    expect([0, 1, 2, 5, 50].map((count) => sweepDueAt({ count, at: 0 }))).toEqual([
      SWEEP_FIRST_MS,
      2 * SWEEP_FIRST_MS,
      4 * SWEEP_FIRST_MS,
      SWEEP_WAIT_MAX_MS,
      SWEEP_WAIT_MAX_MS,
    ]);
  });

  it.effect("first seen, is left to its own steps: nothing asked, due a minute on", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      const calls = w.runner.calls.length;
      expect(yield* w.run.sweepDue(ID, 1_000)).toEqual({
        next: 1_000 + SWEEP_FIRST_MS,
        ran: false,
      });
      expect(yield* w.run.sweepDue(ID, 1_000 + SWEEP_FIRST_MS - 1)).toEqual({
        next: 1_000 + SWEEP_FIRST_MS,
        ran: false,
      });
      expect([w.runner.calls.length, w.records.get(ID)?.swept]).toEqual([
        calls,
        { count: 0, at: 1_000 },
      ]);
    }),
  );

  it.effect(
    "asks again a stop the runner did not hear, and settles it once the layer stopped",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        close(w);
        // The runner unreachable as the run is cancelled: its stop is owed.
        w.runner.down = true;
        yield* w.run.cancel(ID);
        expect(w.records.get(ID)?.stop).not.toBeNull();
        w.runner.down = false;
        yield* w.run.sweepDue(ID, 0);
        const swept = yield* w.run.sweepDue(ID, SWEEP_FIRST_MS);
        expect([swept.ran, w.runner.find(rid(1)).state]).toEqual([true, "Stopping"]);
        w.runner.delivery(rid(1), failure("Cancelled"));
        expect(yield* w.run.sweepDue(ID, swept.next ?? 0)).toEqual({ next: undefined, ran: true });
        expect(yield* w.owing).toEqual([]);
      }),
  );

  it.effect(
    "says when GitHub's rate limit it met settling a run lifts, for the alarm to keep",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        yield* w.deliver(1, out(C1));
        close(w);
        w.refusing.set(restackRef(ID, 1), 100);
        w.runner.delivery(rid(2), failure("Cancelled"));
        yield* w.run.cancel(ID);
        w.refusing.delete(restackRef(ID, 1));
        yield* w.run.sweepDue(ID, 0);
        w.limit.until = 600_000;
        const limited = yield* w.run.sweepDue(ID, SWEEP_FIRST_MS);
        expect([limited.ran, limited.limited]).toEqual([true, 600_000]);
        // Swept with no limit met: none said.
        w.limit.until = 0;
        expect((yield* w.run.sweepDue(ID, limited.next ?? 0)).limited).toBeUndefined();
      }),
  );

  it.effect("never gives a run up at GitHub's rate limit: at its bound's sweep it stays owed", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      close(w);
      w.refusing.set(restackRef(ID, 1), 100);
      w.runner.delivery(rid(2), failure("Cancelled"));
      yield* w.run.cancel(ID);
      w.refusing.delete(restackRef(ID, 1));
      const r = w.records.get(ID);
      if (r === undefined) throw new Error("no record");
      w.records.set(ID, { ...r, swept: { count: SWEEPS_MAX - 1, at: 0, closed: true } });
      w.limit.until = 600_000;
      const s = yield* w.run.sweepDue(ID, SWEEP_WAIT_MAX_MS);
      expect([s.ran, s.limited, s.next !== undefined]).toEqual([true, 600_000, true]);
      expect([w.records.get(ID)?.givenUp, yield* w.owing]).toEqual([undefined, [ID]]);
      // One delete asked into the limit, and no give-up's after it.
      expect(w.limit.asked).toBe(1);
    }),
  );

  it.effect(
    "a give-up that meets GitHub's rate limit stops there: not given up, the limit said",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        close(w);
        const r = w.records.get(ID);
        if (r === undefined) throw new Error("no record");
        w.records.set(ID, { ...r, swept: { count: SWEEPS_MAX, at: 0, closed: true } });
        w.limit.until = 600_000;
        const s = yield* w.run.sweepDue(ID, SWEEP_WAIT_MAX_MS);
        expect([s.ran, s.limited, s.next !== undefined]).toEqual([true, 600_000, true]);
        expect([w.records.get(ID)?.givenUp, yield* w.owing]).toEqual([undefined, [ID]]);
      }),
  );

  it.effect(
    "at GitHub's rate limit on a ref's delete, a live layer is still stopped: the runner's alone",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        yield* w.deliver(1, out(C1));
        yield* w.deliver(2, out(C2));
        const cancels = () => w.runner.calls.filter((c) => c.startsWith("cancel")).length;
        const before = cancels();
        w.limit.until = 600_000;
        yield* w.run.cancel(ID);
        expect(cancels()).toBeGreaterThan(before);
        // Its refs still owed, for once the limit lifts: one delete asked into it, no more.
        expect(w.records.get(ID)?.refs.gone.length).toBeGreaterThan(1);
        expect(w.limit.asked).toBe(1);
      }),
  );

  it.effect("deletes a restack ref GitHub refused to delete, once it will", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      close(w);
      w.refusing.set(restackRef(ID, 1), 100);
      w.runner.delivery(rid(2), failure("Cancelled"));
      yield* w.run.cancel(ID);
      expect(w.records.get(ID)?.refs.gone).toEqual([restackRef(ID, 1)]);
      w.refusing.delete(restackRef(ID, 1));
      yield* w.run.sweepDue(ID, 0);
      expect(yield* w.run.sweepDue(ID, SWEEP_FIRST_MS)).toEqual({ next: undefined, ran: true });
      expect([w.restacks(), yield* w.owing]).toEqual([[], []]);
    }),
  );

  it.effect("asks again a later layer the runner refused for now, its job still open", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      w.runner.refusing = "AtCapacity";
      yield* Effect.exit(w.deliver(1, out(C1)));
      expect(w.records.get(ID)?.inFlight?.asked).toBe(false);
      w.runner.refusing = undefined;
      yield* w.run.sweepDue(ID, 0);
      const swept = yield* w.run.sweepDue(ID, SWEEP_FIRST_MS);
      // Asked, the run goes on: it is due again, its job open.
      expect([swept.ran, w.records.get(ID)?.inFlight]).toEqual([
        true,
        expect.objectContaining({ layer: 2, asked: true }),
      ]);
      expect(swept.next).toBe(SWEEP_FIRST_MS + 2 * SWEEP_FIRST_MS);
    }),
  );

  it.effect("takes back a count owed back, once the plan's store answers", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.startsLost = 1;
      yield* Effect.exit(w.run.begin(stack()));
      close(w);
      w.counts.backDown = true;
      yield* w.run.cancel(ID);
      expect(yield* w.owing).toEqual([ID]);
      w.counts.backDown = false;
      yield* w.run.sweepDue(ID, 0);
      expect(yield* w.run.sweepDue(ID, SWEEP_FIRST_MS)).toEqual({ next: undefined, ran: true });
      expect([w.takenBack, yield* w.owing]).toEqual([
        [[runKeyOf(ID, requesterIdOf(ID, FIRST, 1)), "not held"]],
        [],
      ]);
    }),
  );

  it.effect(
    "gives up a run past its job still owing after the bound: once, loudly, its refs deleted once more",
    () =>
      Effect.gen(function* () {
        const logs: Array<string> = [];
        const w = world();
        yield* w.run.begin(stack());
        yield* w.deliver(1, out(C1));
        close(w);
        w.runner.delivery(rid(2), failure("Cancelled"));
        // GitHub refuses ref 1's delete for good.
        w.refusing.set(restackRef(ID, 1), 1_000_000);
        yield* w.run.cancel(ID);
        const tried = () => w.refusing.get(restackRef(ID, 1));
        const before = tried() ?? 0;
        const { ran } = yield* sweptUntilDone(w, 0, SWEEPS_MAX + 5).pipe(
          Effect.provide(
            Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
          ),
        );
        expect(ran).toBe(SWEEPS_MAX);
        const gaveUp = logs.filter((l) => l.includes("gave up"));
        expect(gaveUp).toHaveLength(1);
        expect(gaveUp[0]).toContain("level=ERROR");
        expect(gaveUp[0]).toContain(`run=${ID}`);
        expect(gaveUp[0]).toContain(`refs=${restackRef(ID, 1)}`);
        // Each sweep tried the delete once; the give-up once more for each of the run's layers'.
        expect(before - (tried() ?? 0)).toBe(SWEEPS_MAX + 1);
        expect([w.records.get(ID)?.givenUp, yield* w.owing]).toEqual([true, []]);
        // Given up, it is swept no more.
        const calls = w.runner.calls.length;
        expect(yield* w.run.sweepDue(ID, Number.MAX_SAFE_INTEGER)).toEqual({
          next: undefined,
          ran: false,
        });
        expect(w.runner.calls.length).toBe(calls);
      }),
  );

  it.effect(
    "counts a sweep before its work: one that hangs backs off, and at its bound is given up unswept",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        close(w);
        w.runner.hangs = true;
        expect(yield* w.run.dueAt(ID, 0)).toBe(SWEEP_FIRST_MS);
        // Each sweep hangs on the runner until the alarm's pass gives up on it.
        let at = SWEEP_FIRST_MS;
        for (const count of [1, 2, 3]) {
          const fiber = yield* Effect.forkChild(w.run.sweepDue(ID, at));
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber);
          expect(w.records.get(ID)?.swept).toEqual({ count, at, closed: true });
          at = (yield* w.run.dueAt(ID, at)) ?? 0;
        }
        // Backed off: due a minute on, then two, four and eight minutes after each.
        expect(at).toBe((1 + 2 + 4 + 8) * SWEEP_FIRST_MS);
        // Its bound's sweep hung too: the next gives it up, asking the runner nothing.
        const r = w.records.get(ID);
        if (r === undefined) throw new Error("no record");
        w.records.set(ID, { ...r, swept: { count: SWEEPS_MAX, at: 0, closed: true } });
        expect(yield* w.run.sweepDue(ID, SWEEP_WAIT_MAX_MS)).toEqual({
          next: undefined,
          ran: true,
        });
        expect([w.records.get(ID)?.givenUp, yield* w.owing]).toEqual([true, []]);
      }),
  );

  it.effect(
    "counts toward the bound only the sweeps with its job closed: its first closed one counts from one",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        w.runner.refusing = "AtCapacity";
        yield* Effect.exit(w.deliver(1, out(C1)));
        const r = w.records.get(ID);
        if (r === undefined) throw new Error("no record");
        // Swept long with its job open, far past the bound in all.
        w.records.set(ID, { ...r, swept: { count: SWEEPS_MAX + 50, at: 0 } });
        close(w);
        w.refusing.set(restackRef(ID, 1), 1_000_000);
        const s = yield* w.run.sweepDue(ID, SWEEP_WAIT_MAX_MS);
        expect([s.next !== undefined, w.records.get(ID)?.swept]).toEqual([
          true,
          { count: 1, at: SWEEP_WAIT_MAX_MS, closed: true },
        ]);
      }),
  );

  it.effect(
    "gives up deleting by name the ref of every layer, and says the stop and the count it still owes",
    () =>
      Effect.gen(function* () {
        const logs: Array<string> = [];
        const w = world();
        w.runner.startsLost = 1;
        yield* Effect.exit(w.run.begin(stack()));
        close(w);
        // The runner unreachable, and the plan's store down: the stop and the count stay owed.
        w.runner.down = true;
        w.counts.backDown = true;
        yield* w.run.cancel(ID);
        const r = w.records.get(ID);
        if (r === undefined) throw new Error("no record");
        w.records.set(ID, { ...r, swept: { count: SWEEPS_MAX - 1, at: 0, closed: true } });
        const deletes = w.log.length;
        yield* w.run
          .sweepDue(ID, SWEEP_WAIT_MAX_MS)
          .pipe(
            Effect.provide(
              Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
            ),
          );
        expect(w.log.slice(deletes).filter((l) => l.startsWith("delete"))).toEqual(
          [1, 2, 3].map((n) => `delete ${restackRef(ID, n)}`),
        );
        const line = logs.find((l) => l.includes("gave up")) ?? "";
        expect(line).toContain("stop=1");
        expect(line).toContain(`counts=${rid(1)}`);
      }),
  );

  it.effect("is due no more once settled, or given up", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.startsLost = 1;
      yield* Effect.exit(w.run.begin(stack()));
      close(w);
      w.counts.backDown = true;
      yield* w.run.cancel(ID);
      expect(yield* w.run.dueAt(ID, 0)).toBe(SWEEP_FIRST_MS);
      w.counts.backDown = false;
      yield* w.run.sweepDue(ID, SWEEP_FIRST_MS);
      expect([yield* w.owing, yield* w.run.dueAt(ID, Number.MAX_SAFE_INTEGER)]).toEqual([
        [],
        undefined,
      ]);
      const gone = world();
      yield* gone.run.begin(stack());
      const r = gone.records.get(ID);
      if (r === undefined) throw new Error("no record");
      gone.records.set(ID, { ...r, givenUp: true });
      expect(yield* gone.run.dueAt(ID, 0)).toBeUndefined();
    }),
  );

  it.effect("never gives up a run whose job is open: the queue's deadline closes it", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      w.runner.refusing = "AtCapacity";
      yield* Effect.exit(w.deliver(1, out(C1)));
      const { ran } = yield* sweptUntilDone(w, 0, SWEEPS_MAX + 5);
      expect([ran, w.records.get(ID)?.givenUp, yield* w.owing]).toEqual([
        SWEEPS_MAX + 5,
        undefined,
        [ID],
      ]);
    }),
  );
});
