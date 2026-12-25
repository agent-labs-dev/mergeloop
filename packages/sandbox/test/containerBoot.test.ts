// The box as the runner's object wakes, over a fake handle for each image over container boxes as
// the platform's are (one shared by both handles, or one each), and a record the runner itself
// made: a live run's container, running labelled as that run, has its intercepts registered again,
// with the props a start of that run registers, and its timer set again. It runs one at a time
// with the port's starts, and reads the record and the row again after each wait: anything else is
// left alone, and no container is ever started.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import * as CB from "../src/containerBoot.ts";
import * as CP from "../src/containerPorts.ts";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { harness, requestOf } from "../src/testing.ts";

type Step = "running" | "intercept" | "timer";

interface Box {
  c: { image: R.Container; label: string | null } | null;
}

interface Hold {
  asked: Deferred.Deferred<void>;
  go: Deferred.Deferred<void>;
}

const holdOf = () =>
  Effect.gen(function* () {
    return { asked: yield* Deferred.make<void>(), go: yield* Deferred.make<void>() } as Hold;
  });

/** A fake image's handle over `box`: its calls logged, as `<image> <call>`. */
const fakeHandle = (
  image: R.Container,
  container: string,
  box: Box,
  log: Array<string>,
  intercepted: Map<string, Record<string, unknown>>,
) => {
  const s = { fails: new Set<Step>(), holds: {} as Partial<Record<Step, Hold>> };
  const held = (step: Step) =>
    Effect.gen(function* () {
      const hold = s.holds[step];
      if (hold === undefined) return;
      delete s.holds[step];
      yield* Deferred.succeed(hold.asked, undefined);
      yield* Deferred.await(hold.go);
    });
  const failing = (step: Step) =>
    s.fails.has(step) ? Effect.fail(new Error("the platform failed")) : Effect.void;
  const handle: CP.Handle = {
    container,
    running: Effect.gen(function* () {
      yield* held("running");
      yield* failing("running");
      const c = box.c;
      if (c === null) return CP.NONE;
      if (c.image !== image || c.label === null) return CP.OTHER;
      return CP.runningAs(c.label);
    }),
    start: (label) =>
      Effect.sync(() => {
        log.push(`${image} start ${label}`);
        if (box.c === null) box.c = { image, label };
        return "started" as const;
      }),
    signal: (signo) => Effect.sync(() => log.push(`${image} signal ${signo}`)),
    destroy: Effect.sync(() => {
      log.push(`${image} destroy`);
      box.c = null;
    }),
    setInactivityTimeout: (ms) =>
      Effect.gen(function* () {
        yield* held("timer");
        log.push(`${image} timeout ${ms}`);
        yield* failing("timer");
      }),
    intercept: (r) =>
      Effect.gen(function* () {
        yield* held("intercept");
        log.push(
          `${image} intercept ${r.scheme}//${r.host} ${JSON.stringify(r.props, Object.keys(r.props).sort())}`,
        );
        yield* failing("intercept");
        intercepted.set(r.host, r.props as unknown as Record<string, unknown>);
      }),
  };
  return { s, handle };
};

/**
 * A record the runner made for `task`, its box's first run started through the port; the box's
 * handles (over one box, or one each) and row.
 */
const woke = (task: "review" | "rebase", o: { shared?: boolean } = {}) =>
  Effect.gen(function* () {
    const h = harness();
    const runner = yield* JR.make(h.storage, h.alarm, h.ports);
    yield* runner.start(requestOf(task));
    yield* runner.settled;
    const log: Array<string> = [];
    const intercepted = new Map<string, Record<string, unknown>>();
    const boxes = { jobbox: { c: null } as Box, publisher: { c: null } as Box };
    if (o.shared === true) boxes.publisher = boxes.jobbox;
    const id = (k: R.Container) => (o.shared === true ? "box" : `box-${k}`);
    const jobbox = fakeHandle("jobbox", id("jobbox"), boxes.jobbox, log, intercepted);
    const publisher = fakeHandle("publisher", id("publisher"), boxes.publisher, log, intercepted);
    let row: CP.Row = {};
    const deps: CP.Deps = {
      handles: { jobbox: jobbox.handle, publisher: publisher.handle },
      job: Effect.sync(() => h.s.job),
      row: {
        get: Effect.sync(() => row),
        update: (f) =>
          Effect.sync(() => {
            const [next, answer] = f(row);
            row = next;
            return answer;
          }),
      },
    };
    const port = CP.make(deps);
    const job = h.s.job as R.Job;
    const phase = job.phase as Extract<R.Phase, { run: number }>;
    const start = {
      _tag: "StartContainer",
      attempt: job.attempt,
      run: phase.run,
      container: R.CONTAINER[phase._tag as "Preparing" | "Running" | "Publishing"],
      inactivityTimeoutMs: R.JOB_CEILING_MS,
    } as const;
    expect(yield* port.start(start)).toEqual(JR.Did());
    return {
      h,
      runner,
      deps,
      port,
      log,
      intercepted,
      boxes,
      start,
      handles: { jobbox: jobbox.s, publisher: publisher.s },
      wake: CB.woken(deps, port),
      wakeWithin: (bound: number) => CB.woken(deps, port, bound),
      setRow: (r: CP.Row) => {
        row = r;
      },
    };
  });

describe("the box as the object wakes", () => {
  for (const [task, container] of [
    ["review", "jobbox"],
    ["rebase", "publisher"],
  ] as const)
    it.effect(
      `registers a running ${container}'s intercepts again, with the props its start registered, and sets its timer`,
      () =>
        Effect.gen(function* () {
          const w = yield* woke(task);
          expect(w.start.container).toBe(container);
          // What the start registered is the comparison.
          const atStart = w.log.filter((l) => l.includes(" intercept "));
          expect(atStart.length).toBeGreaterThan(0);
          w.log.length = 0;
          expect(yield* w.wake).toEqual(JR.Did(true));
          expect(w.log).toEqual([...atStart, `${container} timeout ${R.JOB_CEILING_MS}`]);
        }),
    );

  it.effect("registers a publishing Publisher's again, with a publishing Publisher's props", () =>
    Effect.gen(function* () {
      const w = yield* woke("rebase");
      const job = w.h.s.job as R.Job;
      w.h.s.job = { ...job, phase: { ...job.phase, _tag: "Publishing" } } as R.Job;
      w.log.length = 0;
      expect(yield* w.wake).toEqual(JR.Did(true));
      expect(w.log[0]).toContain('"phase":"publishing"');
    }),
  );

  it.effect("leaves the box alone when no container, or another run's, runs on the handle", () =>
    Effect.gen(function* () {
      const w = yield* woke("review");
      w.log.length = 0;
      for (const c of [
        null,
        { image: "jobbox" as const, label: "1/9" },
        { image: "jobbox" as const, label: "2/1" },
        { image: "jobbox" as const, label: null },
        { image: "publisher" as const, label: "1/1" },
      ]) {
        w.boxes.jobbox.c = c;
        expect(yield* w.wake, JSON.stringify(c)).toEqual(JR.Did(false));
      }
      expect(w.log).toEqual([]);
    }),
  );

  it.effect("leaves the box alone when its row names another run on the handle, or none", () =>
    Effect.gen(function* () {
      const w = yield* woke("review");
      w.log.length = 0;
      const { attempt, run } = w.start;
      for (const runs of [
        { jobbox: { attempt, run: run + 1, try: 1 } },
        { jobbox: { attempt: attempt + 1, run, try: 1 } },
        { publisher: { attempt, run, try: 1 } },
        {},
      ]) {
        w.setRow({ runs });
        expect(yield* w.wake, JSON.stringify(runs)).toEqual(JR.Did(false));
      }
      expect(w.log).toEqual([]);
    }),
  );

  it.effect("leaves a run destroyed alone; one after the run destroyed is its own", () =>
    Effect.gen(function* () {
      const w = yield* woke("review");
      const { attempt, run } = w.start;
      w.setRow({ runs: { jobbox: { attempt, run, try: 1 } }, destroyed: { attempt, run } });
      w.log.length = 0;
      expect(yield* w.wake).toEqual(JR.Did(false));
      expect(w.log).toEqual([]);
      w.setRow({
        runs: { jobbox: { attempt, run, try: 1 } },
        destroyed: { attempt, run: run - 1 },
      });
      expect(yield* w.wake).toEqual(JR.Did(true));
    }),
  );

  it.effect(
    "leaves the box alone once the run is ending, or past its deadline, its phase not yet left",
    () =>
      Effect.gen(function* () {
        const ending = yield* woke("review");
        const job = ending.h.s.job as R.Job;
        ending.h.s.job = {
          ...job,
          phase: { ...job.phase, ending: { _tag: "Done" } },
        } as unknown as R.Job;
        ending.log.length = 0;
        expect(yield* ending.wake).toEqual(JR.Did(false));
        expect(ending.log).toEqual([]);
        const past = yield* woke("review");
        // The clock past the job's ceiling, with no alarm yet to move the record on.
        yield* TestClock.adjust(R.JOB_CEILING_MS + 1);
        expect(past.h.s.job?.phase._tag).toBe("Running");
        past.log.length = 0;
        expect(yield* past.wake).toEqual(JR.Did(false));
        expect(past.log).toEqual([]);
      }),
  );

  it.effect("leaves the box alone once the job is stopping, and with no record", () =>
    Effect.gen(function* () {
      const w = yield* woke("review");
      // Stored once it returns: the job is stopping.
      yield* w.runner.cancel((w.h.s.job as R.Job).digest);
      w.log.length = 0;
      expect(yield* w.wake).toEqual(JR.Did(false));
      w.h.s.job = undefined;
      expect(yield* w.wake).toEqual(JR.Did(false));
      expect(w.log).toEqual([]);
    }),
  );

  for (const step of ["running", "intercept", "timer"] as const)
    it.effect(`is unknown when the platform fails it at ${step}`, () =>
      Effect.gen(function* () {
        const w = yield* woke("review");
        w.handles.jobbox.fails.add(step);
        expect(yield* w.wake).toEqual(JR.Unknown);
      }),
    );
});

describe("the box as the object wakes, beside the port's other work", () => {
  it.effect("a cancel and destroy landing as it reads the container: nothing registered", () =>
    Effect.gen(function* () {
      const w = yield* woke("review");
      w.handles.jobbox.holds.running = yield* holdOf();
      const hold = w.handles.jobbox.holds.running;
      w.log.length = 0;
      const waking = yield* Effect.forkChild(w.wake);
      yield* Deferred.await(hold.asked);
      yield* w.runner.cancel((w.h.s.job as R.Job).digest);
      expect(yield* w.port.destroy(w.start.attempt, w.start.run)).toEqual(JR.Did());
      w.log.length = 0;
      // The container still reads as the run's: only the record and the row have moved.
      w.boxes.jobbox.c = { image: "jobbox", label: "1/1" };
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(waking)).toEqual(JR.Did(false));
      expect(w.log).toEqual([]);
    }),
  );

  it.effect("the run destroyed as it registers: no timer is set", () =>
    Effect.gen(function* () {
      const w = yield* woke("review");
      w.handles.jobbox.holds.intercept = yield* holdOf();
      const hold = w.handles.jobbox.holds.intercept;
      w.log.length = 0;
      const waking = yield* Effect.forkChild(w.wake);
      yield* Deferred.await(hold.asked);
      w.setRow({
        ...{ runs: { jobbox: { attempt: w.start.attempt, run: w.start.run, try: 1 } } },
        destroyed: { attempt: w.start.attempt, run: w.start.run },
      });
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(waking)).toEqual(JR.Did(false));
      expect(w.log.some((l) => l.includes("timeout"))).toBe(false);
    }),
  );

  it.effect("the record going on to its next run as it registers: no timer is set", () =>
    Effect.gen(function* () {
      const w = yield* woke("review");
      w.handles.jobbox.holds.intercept = yield* holdOf();
      const hold = w.handles.jobbox.holds.intercept;
      w.log.length = 0;
      const waking = yield* Effect.forkChild(w.wake);
      yield* Deferred.await(hold.asked);
      const job = w.h.s.job as R.Job;
      w.h.s.job = { ...job, phase: { _tag: "Running", run: w.start.run + 1 } } as unknown as R.Job;
      yield* Deferred.succeed(hold.go, undefined);
      expect(yield* Fiber.join(waking)).toEqual(JR.Did(false));
      expect(w.log.some((l) => l.includes("timeout"))).toBe(false);
      // The row untouched: only the record moved.
      expect((yield* w.deps.row.get)?.runs?.jobbox).toMatchObject({
        attempt: w.start.attempt,
        run: w.start.run,
      });
    }),
  );

  it.live(
    "a handle that keeps it waiting past its bound: unknown, and a start is not kept waiting",
    () =>
      Effect.gen(function* () {
        const w = yield* woke("review");
        w.handles.jobbox.holds.running = yield* holdOf();
        const hold = w.handles.jobbox.holds.running;
        const waking = yield* Effect.forkChild(w.wakeWithin(20));
        yield* Deferred.await(hold.asked);
        // Its run's container has ended; the record goes on to its next run, which starts.
        w.boxes.jobbox.c = null;
        const job = w.h.s.job as R.Job;
        w.h.s.job = { ...job, phase: { _tag: "Running", run: 2 } } as unknown as R.Job;
        const next = yield* Effect.timeoutOption(
          w.port.start({
            _tag: "StartContainer",
            attempt: job.attempt,
            run: 2,
            container: "jobbox",
            inactivityTimeoutMs: R.JOB_CEILING_MS,
          }),
          200,
        );
        expect(next._tag === "Some" ? next.value : "kept waiting").toEqual(JR.Did());
        expect(yield* Fiber.join(waking)).toEqual(JR.Unknown);
      }),
  );

  it.effect(
    "one container: a start of the next run waits for it, and the next run's intercepts are what stays",
    () =>
      Effect.gen(function* () {
        const w = yield* woke("rebase", { shared: true });
        w.handles.publisher.holds.intercept = yield* holdOf();
        const hold = w.handles.publisher.holds.intercept;
        const waking = yield* Effect.forkChild(w.wake);
        yield* Deferred.await(hold.asked);
        // The Publisher is done; the record goes on to its JobBox's run, which starts.
        w.boxes.publisher.c = null;
        const job = w.h.s.job as R.Job;
        const next = { ...job, phase: { _tag: "Running", run: 2 } } as unknown as R.Job;
        w.h.s.job = next;
        const startNext = {
          _tag: "StartContainer",
          attempt: job.attempt,
          run: 2,
          container: "jobbox",
          inactivityTimeoutMs: R.JOB_CEILING_MS,
        } as const;
        const starting = yield* Effect.forkChild(w.port.start(startNext));
        // Time enough for a start not kept waiting to have gone through.
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
        expect(w.log.some((l) => l.startsWith("jobbox"))).toBe(false);
        yield* Deferred.succeed(hold.go, undefined);
        expect(yield* Fiber.join(waking)).toEqual(JR.Did(false));
        expect(yield* Fiber.join(starting)).toEqual(JR.Did());
        expect(w.intercepted.get("job.mergeloop.internal")).toMatchObject({
          nonce: `${job.attempt}/2`,
          role: "job",
        });
      }),
  );
});

describe("the wake as the object runs it", () => {
  /** A wake that answers what it is given each time, counting its runs. */
  const scripted = (answers: Array<Effect.Effect<JR.Answer<boolean>>>) => {
    const s = { runs: 0 };
    const wake = Effect.suspend(() => {
      const next = answers[s.runs] ?? Effect.succeed(JR.Did(false));
      s.runs += 1;
      return next;
    });
    return { s, wake };
  };
  const turn = Effect.sleep(5);

  it.live("never holds up the object's activation, a wake that never ends included", () =>
    Effect.gen(function* () {
      const { s, wake } = scripted([Effect.never]);
      const w = CB.waking(wake);
      expect((yield* Effect.timeoutOption(w.activated, 50))._tag).toBe("Some");
      yield* turn;
      expect(s.runs).toBe(1);
    }),
  );

  it.live("is begun again at the alarm after an unknown or a failure; not after it is known", () =>
    Effect.gen(function* () {
      const { s, wake } = scripted([
        Effect.succeed(JR.Unknown),
        Effect.die("a defect"),
        Effect.succeed(JR.Did(true)),
      ]);
      const w = CB.waking(wake);
      yield* w.activated;
      yield* turn;
      yield* w.alarm;
      yield* turn;
      yield* w.alarm;
      yield* turn;
      expect(s.runs).toBe(3);
      yield* w.alarm;
      yield* turn;
      expect(s.runs).toBe(3);
    }),
  );

  it.live("is begun once at a time: an alarm while one runs begins none", () =>
    Effect.gen(function* () {
      const go = yield* Deferred.make<void>();
      const { s, wake } = scripted([
        Effect.as(Deferred.await(go), JR.Unknown as JR.Answer<boolean>),
        Effect.succeed(JR.Did(false)),
      ]);
      const w = CB.waking(wake);
      yield* w.activated;
      yield* turn;
      yield* w.alarm;
      yield* turn;
      expect(s.runs).toBe(1);
      yield* Deferred.succeed(go, undefined);
      yield* turn;
      yield* w.alarm;
      yield* turn;
      expect(s.runs).toBe(2);
    }),
  );
});
