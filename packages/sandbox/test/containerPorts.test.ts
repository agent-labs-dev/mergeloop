// The runner's containers over a handle for each image. Each handle is a fake over a container
// box, as the platform's are: the two handles may share one box (one object's container, either
// image in it) or have one each (two objects'); a start does nothing while anything runs in the
// box; a container may run unlabelled. Every call is logged in order.
//
// Shown: a run's intercepts registered with its whole props before its start, its timer set after;
// the record checked first; one container a job at a time; anything left running that is not the
// run cleared; a run's stop, status and destroy acting only on a container labelled as it, read as
// they act; the box's row changed in one step; a refusal reported late marking its own try; one
// start in flight at a time, given up on or ending late; and a platform whose inspect lags.
import { describe, expect, it } from "@effect/vitest";
import { Register } from "@mergeloop/gate";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as CP from "../src/containerPorts.ts";
import * as C from "../src/custody.ts";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import type * as R from "../src/runner.ts";
import { requestOf } from "../src/testing.ts";

const REQUEST = requestOf("review");

/** A record whose PR is read, on attempt `attempt`, run `run` of `phase`. */
const record = (phase: string, attempt = 1, run = 1, more: Record<string, unknown> = {}): R.Job =>
  ({
    request: REQUEST,
    digest: "fake-digest",
    attempt,
    acceptedAt: 0,
    derived: { repo: "o/r", agent: true },
    phase: { _tag: phase, run, ...more },
  }) as unknown as R.Job;

const startOf = (
  container: R.Container,
  attempt = 1,
  run = 1,
): Extract<R.Command, { _tag: "StartContainer" }> => ({
  _tag: "StartContainer",
  container,
  attempt,
  run,
  inactivityTimeoutMs: 90_000,
});

type Step = "running" | "start" | "intercept" | "timer" | "destroy" | "signal";

/** A container box: what runs in it, an image and its label (none: unlabelled), or nothing. */
interface Box {
  c: { image: R.Container; label: string | null } | null;
}

/** A step held until released, once armed. */
interface Hold {
  asked: Deferred.Deferred<void>;
  go: Deferred.Deferred<void>;
}

/** A fake image's handle over `box`: its calls logged, as `<image> <call>`. */
const fakeHandle = (
  image: R.Container,
  container: string,
  box: Box,
  log: Array<string>,
  rowNow: () => CP.Row,
) => {
  const s = {
    fails: new Set<Step>(),
    /** What `start` answers. */
    answer: "started" as CP.Started,
    /** A start that comes up unlabelled. */
    unlabelled: false,
    holds: {} as Partial<Record<Step, Hold>>,
    /** Each refusal the platform may report later, as the port handed it, in order. */
    refused: [] as Array<() => Effect.Effect<void>>,
    rowAtIntercept: undefined as CP.Row | undefined,
    /** A start that will not yield to interruption. */
    stubborn: false,
    /** The platform's starts begun and not yet ended. */
    starting: 0,
    /** What the next reads answer, before the box is read: an inspect that disagrees, briefly. */
    seen: [] as Array<CP.Running>,
  };
  /** The step's hold, if armed: taken once, waited on. */
  const held = (step: Step) =>
    Effect.gen(function* () {
      const hold = s.holds[step];
      if (hold === undefined) return;
      delete s.holds[step];
      yield* Deferred.succeed(hold.asked, undefined);
      yield* Deferred.await(hold.go);
    });
  const step = (what: Step, line: string) =>
    Effect.gen(function* () {
      yield* held(what);
      log.push(`${image} ${line}`);
      if (s.fails.has(what)) return yield* Effect.fail(new Error("the platform failed"));
    });
  const handle: CP.Handle = {
    container,
    running: Effect.gen(function* () {
      yield* held("running");
      if (s.fails.has("running")) return yield* Effect.fail(new Error("the platform failed"));
      const brief = s.seen.shift();
      if (brief !== undefined) return brief;
      const c = box.c;
      if (c === null) return CP.NONE;
      if (c.image !== image || c.label === null) return CP.OTHER;
      return CP.runningAs(c.label);
    }),
    start: (label, refused) => {
      const started = Effect.gen(function* () {
        s.refused.push(refused);
        s.starting += 1;
        yield* step("start", `start ${label}`);
        // The platform's start does nothing while anything runs in the box.
        if (s.answer === "started" && box.c === null)
          box.c = { image, label: s.unlabelled ? null : label };
        return s.answer;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            s.starting -= 1;
          }),
        ),
      );
      return s.stubborn ? Effect.uninterruptible(started) : started;
    },
    signal: (signo) => step("signal", `signal ${signo}`),
    destroy: Effect.andThen(
      step("destroy", "destroy"),
      Effect.sync(() => {
        box.c = null;
      }),
    ),
    setInactivityTimeout: (ms) => step("timer", `timeout ${ms}`),
    intercept: (r) =>
      Effect.suspend(() => {
        if (s.rowAtIntercept === undefined) s.rowAtIntercept = rowNow();
        return step("intercept", interceptLine(r));
      }),
  };
  return { s, handle };
};

/** An intercept as logged: its host and scheme, and its whole props. */
const interceptLine = (r: Register.Registration) =>
  `intercept ${r.scheme}//${r.host} ${JSON.stringify(r.props, Object.keys(r.props).sort())}`;

const holdOf = () =>
  Effect.gen(function* () {
    return { asked: yield* Deferred.make<void>(), go: yield* Deferred.make<void>() } as Hold;
  });

/**
 * The port over a JobBox and a Publisher handle, one box each or one shared (`shared`), a record
 * (`null`: none), and a row in memory.
 */
const world = (job: R.Job | null = record("Running"), o: { shared?: boolean } = {}) => {
  const log: Array<string> = [];
  let row: CP.Row = {};
  const s = { job, rowFails: false };
  const boxes = { jobbox: { c: null } as Box, publisher: { c: null } as Box };
  if (o.shared === true) boxes.publisher = boxes.jobbox;
  const id = (k: R.Container) => (o.shared === true ? "box" : `box-${k}`);
  const jobbox = fakeHandle("jobbox", id("jobbox"), boxes.jobbox, log, () => row);
  const publisher = fakeHandle("publisher", id("publisher"), boxes.publisher, log, () => row);
  const deps: CP.Deps = {
    handles: { jobbox: jobbox.handle, publisher: publisher.handle },
    job: Effect.sync(() => s.job ?? undefined),
    row: {
      get: Effect.suspend(() =>
        s.rowFails ? Effect.die(new Error("the rows failed")) : Effect.succeed(row),
      ),
      update: (f) =>
        Effect.suspend(() => {
          if (s.rowFails) return Effect.die(new Error("the rows failed"));
          const [next, answer] = f(row);
          row = next;
          return Effect.succeed(answer);
        }),
    },
  };
  return {
    port: CP.make(deps),
    deps,
    log,
    s,
    boxes,
    jobbox: jobbox.s,
    publisher: publisher.s,
    row: () => row,
    setRow: (r: CP.Row) => {
      row = r;
    },
  };
};

/** The run's intercepts as `Register` gives them for its props, whole. */
const intercepts = (image: string, job: R.Job, c: ReturnType<typeof startOf>) =>
  Effect.map(J.keyOf(job.request), (key) => {
    const { host: _, ...base } = C.propsOf(job, c, key);
    return Register.registrations(base).map((r) => `${image} ${interceptLine(r)}`);
  });

/** Both ways the two handles' containers can be: one box each, and one shared. */
const LAYOUTS = [false, true] as const;
const named = (shared: boolean) => (shared ? "one container" : "a container each");

describe("a run's start", () => {
  it.effect(
    "names the run in its handle's row, registers its intercepts with its whole props, starts it labelled, then sets its timer",
    () =>
      Effect.gen(function* () {
        const w = world();
        const c = startOf("jobbox");
        expect(yield* w.port.start(c)).toEqual(JR.Did());
        const registered = yield* intercepts("jobbox", record("Running"), c);
        expect(registered.length).toBeGreaterThan(0);
        expect(w.log).toEqual([...registered, "jobbox start 1/1", "jobbox timeout 90000"]);
        // Its key the runner object's name, its repository the job's, its nonce the run's.
        expect(w.log[0]).toContain(yield* J.keyOf(REQUEST));
        expect(w.log[0]).toContain('"repo":"o/r"');
        expect(w.log[0]).toContain('"nonce":"1/1"');
        expect(w.jobbox.rowAtIntercept).toEqual({
          runs: { jobbox: { attempt: 1, run: 1, try: 1 } },
        });
        expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "1/1" });
      }),
  );

  it.effect("of a Publisher, on the Publisher's handle, with a Publisher's props", () =>
    Effect.gen(function* () {
      const job = record("Preparing", 1, 2);
      const w = world(job);
      const c = startOf("publisher", 1, 2);
      expect(yield* w.port.start(c)).toEqual(JR.Did());
      expect(w.log).toEqual([
        ...(yield* intercepts("publisher", job, c)),
        "publisher start 1/2",
        "publisher timeout 90000",
      ]);
      expect(w.log[0]).toContain('"phase":"preparing"');
      expect(w.row().runs).toEqual({ publisher: { attempt: 1, run: 2, try: 1 } });
    }),
  );

  it.effect("refused by the platform before it ran is not started; a thrown failure unknown", () =>
    Effect.gen(function* () {
      for (const answer of ["noInstance", "rateLimited"] as const) {
        const w = world();
        w.jobbox.answer = answer;
        expect(yield* w.port.start(startOf("jobbox")), answer).toEqual(JR.DidNot());
        expect(w.log, answer).not.toContain("jobbox timeout 90000");
      }
      const w = world();
      w.jobbox.fails.add("start");
      expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Unknown);
    }),
  );

  it.effect("failing at an intercept is unknown, and nothing is started", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.fails.add("intercept");
      expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Unknown);
      expect(w.log.some((l) => l.startsWith("jobbox start"))).toBe(false);
    }),
  );

  it.effect("failing at its timer is unknown, its container started", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.fails.add("timer");
      expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Unknown);
      expect(w.boxes.jobbox.c?.label).toBe("1/1");
    }),
  );

  it.effect("whose container does not read back as the run's is unknown", () =>
    Effect.gen(function* () {
      // Up unlabelled.
      const unlabelled = world();
      unlabelled.jobbox.unlabelled = true;
      expect(yield* unlabelled.port.start(startOf("jobbox"))).toEqual(JR.Unknown);
      expect(unlabelled.boxes.jobbox.c).toBe(null);
      // Another image come up in the box as its intercepts were registered: the start did nothing,
      // and what came up is destroyed there and then.
      const w = world(record("Running"), { shared: true });
      w.jobbox.holds.intercept = yield* holdOf();
      const hold = w.jobbox.holds.intercept;
      const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
      yield* Deferred.await(hold.asked);
      w.boxes.jobbox.c = { image: "publisher", label: "1/9" };
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(start)).toEqual(JR.Unknown);
      expect(w.boxes.jobbox.c).toBe(null);
      expect(w.log).not.toContain("jobbox timeout 90000");
    }),
  );

  it.effect(
    "of a record moved on, or of a container its phase does not run, asks nothing and did not happen",
    () =>
      Effect.gen(function* () {
        for (const [job, c] of [
          [null, startOf("jobbox")],
          [record("Running", 2), startOf("jobbox")],
          [record("Running", 1, 2), startOf("jobbox")],
          [record("Stopping"), startOf("jobbox")],
          [record("Running", 1, 1, { ending: { _tag: "Cancelled" } }), startOf("jobbox")],
          [record("Running"), startOf("publisher")],
          [record("Preparing"), startOf("jobbox")],
        ] as const) {
          const w = world(job);
          expect(yield* w.port.start(c), JSON.stringify(job?.phase ?? null)).toEqual(JR.DidNot());
          expect(w.log).toEqual([]);
        }
      }),
  );

  for (const shared of LAYOUTS)
    it.effect(
      `issued again of its container running registers its intercepts again and sets its timer, starting nothing, and destroying nothing (${named(shared)})`,
      () =>
        Effect.gen(function* () {
          const job = record("Preparing");
          const w = world(job, { shared });
          const c = startOf("publisher");
          yield* w.port.start(c);
          w.log.length = 0;
          expect(yield* w.port.start(c)).toEqual(JR.Did());
          expect(w.log).toEqual([
            ...(yield* intercepts("publisher", job, c)),
            "publisher timeout 90000",
          ]);
          // Not as the row has it, or destroyed: nothing refreshed, nothing destroyed.
          w.setRow({});
          w.log.length = 0;
          expect(yield* w.port.start(c)).toEqual(JR.Unknown);
          w.setRow({
            runs: { publisher: { attempt: 1, run: 1, try: 1 } },
            destroyed: { attempt: 1, run: 1 },
          });
          expect(yield* w.port.start(c)).toEqual(JR.Unknown);
          expect(w.log).toEqual([]);
          // Its timer failing: unknown.
          w.setRow({ runs: { publisher: { attempt: 1, run: 1, try: 1 } } });
          w.publisher.fails.add("timer");
          expect(yield* w.port.start(c)).toEqual(JR.Unknown);
          expect(w.boxes.publisher.c).toEqual({ image: "publisher", label: "1/1" });
          // The record moved on: nothing.
          w.publisher.fails.clear();
          w.s.job = record("Stopping");
          w.log.length = 0;
          expect(yield* w.port.start(c)).toEqual(JR.DidNot());
          expect(w.log).toEqual([]);
        }),
    );

  for (const shared of LAYOUTS)
    it.effect(
      `meeting a container not the run's, on either handle, destroys it and is unknown; tried again, it starts (${named(shared)})`,
      () =>
        Effect.gen(function* () {
          // The Publisher of run 1 left running as the record goes on to its JobBox's run 2.
          const w = world(record("Running", 1, 2), { shared });
          w.boxes.publisher.c = { image: "publisher", label: "1/1" };
          expect(yield* w.port.start(startOf("jobbox", 1, 2))).toEqual(JR.Unknown);
          // One container: the Publisher's image, seen from the JobBox's handle, is what it destroys.
          expect(w.log).toEqual([shared ? "jobbox destroy" : "publisher destroy"]);
          expect(w.boxes.publisher.c).toBe(null);
          w.log.length = 0;
          expect(yield* w.port.start(startOf("jobbox", 1, 2))).toEqual(JR.Did());
          expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "1/2" });
        }),
    );

  it.effect(
    "meeting a container not the run's as the record moves on to it: not destroyed, and did not happen",
    () =>
      Effect.gen(function* () {
        const w = world(record("Running", 1, 2));
        w.boxes.publisher.c = { image: "publisher", label: "1/3" };
        w.publisher.holds.running = yield* holdOf();
        const hold = w.publisher.holds.running;
        const start = yield* Effect.forkChild(w.port.start(startOf("jobbox", 1, 2)));
        yield* Deferred.await(hold.asked);
        w.s.job = record("Publishing", 1, 3);
        yield* Deferred.succeed(hold.go, undefined);
        expect(yield* Fiber.join(start)).toEqual(JR.DidNot());
        expect(w.log).toEqual([]);
        expect(w.boxes.publisher.c).toEqual({ image: "publisher", label: "1/3" });
      }),
  );

  it.effect(
    "meeting a container unlabelled, or of an earlier attempt, destroys it and is unknown",
    () =>
      Effect.gen(function* () {
        for (const left of [
          { image: "jobbox" as const, label: null },
          { image: "jobbox" as const, label: "1/1" },
        ]) {
          const w = world(record("Running", 2, 1));
          w.boxes.jobbox.c = left;
          expect(yield* w.port.start(startOf("jobbox", 2, 1)), JSON.stringify(left)).toEqual(
            JR.Unknown,
          );
          expect(w.log).toEqual(["jobbox destroy"]);
          expect(yield* w.port.start(startOf("jobbox", 2, 1))).toEqual(JR.Did());
        }
      }),
  );

  it.effect("one at a time: a second waits for the first, and finds its container running", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.holds.start = yield* holdOf();
      const hold = w.jobbox.holds.start;
      const first = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
      yield* Deferred.await(hold.asked);
      const second = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
      yield* Effect.yieldNow;
      // Nothing of the second's is asked while the first starts.
      const registered = (yield* intercepts("jobbox", record("Running"), startOf("jobbox"))).length;
      expect(w.log.filter((l) => l.includes(" intercept "))).toHaveLength(registered);
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(first)).toEqual(JR.Did());
      // The second, issued again of a container running as its run, refreshes it, starting none.
      expect(yield* Fiber.join(second)).toEqual(JR.Did());
      expect(w.log.filter((l) => l.includes(" intercept "))).toHaveLength(2 * registered);
      expect(w.log.filter((l) => l.startsWith("jobbox start"))).toHaveLength(1);
    }),
  );
});

describe("a run destroyed", () => {
  it.effect(
    "is never started, nor one before it, in its attempt or an earlier; a later one is",
    () =>
      Effect.gen(function* () {
        const w = world();
        expect(yield* w.port.destroy(1, 2)).toEqual(JR.Did());
        for (const run of [1, 2]) {
          w.s.job = record("Running", 1, run);
          expect(yield* w.port.start(startOf("jobbox", 1, run))).toEqual(JR.DidNot());
        }
        expect(w.log).toEqual([]);
        // An earlier run destroyed after does not undo the later one.
        expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
        w.s.job = record("Running", 1, 2);
        expect(yield* w.port.start(startOf("jobbox", 1, 2))).toEqual(JR.DidNot());
        w.s.job = record("Running", 1, 3);
        expect(yield* w.port.start(startOf("jobbox", 1, 3))).toEqual(JR.Did());
      }),
  );

  it.effect(
    "in a later attempt: no run of an earlier attempt is started, whatever its number",
    () =>
      Effect.gen(function* () {
        const w = world();
        expect(yield* w.port.destroy(2, 1)).toEqual(JR.Did());
        w.s.job = record("Running", 1, 5);
        expect(yield* w.port.start(startOf("jobbox", 1, 5))).toEqual(JR.DidNot());
        w.s.job = record("Running", 2, 2);
        expect(yield* w.port.start(startOf("jobbox", 2, 2))).toEqual(JR.Did());
      }),
  );

  it.effect("with every run of its attempt: none started, and a destroy after keeps that", () =>
    Effect.gen(function* () {
      const w = world(record("Running", 1, 7));
      expect(yield* w.port.destroyAttempt(1)).toEqual(JR.Did());
      // Two destroys at once never move what is destroyed back.
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      expect(yield* w.port.start(startOf("jobbox", 1, 7))).toEqual(JR.DidNot());
      expect(w.log).toEqual([]);
      w.s.job = record("Running", 2, 1);
      expect(yield* w.port.start(startOf("jobbox", 2, 1))).toEqual(JR.Did());
    }),
  );

  for (const shared of LAYOUTS)
    it.effect(
      `destroys a container labelled as it, and no other run's, even its own handle's earlier run (${named(shared)})`,
      () =>
        Effect.gen(function* () {
          // The Publisher's run 1 ran and ended; the JobBox's run 2 runs now.
          const w = world(record("Preparing"), { shared });
          expect(yield* w.port.start(startOf("publisher", 1, 1))).toEqual(JR.Did());
          w.boxes.publisher.c = null;
          w.s.job = record("Running", 1, 2);
          expect(yield* w.port.start(startOf("jobbox", 1, 2))).toEqual(JR.Did());
          w.log.length = 0;
          expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
          expect(yield* w.port.destroyAttempt(2)).toEqual(JR.Did());
          expect(w.log).toEqual([]);
          expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "1/2" });
          expect(yield* w.port.destroy(1, 2)).toEqual(JR.Did());
          expect(w.log).toEqual(["jobbox destroy"]);
          expect(w.boxes.jobbox.c).toBe(null);
        }),
    );

  it.effect("with its attempt: every container labelled as one of its runs", () =>
    Effect.gen(function* () {
      const w = world();
      w.boxes.jobbox.c = { image: "jobbox", label: "1/2" };
      w.boxes.publisher.c = { image: "publisher", label: "1/1" };
      expect(yield* w.port.destroyAttempt(1)).toEqual(JR.Did());
      expect([...w.log].sort()).toEqual(["jobbox destroy", "publisher destroy"]);
      expect([w.boxes.jobbox.c, w.boxes.publisher.c]).toEqual([null, null]);
    }),
  );

  it.effect("written destroyed before its container is asked, though that ask fails", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.port.start(startOf("jobbox"));
      w.jobbox.fails.add("destroy");
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Unknown);
      expect(w.row().destroyed).toEqual({ attempt: 1, run: 1 });
    }),
  );

  it.effect(
    "the row unwritable: its attempt's destroy takes every container, a run's only its own; unknown",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.boxes.jobbox.c = { image: "jobbox", label: "1/1" };
        w.boxes.publisher.c = { image: "publisher", label: "2/1" };
        w.s.rowFails = true;
        expect(yield* w.port.destroy(1, 1)).toEqual(JR.Unknown);
        expect(w.log).toEqual(["jobbox destroy"]);
        expect(yield* w.port.destroyAttempt(1)).toEqual(JR.Unknown);
        expect([...w.log].sort()).toEqual([
          "jobbox destroy",
          "jobbox destroy",
          "publisher destroy",
        ]);
      }),
  );
});

describe("a destroy and a start at once", () => {
  it.effect("a destroy landing as the start reads the box: the start does not happen", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.holds.running = yield* holdOf();
      const hold = w.jobbox.holds.running;
      const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
      yield* Deferred.await(hold.asked);
      expect(yield* w.port.destroyAttempt(1)).toEqual(JR.Did());
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(start)).toEqual(JR.DidNot());
      expect(w.log.some((l) => l.includes("start"))).toBe(false);
      expect(w.row().destroyed).toEqual({ attempt: 1, run: Number.MAX_SAFE_INTEGER });
    }),
  );

  it.effect("a destroy landing as its intercepts are registered: nothing is started", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.holds.intercept = yield* holdOf();
      const hold = w.jobbox.holds.intercept;
      const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
      yield* Deferred.await(hold.asked);
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(start)).toEqual(JR.DidNot());
      expect(w.log.some((l) => l.startsWith("jobbox start"))).toBe(false);
      expect(w.boxes.jobbox.c).toBe(null);
    }),
  );

  it.effect("a destroy landing while the start starts it: what it started is destroyed", () =>
    Effect.gen(function* () {
      for (const timerFails of [false, true]) {
        const w = world();
        w.jobbox.holds.start = yield* holdOf();
        const hold = w.jobbox.holds.start;
        if (timerFails) w.jobbox.fails.add("timer");
        const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
        yield* Deferred.await(hold.asked);
        // Not kept waiting behind the start.
        expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
        yield* Deferred.succeed(hold.go, undefined);
        expect(yield* Fiber.join(start), `${timerFails}`).toEqual(JR.DidNot());
        expect(w.boxes.jobbox.c, `${timerFails}`).toBe(null);
        expect(
          w.log.filter((l) => l === "jobbox destroy"),
          `${timerFails}`,
        ).toHaveLength(1);
      }
    }),
  );

  it.effect("a destroy landing as its timer is set: what it started is destroyed", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.holds.timer = yield* holdOf();
      const hold = w.jobbox.holds.timer;
      const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
      yield* Deferred.await(hold.asked);
      // The destroy finds its container, and destroys it; the start, after its timer, again.
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      w.boxes.jobbox.c = { image: "jobbox", label: "1/1" };
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(start)).toEqual(JR.DidNot());
      expect(w.boxes.jobbox.c).toBe(null);
    }),
  );

  for (const [shared, held, lag] of [
    [true, "publisher", false],
    [true, "jobbox", true],
    [false, "jobbox", true],
  ] as const)
    it.effect(
      `a late destroy of an earlier attempt, the next attempt's container read as no run's, leaves it (${named(shared)}${lag ? ", its label lagging" : ""})`,
      () =>
        Effect.gen(function* () {
          // The row has attempt 1's JobBox as the last started; its container has ended.
          const w = world(record("Running"), { shared });
          expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Did());
          w.boxes.jobbox.c = null;
          // The late destroy, held as it reads the container through one of its views.
          w[held].holds.running = yield* holdOf();
          const hold = w[held].holds.running as Hold;
          const late = yield* Effect.forkChild(w.port.destroyAttempt(1));
          yield* Deferred.await(hold.asked);
          w.s.job = record("Running", 2, 1);
          expect(yield* w.port.start(startOf("jobbox", 2, 1))).toEqual(JR.Did());
          if (lag) w.jobbox.seen.push(CP.OTHER);
          w.log.length = 0;
          yield* Deferred.succeed(hold.go, undefined);
          expect(yield* Fiber.join(late)).toEqual(JR.Did());
          expect(w.log).toEqual([]);
          expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "2/1" });
        }),
    );

  it.effect(
    "a destroy landing as the start reads its container back: destroyed before its timer is set",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.jobbox.holds.start = yield* holdOf();
        const started = w.jobbox.holds.start;
        const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
        yield* Deferred.await(started.asked);
        w.jobbox.holds.running = yield* holdOf();
        const back = w.jobbox.holds.running;
        yield* Deferred.succeed(started.go, undefined);
        yield* Deferred.await(back.asked);
        // The destroy writes the run destroyed, and is held at the container's destroy.
        w.jobbox.holds.destroy = yield* holdOf();
        const destroying = w.jobbox.holds.destroy;
        const destroy = yield* Effect.forkChild(w.port.destroy(1, 1));
        yield* Deferred.await(destroying.asked);
        yield* Deferred.succeed(back.go, undefined);
        expect(yield* Fiber.join(start)).toEqual(JR.DidNot());
        expect(w.log.some((l) => l.includes("timeout"))).toBe(false);
        yield* Deferred.succeed(destroying.go, undefined);
        expect(yield* Fiber.join(destroy)).toEqual(JR.Did());
        expect(w.boxes.jobbox.c).toBe(null);
      }),
  );

  it.effect(
    "a late destroy of an earlier attempt, overlapping the next attempt's start, leaves that run's container",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.port.start(startOf("jobbox"));
        // Attempt 1's container has ended; its destroy is late, held as it reads the box.
        w.boxes.jobbox.c = null;
        w.jobbox.holds.running = yield* holdOf();
        const hold = w.jobbox.holds.running;
        const late = yield* Effect.forkChild(w.port.destroyAttempt(1));
        yield* Deferred.await(hold.asked);
        // Attempt 2 starts meanwhile.
        w.s.job = record("Running", 2, 1);
        expect(yield* w.port.start(startOf("jobbox", 2, 1))).toEqual(JR.Did());
        yield* Deferred.succeed(hold.go, undefined);
        expect(yield* Fiber.join(late)).toEqual(JR.Did());
        expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "2/1" });
        expect(yield* w.port.status(2, 1)).toEqual(JR.Did(true));
      }),
  );
});

describe("a refusal the platform reports after a start", () => {
  it.effect("marks that try of the run, and only that one", () =>
    Effect.gen(function* () {
      const w = world();
      // Try 1 fails as it is asked; try 2 starts it.
      w.jobbox.fails.add("start");
      expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Unknown);
      w.jobbox.fails.delete("start");
      expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Did());
      expect(w.row().runs?.jobbox).toEqual({ attempt: 1, run: 1, try: 2 });
      // Try 1's refusal, late: nothing changes, and the run is running.
      yield* (w.jobbox.refused[0] as () => Effect.Effect<void>)();
      expect(w.row().runs?.jobbox).toEqual({ attempt: 1, run: 1, try: 2 });
      expect(yield* w.port.status(1, 1)).toEqual(JR.Did(true));
      // Try 2's own: marked; still, status asks the container, which runs.
      yield* (w.jobbox.refused[1] as () => Effect.Effect<void>)();
      expect(w.row().runs?.jobbox).toEqual({ attempt: 1, run: 1, try: 2, refused: true });
      expect(yield* w.port.status(1, 1)).toEqual(JR.Did(true));
    }),
  );

  it.effect("telling the runner, keeps whatever befalls it to itself, a defect included", () =>
    Effect.gen(function* () {
      const w = world();
      const port = CP.make({ ...w.deps, refused: () => Effect.die("the runner broke") });
      expect(yield* port.start(startOf("jobbox"))).toEqual(JR.Did());
      const told = yield* Effect.exit((w.jobbox.refused[0] as () => Effect.Effect<void>)());
      expect(told._tag).toBe("Success");
      // The try is marked all the same.
      expect(w.row().runs?.jobbox?.refused).toBe(true);
    }),
  );

  it.effect("tells the runner once, for its own try alone", () =>
    Effect.gen(function* () {
      const w = world();
      const told: Array<string> = [];
      const port = CP.make({
        ...w.deps,
        refused: (run) =>
          Effect.sync(() => {
            told.push(`${run.attempt}/${run.run}`);
          }),
      });
      w.jobbox.fails.add("start");
      expect(yield* port.start(startOf("jobbox"))).toEqual(JR.Unknown);
      w.jobbox.fails.delete("start");
      expect(yield* port.start(startOf("jobbox"))).toEqual(JR.Did());
      // Try 1's, late: not this try's; nothing told.
      yield* (w.jobbox.refused[0] as () => Effect.Effect<void>)();
      expect(told).toEqual([]);
      // Try 2's own: told, once however often the platform says it.
      yield* (w.jobbox.refused[1] as () => Effect.Effect<void>)();
      yield* (w.jobbox.refused[1] as () => Effect.Effect<void>)();
      expect(told).toEqual(["1/1"]);
    }),
  );

  it.effect("of an earlier run, after a later run took the handle, changes nothing", () =>
    Effect.gen(function* () {
      const w = world();
      expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Did());
      w.boxes.jobbox.c = null;
      w.s.job = record("Running", 1, 2);
      expect(yield* w.port.start(startOf("jobbox", 1, 2))).toEqual(JR.Did());
      yield* (w.jobbox.refused[0] as () => Effect.Effect<void>)();
      expect(w.row().runs?.jobbox).toEqual({ attempt: 1, run: 2, try: 1 });
    }),
  );
});

describe("a run's stop and status", () => {
  for (const shared of LAYOUTS)
    it.effect(
      `signal and read the run's labelled container alone, and give a running one its timer (${named(shared)})`,
      () =>
        Effect.gen(function* () {
          const w = world(record("Preparing"), { shared });
          yield* w.port.start(startOf("publisher", 1, 1));
          w.log.length = 0;
          expect(yield* w.port.status(1, 2, 5_000)).toEqual(JR.Did(false));
          expect(yield* w.port.stop(1, 2)).toEqual(JR.Did());
          expect(w.log).toEqual([]);
          expect(yield* w.port.status(1, 1)).toEqual(JR.Did(true));
          expect(yield* w.port.status(1, 1, 5_000)).toEqual(JR.Did(true));
          expect(w.log).toEqual(["publisher timeout 5000"]);
          expect(yield* w.port.stop(1, 1)).toEqual(JR.Did());
          expect(w.log).toEqual(["publisher timeout 5000", "publisher signal 15"]);
          // Another run's container: neither read as the run's, nor signalled.
          w.boxes.publisher.c = { image: "publisher", label: "1/9" };
          w.log.length = 0;
          expect(yield* w.port.status(1, 1, 5_000)).toEqual(JR.Did(false));
          expect(yield* w.port.stop(1, 1)).toEqual(JR.Did());
          expect(w.log).toEqual([]);
        }),
    );

  it.effect("are unknown when the platform fails them, at the read or at the timer", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.port.start(startOf("jobbox"));
      w.jobbox.fails.add("timer");
      expect(yield* w.port.status(1, 1, 5_000)).toEqual(JR.Unknown);
      w.jobbox.fails.add("running");
      expect(yield* w.port.status(1, 1)).toEqual(JR.Unknown);
      expect(yield* w.port.stop(1, 1)).toEqual(JR.Unknown);
    }),
  );
});

describe("the port's own exclusion", () => {
  it.effect("runs an effect never beside a start", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.holds.start = yield* holdOf();
      const hold = w.jobbox.holds.start;
      const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
      yield* Deferred.await(hold.asked);
      let ran = false;
      const other = yield* Effect.forkChild(
        w.port.exclusive(
          Effect.sync(() => {
            ran = true;
          }),
        ),
      );
      yield* Effect.yieldNow;
      expect(ran).toBe(false);
      yield* Deferred.succeed(hold.go, undefined);
      yield* Fiber.join(start);
      yield* Fiber.join(other);
      expect(ran).toBe(true);
    }),
  );
});

describe("the port's own exclusion, beside a start in flight", () => {
  it.live(
    "waits while a start that will not yield is in flight, given up on at its bound; runs once it ends",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.jobbox.stubborn = true;
        w.jobbox.holds.start = yield* holdOf();
        const hold = w.jobbox.holds.start;
        expect((yield* Effect.timeoutOption(w.port.start(startOf("jobbox")), 20))._tag).toBe(
          "None",
        );
        let ran = false;
        const mark = Effect.sync(() => {
          ran = true;
        });
        // The wake's bound fires while it waits: it never runs beside the flight.
        expect((yield* Effect.timeoutOption(w.port.exclusive(mark), 20))._tag).toBe("None");
        expect(ran).toBe(false);
        const waiting = yield* Effect.forkChild(w.port.exclusive(mark));
        yield* Effect.sleep(10);
        expect(ran).toBe(false);
        yield* Deferred.succeed(hold.go, undefined);
        yield* Fiber.join(waiting);
        expect(ran).toBe(true);
        expect(w.jobbox.starting).toBe(0);
      }),
  );
});

describe("every container tried, whatever the one before it did", () => {
  it.effect("a stop whose first signal dies still signals the other; unknown", () =>
    Effect.gen(function* () {
      const w = world();
      w.boxes.jobbox.c = { image: "jobbox", label: "1/1" };
      w.boxes.publisher.c = { image: "publisher", label: "1/1" };
      const real = w.deps.handles.jobbox;
      const port = CP.make({
        ...w.deps,
        handles: { ...w.deps.handles, jobbox: { ...real, signal: () => Effect.die("boom") } },
      });
      expect(yield* port.stop(1, 1)).toEqual(JR.Unknown);
      expect(w.log).toEqual(["publisher signal 15"]);
    }),
  );

  it.effect("a start whose first leftover's destroy dies still destroys the other; unknown", () =>
    Effect.gen(function* () {
      const w = world(record("Running", 2, 1));
      w.boxes.jobbox.c = { image: "jobbox", label: "1/1" };
      w.boxes.publisher.c = { image: "publisher", label: "1/1" };
      const real = w.deps.handles.jobbox;
      const port = CP.make({
        ...w.deps,
        handles: { ...w.deps.handles, jobbox: { ...real, destroy: Effect.die("boom") } },
      });
      expect(yield* port.start(startOf("jobbox", 2, 1))).toEqual(JR.Unknown);
      expect(w.log).toEqual(["publisher destroy"]);
      expect(w.boxes.publisher.c).toBe(null);
    }),
  );
});

describe("a start in flight", () => {
  /** The caller's bound, as the runner's. */
  const BOUND = 20;
  /** Time for a start's own fiber to end, once its platform start is let go. */
  const settle = Effect.sleep(10);
  const given = <A, E>(e: Effect.Effect<A, E>) =>
    Effect.map(Effect.timeoutOption(e, BOUND), (o) => (o._tag === "Some" ? o.value : "gave up"));

  it.live("given up on by its caller, is interrupted, and the next start goes on", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.holds.start = yield* holdOf();
      expect(yield* given(w.port.start(startOf("jobbox")))).toBe("gave up");
      expect(w.jobbox.starting).toBe(0);
      w.s.job = record("Running", 2, 1);
      expect(yield* given(w.port.start(startOf("jobbox", 2, 1)))).toEqual(JR.Did());
      expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "2/1" });
    }),
  );

  it.live(
    "that will not yield stays in flight: every start beside it registers nothing and is unknown, and none piles up",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.jobbox.stubborn = true;
        w.jobbox.holds.start = yield* holdOf();
        const hold = w.jobbox.holds.start;
        expect(yield* given(w.port.start(startOf("jobbox")))).toBe("gave up");
        const registered = w.log.length;
        for (let i = 0; i < 4; i++)
          expect(yield* given(w.port.start(startOf("jobbox")))).toEqual(JR.Unknown);
        expect(w.log).toHaveLength(registered);
        expect(w.jobbox.starting).toBe(1);
        expect(w.jobbox.refused).toHaveLength(1);
        // It ends, its run still the record's: it is left running, and issued again it is set.
        yield* Deferred.succeed(hold.go, undefined);
        yield* settle;
        expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "1/1" });
        expect(yield* given(w.port.start(startOf("jobbox")))).toEqual(JR.Did());
        expect(w.log.at(-1)).toBe("jobbox timeout 90000");
        expect(w.log.filter((l) => l.startsWith("jobbox start"))).toHaveLength(1);
      }),
  );

  it.live("ending after its run is destroyed: its own fiber destroys what it started", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.stubborn = true;
      w.jobbox.holds.start = yield* holdOf();
      const hold = w.jobbox.holds.start;
      expect(yield* given(w.port.start(startOf("jobbox")))).toBe("gave up");
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      expect(yield* w.port.status(1, 1)).toEqual(JR.Did(false));
      yield* Deferred.succeed(hold.go, undefined);
      yield* settle;
      expect(w.log.slice(-2)).toEqual(["jobbox start 1/1", "jobbox destroy"]);
      expect(w.boxes.jobbox.c).toBe(null);
      expect(w.jobbox.starting).toBe(0);
    }),
  );

  it.live("ending as another run's container came up: that one is never its to destroy", () =>
    Effect.gen(function* () {
      const w = world(record("Running"), { shared: true });
      w.jobbox.stubborn = true;
      w.jobbox.holds.start = yield* holdOf();
      const hold = w.jobbox.holds.start;
      expect(yield* given(w.port.start(startOf("jobbox")))).toBe("gave up");
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      w.boxes.jobbox.c = { image: "publisher", label: "1/9" };
      yield* Deferred.succeed(hold.go, undefined);
      yield* settle;
      expect(w.log).not.toContain("jobbox destroy");
      expect(w.boxes.jobbox.c).toEqual({ image: "publisher", label: "1/9" });
    }),
  );

  it.live(
    "ending after the record moved on, on one container: the Publisher's start beside it registers nothing; what it started is destroyed, and the Publisher then starts",
    () =>
      Effect.gen(function* () {
        const w = world(record("Running", 1, 2), { shared: true });
        w.jobbox.stubborn = true;
        w.jobbox.holds.start = yield* holdOf();
        const hold = w.jobbox.holds.start;
        expect(yield* given(w.port.start(startOf("jobbox", 1, 2)))).toBe("gave up");
        const job = record("Publishing", 1, 3);
        w.s.job = job;
        const publish = startOf("publisher", 1, 3);
        expect(yield* given(w.port.start(publish))).toEqual(JR.Unknown);
        expect(w.log.some((l) => l.startsWith("publisher"))).toBe(false);
        yield* Deferred.succeed(hold.go, undefined);
        yield* settle;
        expect(w.log.slice(-2)).toEqual(["jobbox start 1/2", "jobbox destroy"]);
        expect(w.boxes.jobbox.c).toBe(null);
        w.log.length = 0;
        expect(yield* given(w.port.start(publish))).toEqual(JR.Did());
        expect(w.log).toEqual([
          ...(yield* intercepts("publisher", job, publish)),
          "publisher start 1/3",
          "publisher timeout 90000",
        ]);
        expect(w.boxes.publisher.c).toEqual({ image: "publisher", label: "1/3" });
      }),
  );
});

describe("a start in flight, at its edges", () => {
  it.live("interrupted before its platform start's first turn: nothing is left in flight", () =>
    Effect.gen(function* () {
      const w = world();
      let gets = 0;
      let first: Fiber.Fiber<unknown, unknown> | undefined;
      // The caller interrupted as it reads the row just before the platform's start.
      const port = CP.make({
        ...w.deps,
        row: {
          ...w.deps.row,
          get: Effect.suspend(() => {
            gets += 1;
            if (gets === 1)
              queueMicrotask(() => {
                first?.interruptUnsafe();
              });
            return w.deps.row.get;
          }),
        },
      });
      first = yield* Effect.forkChild(port.start(startOf("jobbox")));
      yield* Fiber.await(first);
      yield* Effect.sleep(10);
      expect(yield* port.start(startOf("jobbox"))).toEqual(JR.Did());
      expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "1/1" });
    }),
  );

  for (const stubborn of [false, true])
    it.live(
      `ending unlabelled after its run is destroyed: what it started is destroyed (${stubborn ? "its caller gone" : "its caller waiting"})`,
      () =>
        Effect.gen(function* () {
          const w = world();
          w.jobbox.unlabelled = true;
          w.jobbox.stubborn = stubborn;
          w.jobbox.holds.start = yield* holdOf();
          const hold = w.jobbox.holds.start;
          const start = yield* Effect.forkChild(
            Effect.timeoutOption(w.port.start(startOf("jobbox")), stubborn ? 20 : 5_000),
          );
          yield* Deferred.await(hold.asked);
          if (stubborn) yield* Effect.sleep(30);
          expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
          yield* Deferred.succeed(hold.go, undefined);
          const answered = yield* Fiber.join(start);
          if (!stubborn) expect(answered).toEqual(Option.some(JR.DidNot()));
          yield* Effect.sleep(10);
          expect(w.boxes.jobbox.c).toBe(null);
          expect(w.log.at(-1)).toBe("jobbox destroy");
        }),
    );

  it.live("ending as a container runs with a label that names no run: destroyed by it", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.holds.start = yield* holdOf();
      const hold = w.jobbox.holds.start;
      const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
      yield* Deferred.await(hold.asked);
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      w.boxes.jobbox.c = { image: "jobbox", label: "garbage" };
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(start)).toEqual(JR.DidNot());
      expect(w.boxes.jobbox.c).toBe(null);
    }),
  );

  it.live("ending as another run's container runs: never destroyed by it", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobbox.holds.start = yield* holdOf();
      const hold = w.jobbox.holds.start;
      const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
      yield* Deferred.await(hold.asked);
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      w.boxes.jobbox.c = { image: "jobbox", label: "1/9" };
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(start)).toEqual(JR.DidNot());
      expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "1/9" });
    }),
  );
});

describe("the platform as it is", () => {
  it.effect(
    "an inspect that briefly reads the run's new container as not ours: destroyed, unknown, and the next try starts it",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.jobbox.holds.start = yield* holdOf();
        const hold = w.jobbox.holds.start;
        const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
        yield* Deferred.await(hold.asked);
        w.jobbox.seen.push(CP.OTHER);
        yield* Deferred.succeed(hold.go, undefined);
        expect(yield* Fiber.join(start)).toEqual(JR.Unknown);
        expect(w.boxes.jobbox.c).toBe(null);
        expect(w.log).not.toContain("jobbox timeout 90000");
        expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Did());
        expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "1/1" });
      }),
  );

  it.effect(
    "an inspect that briefly reads nothing as the run's container runs: unknown, and issued again it is set",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.jobbox.holds.start = yield* holdOf();
        const hold = w.jobbox.holds.start;
        const start = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
        yield* Deferred.await(hold.asked);
        w.jobbox.seen.push(CP.NONE);
        yield* Deferred.succeed(hold.go, undefined);
        expect(yield* Fiber.join(start)).toEqual(JR.Unknown);
        expect(w.log).not.toContain("jobbox timeout 90000");
        expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Did());
        expect(w.log.at(-1)).toBe("jobbox timeout 90000");
        expect(w.log.filter((l) => l.startsWith("jobbox start"))).toHaveLength(1);
      }),
  );

  it.effect(
    "a start that returned, then failed through the platform's monitor: marked refused, not running, and started anew",
    () =>
      Effect.gen(function* () {
        const w = world();
        expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Did());
        // The monitor: the container is gone, and the refusal reported.
        w.boxes.jobbox.c = null;
        yield* (w.jobbox.refused[0] as () => Effect.Effect<void>)();
        expect(w.row().runs?.jobbox).toEqual({ attempt: 1, run: 1, try: 1, refused: true });
        expect(yield* w.port.status(1, 1)).toEqual(JR.Did(false));
        expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Did());
        expect(w.row().runs?.jobbox).toEqual({ attempt: 1, run: 1, try: 2 });
        expect(w.log.filter((l) => l.startsWith("jobbox start"))).toHaveLength(2);
      }),
  );
});

describe("a container running as the run", () => {
  for (const shared of LAYOUTS)
    it.effect(
      `is never a leftover, as its label shows only after the first read (${named(shared)})`,
      () =>
        Effect.gen(function* () {
          // The first read, then the first and the second of the leftovers' reads, see it unlabelled.
          for (const brief of [1, 2]) {
            const w = world(record("Running"), { shared });
            w.boxes.jobbox.c = { image: "jobbox", label: "1/1" };
            w.setRow({ runs: { jobbox: { attempt: 1, run: 1, try: 1 } } });
            for (let i = 0; i < brief; i++) w.jobbox.seen.push(CP.OTHER);
            expect(yield* w.port.start(startOf("jobbox")), `${brief}`).toEqual(JR.Unknown);
            expect(w.log, `${brief}`).toEqual([]);
            expect(w.boxes.jobbox.c, `${brief}`).toEqual({ image: "jobbox", label: "1/1" });
            expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Did());
          }
        }),
    );

  it.effect("issued again, destroyed as its intercepts are registered: no timer, unknown", () =>
    Effect.gen(function* () {
      const w = world();
      expect(yield* w.port.start(startOf("jobbox"))).toEqual(JR.Did());
      w.jobbox.holds.intercept = yield* holdOf();
      const hold = w.jobbox.holds.intercept;
      const again = yield* Effect.forkChild(w.port.start(startOf("jobbox")));
      yield* Deferred.await(hold.asked);
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      w.log.length = 0;
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(again)).toEqual(JR.Unknown);
      expect(w.log.some((l) => l.includes("timeout"))).toBe(false);
    }),
  );
});

describe("a destroy of a container running with no run's label", () => {
  const unlabelled = { image: "jobbox" as const, label: null };

  for (const label of [null, "garbage"])
    it.effect(
      `takes it when the row has the run, or its attempt, as the last started on it (${label})`,
      () =>
        Effect.gen(function* () {
          for (const destroy of ["run", "attempt"] as const) {
            const w = world();
            w.setRow({ runs: { jobbox: { attempt: 1, run: 1, try: 1 } } });
            w.boxes.jobbox.c = { image: "jobbox", label };
            const answer =
              destroy === "run" ? yield* w.port.destroy(1, 1) : yield* w.port.destroyAttempt(1);
            expect(answer, destroy).toEqual(JR.Did());
            expect(w.boxes.jobbox.c, destroy).toBe(null);
          }
        }),
    );

  it.effect("spares it when the row has another run as the last started on it", () =>
    Effect.gen(function* () {
      const w = world();
      w.setRow({ runs: { jobbox: { attempt: 1, run: 2, try: 1 } } });
      w.boxes.jobbox.c = unlabelled;
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      expect(yield* w.port.destroyAttempt(2)).toEqual(JR.Did());
      expect(w.boxes.jobbox.c).toEqual(unlabelled);
      // On one container, the later of its two handles' runs is the last started on it.
      const s = world(record("Running"), { shared: true });
      s.setRow({
        runs: {
          jobbox: { attempt: 1, run: 1, try: 1 },
          publisher: { attempt: 1, run: 2, try: 1 },
        },
      });
      s.boxes.jobbox.c = unlabelled;
      expect(yield* s.port.destroy(1, 1)).toEqual(JR.Did());
      expect(s.boxes.jobbox.c).toEqual(unlabelled);
      expect(yield* s.port.destroy(1, 2)).toEqual(JR.Did());
      expect(s.boxes.jobbox.c).toBe(null);
    }),
  );

  it.effect("never takes one labelled as another run, whatever the row has", () =>
    Effect.gen(function* () {
      const w = world();
      w.setRow({ runs: { jobbox: { attempt: 1, run: 1, try: 1 } } });
      w.boxes.jobbox.c = { image: "jobbox", label: "1/9" };
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      expect(w.boxes.jobbox.c).toEqual({ image: "jobbox", label: "1/9" });
    }),
  );
});

describe("a destroy that fails at one container", () => {
  for (const step of ["running", "destroy"] as const)
    it.effect(`tries every other, and is unknown (${step})`, () =>
      Effect.gen(function* () {
        const w = world();
        w.boxes.jobbox.c = { image: "jobbox", label: "1/1" };
        w.boxes.publisher.c = { image: "publisher", label: "1/2" };
        w.jobbox.fails.add(step);
        expect(yield* w.port.destroyAttempt(1)).toEqual(JR.Unknown);
        expect(w.log).toContain("publisher destroy");
        expect(w.boxes.publisher.c).toBe(null);
      }),
    );
});
