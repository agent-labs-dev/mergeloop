// The container port's handles over the platform's own client (Alchemy's), wrapped round a fake of
// the platform's container binding: one container both images' clients view, whose start does
// nothing while anything runs, whose refusals are retried by the client, and whose monitor is one
// promise per call. Shown: what each handle reads as running, from the labels alone (a redeploy's
// new image reference included); every start's options; refusals as values, within the start's
// bound; one watch of the monitor per container, begun by the start that brought it up, before it
// answers, ended by a destroy and by the next start, reporting for its own start alone; intercepts
// per scheme by name; and every call interruptible, none asked of the client until it runs.
import type { ContainerStartupOptions, Fetcher } from "@alchemy.run/cloudflare";
import { fromContainer } from "@alchemy.run/cloudflare/Containers/ContainerClient";
import { describe, expect, it } from "@effect/vitest";
import { Register } from "@mergeloop/gate";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import * as CH from "../src/containerHandles.ts";
import * as CP from "../src/containerPorts.ts";
import * as JR from "../src/JobRunner.ts";
import type * as R from "../src/runner.ts";
import { requestOf } from "../src/testing.ts";

const NO_INSTANCE = "There is no container instance that can be provided to this Durable Object";
const RATE_LIMITED = "You are requesting too many containers per second";

/** The platform's container binding, as a fake: one container, whichever image runs in it. */
const platform = () => {
  const s = {
    running: false,
    images: {
      JobBox: "registry.example/jobbox@sha256:aaa",
      Publisher: "registry.example/pub@sha256:bbb",
    } as Record<string, string>,
    info: null as { image: string; labels: Record<string, string> } | null,
    starts: [] as Array<ContainerStartupOptions>,
    /** What a start throws, by its number from 1; none: it starts. */
    refuse: (_n: number): string | undefined => undefined,
    /** Called inside the platform's start, as it returns. */
    onStart: () => {},
    monitors: [] as Array<{ resolve: () => void; reject: (e: unknown) => void }>,
    destroys: 0,
    /** Calls that never answer. */
    hang: false,
    /** The running flag cannot be read. */
    runningFails: false,
    log: [] as Array<string>,
  };
  const never = () => new Promise<never>(() => {});
  const binding = {
    get running() {
      if (s.runningFails) throw new Error("the flag cannot be read");
      return s.running;
    },
    get images() {
      return s.images;
    },
    start(options: ContainerStartupOptions) {
      s.starts.push(options);
      const refused = s.refuse(s.starts.length);
      if (refused !== undefined) throw new Error(refused);
      s.running = true;
      s.info = { image: options.image ?? "", labels: { ...options.labels } };
      s.onStart();
    },
    async inspect() {
      if (s.hang) return never();
      return s.info;
    },
    async destroy() {
      if (s.hang) return never();
      s.destroys += 1;
      s.running = false;
      s.info = null;
    },
    signal(signo: number) {
      s.log.push(`signal ${signo}`);
    },
    monitor() {
      return new Promise<void>((resolve, reject) => s.monitors.push({ resolve, reject }));
    },
    async setInactivityTimeout(ms: number) {
      if (s.hang) return never();
      s.log.push(`timeout ${ms}`);
    },
    async interceptOutboundHttp(addr: string, raw: unknown) {
      if (s.hang) return never();
      s.log.push(`http ${addr} ${JSON.stringify(raw)}`);
    },
    async interceptOutboundHttps(addr: string, raw: unknown) {
      if (s.hang) return never();
      s.log.push(`https ${addr} ${JSON.stringify(raw)}`);
    },
    async interceptAllOutboundHttp() {
      s.log.push("every host");
    },
  };
  return { s, binding };
};

/** Both handles over the platform's own client for each image, on the one fake container. */
const world = (
  gate: CH.Deps["gate"] = (props) => Effect.succeed({ raw: { props } } as unknown as Fetcher),
) =>
  Effect.gen(function* () {
    const p = platform();
    const clients = {
      jobbox: fromContainer(() => p.binding as never, "JobBox"),
      publisher: fromContainer(() => p.binding as never, "Publisher"),
    };
    const handles = yield* Effect.provideService(
      CH.make({ clients, gate }),
      RuntimeContext,
      {} as never,
    );
    return { ...p, handles };
  });

const counter = () => {
  const c = {
    n: 0,
    hook: () =>
      Effect.sync(() => {
        c.n += 1;
      }),
  };
  return c;
};

/** Each pending monitor promise settled, then a turn for the watches to hear it. */
const settle = (s: ReturnType<typeof platform>["s"], how: "refused" | "crashed" | "exited") =>
  Effect.gen(function* () {
    for (const m of s.monitors.splice(0))
      if (how === "exited") m.resolve();
      else m.reject(new Error(how === "refused" ? NO_INSTANCE : "the container crashed"));
    yield* Effect.promise(() => new Promise((r) => setTimeout(r, 1)));
  });

describe("the handles", () => {
  it.effect("view one container, and label it under fixed keys", () =>
    Effect.gen(function* () {
      const w = yield* world();
      expect(w.handles.jobbox.container).toBe(w.handles.publisher.container);
      expect([CH.LABEL, CH.IMAGE_LABEL]).toEqual(["mergeloop.run", "mergeloop.image"]);
    }),
  );

  it.effect("read what runs from its labels; the flag only says something runs", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const run = (label: string, image: string) => ({
        image: "any",
        labels: { "mergeloop.run": label, "mergeloop.image": image },
      });
      const cases = [
        [null, false, CP.NONE, CP.NONE],
        [null, true, CP.OTHER, CP.OTHER],
        [run("1/2", "jobbox"), true, CP.runningAs("1/2"), CP.OTHER],
        [run("1/2", "jobbox"), false, CP.runningAs("1/2"), CP.OTHER],
        [run("1/2", "publisher"), true, CP.OTHER, CP.runningAs("1/2")],
        [{ image: "any", labels: { "mergeloop.run": "1/2" } }, true, CP.OTHER, CP.OTHER],
        [{ image: "any", labels: {} }, true, CP.OTHER, CP.OTHER],
        ...["", "garbage", "0/1", "1/1/extra"].map(
          (bad) => [run(bad, "jobbox"), true, CP.OTHER, CP.OTHER] as const,
        ),
      ] as const;
      for (const [info, flag, jobbox, publisher] of cases) {
        w.s.info = info;
        w.s.running = flag;
        const at = JSON.stringify([info, flag]);
        expect(yield* w.handles.jobbox.running, at).toEqual(jobbox);
        expect(yield* w.handles.publisher.running, at).toEqual(publisher);
      }
    }),
  );

  it.effect("still read a container started before a redeploy as the run's", () =>
    Effect.gen(function* () {
      const w = yield* world();
      expect(yield* w.handles.jobbox.start("1/1", counter().hook)).toBe("started");
      w.s.images.JobBox = "registry.example/jobbox@sha256:rebuilt";
      expect(yield* w.handles.jobbox.running).toEqual(CP.runningAs("1/1"));
    }),
  );
});

describe("a start", () => {
  it.effect("is labelled with its run and image, the internet off, its size, an empty env", () =>
    Effect.gen(function* () {
      const w = yield* world();
      expect(yield* w.handles.jobbox.start("1/2", counter().hook)).toBe("started");
      yield* w.handles.jobbox.destroy;
      expect(yield* w.handles.publisher.start("1/3", counter().hook)).toBe("started");
      expect(w.s.starts).toEqual([
        {
          labels: { "mergeloop.run": "1/2", "mergeloop.image": "jobbox" },
          enableInternet: false,
          instance: { vcpu: 4, memoryMib: 8192, diskMb: 20_000 },
          env: {},
          image: "registry.example/jobbox@sha256:aaa",
        },
        {
          labels: { "mergeloop.run": "1/3", "mergeloop.image": "publisher" },
          enableInternet: false,
          instance: { vcpu: 1, memoryMib: 2048, diskMb: 10_000 },
          env: {},
          image: "registry.example/pub@sha256:bbb",
        },
      ]);
    }),
  );

  it.effect("with anything running asks nothing of the platform, and watches nothing", () =>
    Effect.gen(function* () {
      const w = yield* world();
      w.s.running = true;
      w.s.info = {
        image: "any",
        labels: { "mergeloop.run": "1/9", "mergeloop.image": "publisher" },
      };
      expect(yield* w.handles.jobbox.start("1/1", counter().hook)).toBe("started");
      expect(w.s.starts).toEqual([]);
      expect(w.s.monitors).toEqual([]);
    }),
  );

  for (const [said, answer, ms] of [
    [NO_INSTANCE, "noInstance", 9_000],
    [RATE_LIMITED, "rateLimited", 11_000],
  ] as const)
    it.effect(
      `refused by the platform as ${answer}, its tries spent: a value, nothing watched`,
      () =>
        Effect.gen(function* () {
          const w = yield* world();
          w.s.refuse = () => said;
          const start = yield* Effect.forkChild(w.handles.jobbox.start("1/1", counter().hook));
          yield* TestClock.adjust(ms);
          expect(yield* Fiber.join(start)).toBe(answer);
          expect(w.s.monitors).toEqual([]);
        }),
    );

  it.effect("failing otherwise fails", () =>
    Effect.gen(function* () {
      const w = yield* world();
      w.s.refuse = () => "the platform broke";
      const failed = yield* Effect.flip(w.handles.jobbox.start("1/1", counter().hook));
      expect((failed as { _tag: string })._tag).toBe("ContainerError");
    }),
  );

  it.effect(
    "refused over and over past its bound: its tries stop, and it answers no instance",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        // Five refusals for the rate, then one for the instance, over and over: the client's own
        // tries would run for minutes.
        w.s.refuse = (n) => (n % 6 === 0 ? NO_INSTANCE : RATE_LIMITED);
        const start = yield* Effect.forkChild(w.handles.jobbox.start("1/1", counter().hook));
        yield* TestClock.adjust(CH.START_MS);
        expect(yield* Fiber.join(start)).toBe("noInstance");
        const tried = w.s.starts.length;
        yield* TestClock.adjust(60_000);
        expect(w.s.starts.length).toBe(tried);
        expect(CH.START_MS).toBe(30_000);
      }),
  );

  it.live("waiting between the platform's tries, is interrupted at once", () =>
    Effect.gen(function* () {
      const w = yield* world();
      w.s.refuse = () => RATE_LIMITED;
      const start = yield* Effect.forkChild(w.handles.jobbox.start("1/1", counter().hook));
      yield* Effect.sleep(20);
      expect((yield* Effect.timeoutOption(Fiber.interrupt(start), 200))._tag).toBe("Some");
    }),
  );
});

describe("the monitor's watch", () => {
  it.effect("is in place as the start answers, and reports a later refusal once", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const refused = counter();
      expect(yield* w.handles.jobbox.start("1/1", refused.hook)).toBe("started");
      // The handles' own watch, before anything else had a turn.
      expect(w.s.monitors).toHaveLength(1);
      yield* settle(w.s, "refused");
      expect(refused.n).toBe(1);
    }),
  );

  for (const how of ["crashed", "exited"] as const)
    it.effect(`hears no refusal in a container that ${how}`, () =>
      Effect.gen(function* () {
        const w = yield* world();
        const refused = counter();
        yield* w.handles.jobbox.start("1/1", refused.hook);
        yield* settle(w.s, how);
        expect(refused.n).toBe(0);
      }),
    );

  it.effect("is ended by a destroy through either handle", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const refused = counter();
      yield* w.handles.jobbox.start("1/1", refused.hook);
      yield* w.handles.publisher.destroy;
      yield* settle(w.s, "refused");
      expect(refused.n).toBe(0);
    }),
  );

  it.effect(
    "is ended by the next start on the container: a refusal is the latest start's alone",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        const publisher = counter();
        const jobbox = counter();
        yield* w.handles.publisher.start("1/1", publisher.hook);
        // The Publisher's container ended on its own; the JobBox's starts in it.
        w.s.running = false;
        w.s.info = null;
        yield* w.handles.jobbox.start("1/2", jobbox.hook);
        yield* settle(w.s, "refused");
        expect([publisher.n, jobbox.n]).toEqual([0, 1]);
      }),
  );

  it.effect("is ended, its fiber stopped, as the next start on the container begins", () =>
    Effect.gen(function* () {
      const p = platform();
      const ended: Array<number> = [];
      let watches = 0;
      const own = (key: string): CH.Client => {
        const real = fromContainer(() => p.binding as never, key);
        return {
          ...real,
          monitor: () => {
            const n = ++watches;
            return Effect.onInterrupt(Effect.never, () =>
              Effect.sync(() => {
                ended.push(n);
              }),
            );
          },
        };
      };
      const handles = yield* Effect.provideService(
        CH.make({
          clients: { jobbox: own("JobBox"), publisher: own("Publisher") },
          gate: () => Effect.succeed({} as Fetcher),
        }),
        RuntimeContext,
        {} as never,
      );
      yield* handles.publisher.start("1/1", counter().hook);
      p.s.running = false;
      p.s.info = null;
      yield* handles.jobbox.start("1/2", counter().hook);
      expect([watches, ended]).toEqual([2, [1]]);
    }),
  );

  it.effect("is not lost to an interruption as the platform's start returns", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const refused = counter();
      let fiber: Fiber.Fiber<unknown, unknown> | undefined;
      w.s.onStart = () => fiber?.interruptUnsafe();
      fiber = yield* Effect.forkChild(w.handles.jobbox.start("1/1", refused.hook));
      yield* Fiber.await(fiber);
      expect(w.s.running).toBe(true);
      expect(w.s.monitors.length).toBeGreaterThanOrEqual(1);
      yield* settle(w.s, "refused");
      expect(refused.n).toBe(1);
    }),
  );
});

describe("an intercept", () => {
  it.effect("is registered for its host's own scheme, to the gate with its props", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const base = {
        key: "fake-key",
        nonce: "1/1",
        repo: "o/r",
        agent: true,
        role: "job",
      } as unknown as Omit<Register.Registration["props"], "host">;
      const rs = Register.registrations(base);
      expect(rs.some((r) => r.scheme === "https:")).toBe(true);
      expect(rs.some((r) => r.scheme === "http:")).toBe(true);
      for (const r of rs) yield* w.handles.publisher.intercept(r);
      expect(w.s.log).toEqual(
        rs.map(
          (r) =>
            `${r.scheme === "https:" ? "https" : "http"} ${r.host} ${JSON.stringify({ props: r.props })}`,
        ),
      );
    }),
  );

  it.effect("of any other scheme fails, registering nothing", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const r = { host: "github.com", scheme: "https", props: {} } as never;
      expect((yield* Effect.exit(w.handles.jobbox.intercept(r)))._tag).toBe("Failure");
      expect(w.s.log).toEqual([]);
    }),
  );

  it.effect("whose gate binding cannot be made fails as the effect runs, not before", () =>
    Effect.gen(function* () {
      const w = yield* world(() => {
        throw new Error("no gate");
      });
      const r = { host: "github.com", scheme: "https:", props: {} } as never;
      const intercepting = w.handles.jobbox.intercept(r);
      expect((yield* Effect.exit(intercepting))._tag).toBe("Failure");
    }),
  );
});

describe("the handles' other calls", () => {
  it.live(
    "are given up on when interrupted: running, intercept, the timer and destroy",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        w.s.hang = true;
        const r = { host: "job.mergeloop.internal", scheme: "http:", props: {} } as never;
        for (const call of [
          w.handles.jobbox.running,
          w.handles.jobbox.intercept(r),
          w.handles.jobbox.setInactivityTimeout(1_000),
          w.handles.jobbox.destroy,
        ] as ReadonlyArray<Effect.Effect<unknown, unknown>>)
          expect((yield* Effect.timeoutOption(call, 10))._tag).toBe("None");
      }),
    { timeout: 2_000 },
  );

  it.effect("ask nothing of the client until they run", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const client = new Proxy({} as CH.Client, {
        get: (_t, k) => () => {
          asked.push(String(k));
          return Effect.void;
        },
      });
      const handles = yield* Effect.provideService(
        CH.make({
          clients: { jobbox: client, publisher: client },
          gate: () => Effect.succeed({} as Fetcher),
        }),
        RuntimeContext,
        {} as never,
      );
      expect(asked).toEqual([]);
      yield* handles.publisher.destroy;
      expect(asked).toEqual(["destroy"]);
    }),
  );

  it.effect("signal, destroy and set the timer through the client", () =>
    Effect.gen(function* () {
      const w = yield* world();
      yield* w.handles.publisher.signal(15);
      yield* w.handles.publisher.setInactivityTimeout(5_000);
      yield* w.handles.publisher.destroy;
      expect([...w.s.log, `destroys ${w.s.destroys}`]).toEqual([
        "signal 15",
        "timeout 5000",
        "destroys 1",
      ]);
    }),
  );
});

describe("a late refusal, through the port to the runner", () => {
  const job = (phase: string, run: number) =>
    ({
      request: requestOf("review"),
      digest: "fake-digest",
      attempt: 1,
      acceptedAt: 0,
      derived: { repo: "o/r", agent: true },
      phase: { _tag: phase, run },
    }) as unknown as R.Job;
  const startOf = (container: R.Container, run: number) =>
    ({
      _tag: "StartContainer",
      container,
      attempt: 1,
      run,
      inactivityTimeoutMs: 90_000,
    }) as const;
  /** The port over the handles, the runner told of each refusal as `attempt/run`. */
  const ported = Effect.gen(function* () {
    const w = yield* world();
    let record = job("Running", 1);
    let row: CP.Row = {};
    const told: Array<string> = [];
    const port = CP.make({
      handles: w.handles,
      job: Effect.sync(() => record),
      row: {
        get: Effect.sync(() => row),
        update: (f) =>
          Effect.sync(() => {
            const [next, answer] = f(row);
            row = next;
            return answer;
          }),
      },
      refused: (run) =>
        Effect.sync(() => {
          told.push(`${run.attempt}/${run.run}`);
        }),
    });
    return {
      ...w,
      port,
      told,
      onRecord: (r: R.Job) => {
        record = r;
      },
    };
  });

  it.effect("tells the runner of its run's own refusal, once", () =>
    Effect.gen(function* () {
      const w = yield* ported;
      expect(yield* w.port.start(startOf("jobbox", 1))).toEqual(JR.Did());
      yield* settle(w.s, "refused");
      expect(w.told).toEqual(["1/1"]);
    }),
  );

  it.effect("tells nothing once the run is destroyed", () =>
    Effect.gen(function* () {
      const w = yield* ported;
      yield* w.port.start(startOf("jobbox", 1));
      expect(yield* w.port.destroy(1, 1)).toEqual(JR.Did());
      yield* settle(w.s, "refused");
      expect(w.told).toEqual([]);
    }),
  );

  it.effect("on one container, tells of the latest start's run alone", () =>
    Effect.gen(function* () {
      const w = yield* ported;
      w.onRecord(job("Preparing", 1));
      yield* w.port.start(startOf("publisher", 1));
      // The Publisher's container ended; the record goes on to its JobBox's run, which starts.
      w.s.running = false;
      w.s.info = null;
      w.onRecord(job("Running", 2));
      expect(yield* w.port.start(startOf("jobbox", 2))).toEqual(JR.Did());
      yield* settle(w.s, "refused");
      expect(w.told).toEqual(["1/2"]);
    }),
  );
});

describe("a start, past its bound or beside another", () => {
  /** Five refusals for the rate, then one for the instance, over and over. */
  const mixed = (n: number) => (n % 6 === 0 ? NO_INSTANCE : RATE_LIMITED);

  it.effect("past its bound with the container up: started, and watched", () =>
    Effect.gen(function* () {
      const w = yield* world();
      w.s.refuse = mixed;
      const start = yield* Effect.forkChild(w.handles.jobbox.start("1/1", counter().hook));
      yield* TestClock.adjust(CH.START_MS - 1);
      // Up as the bound passes, whatever the platform's tries said.
      w.s.running = true;
      yield* TestClock.adjust(1);
      expect(yield* Fiber.join(start)).toBe("started");
      expect(w.s.monitors).toHaveLength(1);
    }),
  );

  it.effect('past its bound, what runs unreadable: fails, never "did not start"', () =>
    Effect.gen(function* () {
      const w = yield* world();
      w.s.refuse = mixed;
      const start = yield* Effect.forkChild(w.handles.jobbox.start("1/1", counter().hook));
      yield* TestClock.adjust(CH.START_MS - 1);
      w.s.runningFails = true;
      yield* TestClock.adjust(1);
      expect((yield* Fiber.await(start))._tag).toBe("Failure");
    }),
  );

  it.effect(
    "refused by the platform as something else comes up: no watch for the refused try",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        w.s.refuse = () => RATE_LIMITED;
        const start = yield* Effect.forkChild(w.handles.jobbox.start("1/1", counter().hook));
        yield* TestClock.adjust(9_000);
        w.s.running = true;
        yield* TestClock.adjust(2_000);
        expect(yield* Fiber.join(start)).toBe("rateLimited");
        expect(w.s.monitors).toEqual([]);
      }),
  );

  it.effect("beside another start on the container: the watch it finds held is ended first", () =>
    Effect.gen(function* () {
      const p = platform();
      const ended: Array<number> = [];
      let watches = 0;
      const own = (key: string): CH.Client => {
        const real = fromContainer(() => p.binding as never, key);
        return {
          ...real,
          monitor: () => {
            const n = ++watches;
            return Effect.onInterrupt(Effect.never, () =>
              Effect.sync(() => {
                ended.push(n);
              }),
            );
          },
        };
      };
      const handles = yield* Effect.provideService(
        CH.make({
          clients: { jobbox: own("JobBox"), publisher: own("Publisher") },
          gate: () => Effect.succeed({} as Fetcher),
        }),
        RuntimeContext,
        {} as never,
      );
      // The JobBox's first try finds no instance, and waits to try again.
      p.s.refuse = (n) => (n === 1 ? NO_INSTANCE : undefined);
      const first = yield* Effect.forkChild(handles.jobbox.start("1/1", counter().hook));
      yield* Effect.yieldNow;
      // The Publisher's start, meanwhile, brings the container up and is watched.
      expect(yield* handles.publisher.start("1/2", counter().hook)).toBe("started");
      expect([watches, ended]).toEqual([1, []]);
      // The JobBox's next try finds the container up and returns; its watch replaces the one it
      // finds.
      yield* TestClock.adjust(300);
      expect(yield* Fiber.join(first)).toBe("started");
      expect([watches, ended]).toEqual([2, [1]]);
    }),
  );
});
