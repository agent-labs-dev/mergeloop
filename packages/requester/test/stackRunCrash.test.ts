// A stack's run with a step killed part-way (`stackRun.ts`): with no two steps of a run at once,
// the only stale state is the one a dead step leaves, and the record owes exactly what is left.
// For each path a run can take (created, a layer kept, a layer failed, a layer's name held by
// another request, cancelled), the step is killed just after each of its actions in turn, a write
// of its record as well as an action on GitHub, the runner or the queue, and replayed as the
// platform would replay it: the queue starts the job again, the runner tells the delivery again,
// the sweep settles. Whichever it dies after, the run ends with every ref gone, no layer running,
// and its ending told, or, cancelled, its stop confirmed.
import { describe, expect, it } from "@effect/vitest";
import type { SandboxJob } from "@mergeloop/queue";
import type { Runner } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { requesterIdOf } from "../src/request.ts";
import { C1, C2, C3, H1, H2, ID, out, rid, stack, world } from "./stackWorld.ts";
import { failure, TRUNK_SHA } from "./support.ts";

type World = ReturnType<typeof world>;

/** Runs `step` until it does not die: a dead step is replayed, as the platform would. */
const replayed = <A, E>(step: () => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 6; tries++) if (Exit.isSuccess(yield* Effect.exit(step()))) return;
    throw new Error("the step never got through");
  });

/** Layer `pr`'s job told as `ending`, its message taken until it gets through. */
const told = (w: World, pr: number, ending: Runner.Result, requesterId = rid(pr)) =>
  Effect.gen(function* () {
    const d = w.runner.delivery(requesterId, ending, null, null);
    yield* replayed(() => w.take(d));
  });

interface Path {
  readonly name: string;
  readonly world: () => Effect.Effect<World, unknown>;
  readonly run: (w: World) => Effect.Effect<void>;
  readonly ends: "done" | "cancelled";
  readonly outcome?: "created" | "failed";
}

/** A fix of the bottom, or a re-check of the middle layer, the queue's job open. */
const fixWorld = () => {
  const w = world({ upToDate: [`${TRUNK_SHA}..${H1}`] });
  const job = { ...stack(), task: "fix", layer: 0, head: H1, base: TRUNK_SHA, failures: [] };
  w.jobs.set(ID, {
    spec: job as SandboxJob,
    open: true,
    startedAt: 0,
    deadline: Number.MAX_SAFE_INTEGER,
  });
  return [w, job as SandboxJob] as const;
};
const recheckWorld = () => {
  const w = world();
  const job = { ...stack(), task: "recheck", layer: 1, head: H2 };
  w.jobs.set(ID, {
    spec: job as SandboxJob,
    open: true,
    startedAt: 0,
    deadline: Number.MAX_SAFE_INTEGER,
  });
  return [w, job as SandboxJob] as const;
};
const FIXED = "f".repeat(40);

const PATHS: ReadonlyArray<Path> = [
  {
    name: "a fix of the bottom, the layers above restacked onto it",
    world: () => Effect.sync(() => fixWorld()[0]),
    run: (w) =>
      Effect.gen(function* () {
        yield* replayed(() => w.run.begin(fixWorld()[1]));
        yield* told(w, 1, out(FIXED));
        yield* told(w, 2, out(C2));
        yield* told(w, 3, out(C3));
      }),
    ends: "done",
    outcome: "created",
  },
  {
    name: "a re-check of the middle layer, the layer above restacked onto it",
    world: () => Effect.sync(() => recheckWorld()[0]),
    run: (w) =>
      Effect.gen(function* () {
        yield* replayed(() => w.run.begin(recheckWorld()[1]));
        yield* told(w, 3, out(C3));
      }),
    ends: "done",
    outcome: "created",
  },
  {
    name: "a layer's replay out of time, asked again as a merge",
    world: () => Effect.sync(() => world({ merges: [C1] })),
    run: (w) =>
      Effect.gen(function* () {
        yield* replayed(() => w.run.begin(stack()));
        yield* told(w, 1, failure("DeadlineExceeded", "the job ran out of time"));
        yield* told(w, 1, out(C1), requesterIdOf(ID, { beforeFix: false, merge: true }, 1));
        yield* told(w, 2, out(C2));
        yield* told(w, 3, out(C3));
      }),
    ends: "done",
    outcome: "created",
  },
  {
    name: "every layer created",
    world: () => Effect.sync(() => world()),
    run: (w) =>
      Effect.gen(function* () {
        yield* replayed(() => w.run.begin(stack()));
        yield* told(w, 1, out(C1));
        yield* told(w, 2, out(C2));
        yield* told(w, 3, out(C3));
      }),
    ends: "done",
    outcome: "created",
  },
  {
    name: "the bottom layer kept",
    world: () => Effect.sync(() => world({ upToDate: [`${TRUNK_SHA}..${H1}`] })),
    run: (w) =>
      Effect.gen(function* () {
        yield* replayed(() => w.run.begin(stack()));
        yield* told(w, 2, out(C2));
        yield* told(w, 3, out(C3));
      }),
    ends: "done",
    outcome: "created",
  },
  {
    name: "a layer failed",
    world: () => Effect.sync(() => world()),
    run: (w) =>
      Effect.gen(function* () {
        yield* replayed(() => w.run.begin(stack()));
        yield* told(w, 1, out(C1));
        yield* told(w, 2, failure("Unfinished", "out of turns"));
      }),
    ends: "done",
    outcome: "failed",
  },
  {
    name: "a layer's name held by another request",
    world: () =>
      Effect.gen(function* () {
        const w = world();
        // An earlier asking's request under layer 1's name, still running.
        yield* w.run.begin(stack());
        w.records.delete(ID);
        Object.assign(w.runner.find(rid(1)), { digest: "f".repeat(64) });
        return w;
      }),
    run: (w) =>
      Effect.gen(function* () {
        yield* replayed(() => w.run.begin(stack()));
        // The runner stops that job, and tells it: the sweep confirms, then tells the ending.
        if (w.runner.find(rid(1)).state === "Stopping")
          w.runner.delivery(rid(1), failure("Cancelled"));
        yield* replayed(() => w.run.sweep(ID));
        if (w.runner.find(rid(1)).state === "Stopping")
          w.runner.delivery(rid(1), failure("Cancelled"));
        yield* replayed(() => w.run.sweep(ID));
      }),
    ends: "done",
    outcome: "failed",
  },
  {
    name: "cancelled after its bottom layer",
    world: () => Effect.sync(() => world()),
    run: (w) =>
      Effect.gen(function* () {
        yield* replayed(() => w.run.begin(stack()));
        yield* told(w, 1, out(C1));
        yield* w.run.cancel(ID);
        yield* replayed(() => w.run.sweep(ID));
        // The runner stops layer 2 and tells it: the sweep confirms the stop.
        if (w.runner.maybe(rid(2))?.state === "Stopping")
          w.runner.delivery(rid(2), failure("Cancelled"));
        yield* replayed(() => w.run.sweep(ID));
      }),
    ends: "cancelled",
  },
];

describe("a stack's run, its step killed after each action and each write in turn", () => {
  for (const path of PATHS)
    it.effect(
      `${path.name}: every ref gone, no layer running, its stop confirmed, its ending told`,
      () =>
        Effect.gen(function* () {
          const clean = yield* path.world();
          const before = clean.actions();
          yield* path.run(clean);
          const total = clean.actions() - before;
          expect(clean.log.slice(before).some((l) => l.startsWith("write"))).toBe(true);
          /** How many times each action on GitHub, the runner or the queue was taken. */
          const counts = (log: ReadonlyArray<string>) => {
            const c = new Map<string, number>();
            // A write, and the queue's deadline set from now, are safe to take again.
            for (const l of log)
              if (!l.startsWith("write") && !l.startsWith("extended"))
                c.set(l, (c.get(l) ?? 0) + 1);
            return c;
          };
          const once = counts(clean.log.slice(before));
          for (let n = 1; n <= total; n++) {
            const w = yield* path.world();
            const start = w.actions();
            w.killAt(start + n);
            yield* path.run(w);
            // Each completion is written before the next action: a replay takes again only the
            // action the step died after, never one before it.
            const killed = w.log[start + n - 1] ?? "";
            // Killed between a layer's start and the deadline it then moves, the replay asks it
            // again: the runner attaches.
            const asked = killed.startsWith("extended") ? (w.log[start + n - 2] ?? "") : killed;
            for (const [action, times] of counts(w.log.slice(start)))
              expect(times, `${path.name}, killed after ${killed}: ${action}`).toBeLessThanOrEqual(
                (once.get(action) ?? 0) + (action === killed || action === asked ? 1 : 0),
              );
            const where = `${path.name}, killed after ${n}: ${killed}`;
            const r = w.records.get(ID);
            // Killed once the queue was told: its job is closed, and the replay tells nothing
            // more; the run is cancelled, the queue having its result.
            const afterTelling = killed === `finished ${ID}` || killed === `ended ${ID}`;
            expect(r?.phase, where).toBe(afterTelling ? "cancelled" : path.ends);
            expect(r?.stop, where).toBeNull();
            expect(w.restacks(), where).toEqual([]);
            expect(w.running(), where).toEqual([]);
            if (path.outcome !== undefined) {
              expect(w.ended.length, where).toBeGreaterThanOrEqual(1);
              expect(w.finished.length, where).toBe(1);
              expect(new Set(w.ended.map(([, o]) => o.kind)), where).toEqual(
                new Set([path.outcome]),
              );
            } else expect(w.ended, where).toEqual([]);
          }
        }),
    );
});
