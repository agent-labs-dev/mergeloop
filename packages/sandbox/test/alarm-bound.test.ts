// The alarm, under a runtime that fires it whenever it is armed and due, as workerd does, while
// commands are in flight: over any stretch of time, how often it fires and how many rows are
// written stay bounded by what is owed, however long a port call takes and however many commands
// fall due at once. An alarm that fires while a drain runs does no work, and never arms itself
// for now.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import type * as J from "../src/job.ts";
import * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";

const request: J.Request = {
  requesterTag: "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "head0",
  task: "review",
  agent: true,
  publishMode: "move",
};
const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "head0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
};

/** How long the runtime is watched in each case. */
const SPAN_MS = 2 * 60_000;
/** How finely the runtime looks at the alarm. */
const GRAIN_MS = 250;

const run = (callMs: number, due: number, fails: "never" | "once" | "always") =>
  Effect.gen(function* () {
    const s = {
      job: undefined as R.Job | undefined,
      owed: [] as Array<O.Owed>,
      nextId: 1,
      last: 0,
      alarm: null as number | null,
    };
    let rows = 0;
    let armedNowWhileDraining = 0;
    let draining = 0;
    const lock = Semaphore.makeUnsafe(1);
    const storage: O.Storage = {
      job: Effect.sync(() => s.job),
      putJob: (j) =>
        Effect.sync(() => {
          s.job = j;
        }),
      owed: Effect.sync(() => [...s.owed]),
      owe: (cs, at) =>
        Effect.sync(() => {
          rows += cs.length;
          for (const command of cs) s.owed.push({ id: s.nextId++, command, at, tries: 0 });
        }),
      retry: (id, at) =>
        Effect.sync(() => {
          s.owed = s.owed.map((o) => (o.id === id ? { ...o, at, tries: o.tries + 1 } : o));
        }),
      strike: (id) =>
        Effect.sync(() => {
          s.owed = s.owed.filter((o) => o.id !== id);
        }),
      lastAttempt: Effect.sync(() => s.last),
      setLastAttempt: (n) =>
        Effect.sync(() => {
          s.last = n;
        }),
      purge: () => Effect.void,
      transaction: (e) => Semaphore.withPermit(lock, e),
    };
    const alarm: O.Alarm = {
      get: Effect.sync(() => s.alarm),
      set: (at) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.sync(() => {
            if (draining > 0 && at <= now) armedNowWhileDraining++;
            s.alarm = at;
          }),
        ),
      delete: Effect.sync(() => {
        s.alarm = null;
      }),
    };
    const failed = new Set<number>();
    const world: O.World = {
      run: (c) =>
        Effect.gen(function* () {
          draining++;
          yield* Effect.sleep(callMs);
          draining--;
          if (c._tag === "AcquireLease") return { _tag: "LeaseAcquired", attempt: c.attempt };
          if (c._tag === "ReadPr") return { _tag: "PrRead", attempt: c.attempt, pr };
          if (c._tag === "StartContainer")
            return { _tag: "ContainerStarted", attempt: c.attempt, run: c.run };
          if (c._tag === "StopContainer" || c._tag === "CheckContainer" || c._tag === "Revoke") {
            const once = fails === "once" && !failed.has(c._tag.length);
            if (fails === "always" || once) {
              failed.add(c._tag.length);
              return yield* Effect.fail("not answered");
            }
            if (c._tag === "CheckContainer")
              return {
                _tag: "ContainerStatus",
                attempt: c.attempt,
                run: c.run,
                check: c.check,
                running: true,
              };
          }
          return undefined;
        }) as Effect.Effect<R.Event | undefined, unknown>,
    };
    const obj = yield* O.serve(storage, alarm, world);
    // A job that started, and is stopping a container that never answers stopped.
    yield* Effect.forkDetach(obj.start(request, "d"));
    for (
      let i = 0;
      i < 40 &&
      R.stateOf((s.job ?? { phase: { _tag: "Accepting", leased: false } }) as R.Job) !==
        "Running:booting";
      i++
    ) {
      yield* TestClock.adjust(callMs + GRAIN_MS);
    }
    yield* Effect.forkDetach(obj.event({ _tag: "Cancel", digest: "d" }));
    yield* TestClock.adjust(GRAIN_MS);
    // `due` commands owed and due at once, beyond what the machine owes.
    const now0 = yield* Clock.currentTimeMillis;
    for (let i = 0; i < due; i++)
      s.owed.push({
        id: s.nextId++,
        command: { _tag: "Revoke", attempt: 1 },
        at: now0,
        tries: 1,
      });
    s.alarm = now0;
    rows = 0;
    let fires = 0;
    let most = 0;
    for (let t = 0; t < SPAN_MS; t += GRAIN_MS) {
      yield* TestClock.adjust(GRAIN_MS);
      const now = yield* Clock.currentTimeMillis;
      most = Math.max(most, s.owed.length);
      if (s.alarm !== null && s.alarm <= now) {
        s.alarm = null;
        fires++;
        yield* Effect.forkDetach(obj.alarm);
      }
    }
    // The object is let go, as an evicted one is: its drain, uninterruptible, is not waited for.
    return { fires, rows, most, armedNowWhileDraining };
  });

describe("the alarm, while commands are in flight", () => {
  it.effect(
    "fires, and writes rows, no more than what is owed calls for",
    () =>
      Effect.gen(function* () {
        const wrong: Array<string> = [];
        let cases = 0;
        const one = process.env.ALARM_BOUND_ONE;
        for (const callMs of one ? [Number(one)] : [0, 1_000, 5_000, 6_000, 30_000])
          for (const due of one ? [2] : [1, 2, 3])
            for (const fails of one
              ? (["once"] as const)
              : (["never", "once", "always"] as const)) {
              cases++;
              const r = yield* run(callMs, due, fails);
              const label = `call ${callMs} ms, ${due} due at once, fails ${fails}`;
              // The machine's own tick, a retry of each owed command, and slack for the start.
              const fireBound = 2 * Math.ceil(SPAN_MS / R.STOP_TICK_MS) + due + 2;
              if (r.fires > fireBound) wrong.push(`${label}: ${r.fires} fires, past ${fireBound}`);
              if (r.rows > 4 * (r.fires + 1))
                wrong.push(`${label}: ${r.rows} rows for ${r.fires} fires`);
              if (r.most > due + 6) wrong.push(`${label}: ${r.most} owed at once`);
              if (r.armedNowWhileDraining > 0)
                wrong.push(
                  `${label}: armed for now ${r.armedNowWhileDraining} times while draining`,
                );
            }
        expect(wrong).toEqual([]);
        if (!one) expect(cases).toBe(45);
      }),
    300_000,
  );
});
