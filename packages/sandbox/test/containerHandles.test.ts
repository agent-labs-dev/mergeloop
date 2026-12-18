// The container port's handles over a fake of the platform's container client, one for each image:
// what each reads as running from inspect and the running flag; every start's options (labelled,
// the internet off, its image's size, an empty environment); refusals as values, and one reported
// later through the monitor calling the start's hook; intercepts one host at a time, to the gate,
// for that host's own scheme; and the reads and registrations given up on when interrupted.
import {
  ContainerError,
  ContainerRateLimitedError,
  type ContainerStartupOptions,
  type Fetcher,
  NoContainerInstanceError,
} from "@alchemy.run/cloudflare";
import { describe, expect, it } from "@effect/vitest";
import { Register } from "@mergeloop/gate";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as CH from "../src/containerHandles.ts";
import * as CP from "../src/containerPorts.ts";
import type * as R from "../src/runner.ts";

type StartError = ContainerError | NoContainerInstanceError | ContainerRateLimitedError;

/** A fake client for `image`'s container: its calls logged as `<image> <call>`. */
const fakeClient = (image: R.Container, log: Array<string>) =>
  Effect.gen(function* () {
    const s = {
      info: null as { image: string; labels: Record<string, string> } | null,
      flag: false,
      starts: [] as Array<ContainerStartupOptions | undefined>,
      startFails: undefined as StartError | undefined,
      monitor: yield* Deferred.make<void, StartError>(),
      monitored: 0,
      /** Calls that never answer. */
      hang: false,
    };
    const answer = <A>(line: string, a: () => A) =>
      Effect.suspend(() => {
        log.push(`${image} ${line}`);
        return s.hang ? Effect.never : Effect.sync(a);
      });
    const client: CH.Client = {
      image: Effect.succeed(`image-${image}`),
      running: answer("running", () => s.flag),
      inspect: () => answer("inspect", () => s.info),
      start: (options) =>
        Effect.suspend(() => {
          log.push(`${image} start`);
          s.starts.push(options);
          return s.startFails === undefined ? Effect.void : Effect.fail(s.startFails);
        }),
      monitor: () =>
        Effect.suspend(() => {
          s.monitored += 1;
          return Deferred.await(s.monitor);
        }),
      destroy: () => answer("destroy", () => undefined),
      signal: (signo) => answer(`signal ${signo}`, () => undefined),
      setInactivityTimeout: (ms) => answer(`timeout ${ms}`, () => undefined),
      interceptOutboundHttp: (addr, binding) =>
        answer(`intercept http ${addr} ${JSON.stringify(binding)}`, () => undefined),
      interceptOutboundHttps: (addr, binding) =>
        answer(`intercept https ${addr} ${JSON.stringify(binding)}`, () => undefined),
    };
    return { s, client };
  });

/** The two handles over a fake client each; the gate's binding is its props, for the log. */
const world = Effect.gen(function* () {
  const log: Array<string> = [];
  const jobbox = yield* fakeClient("jobbox", log);
  const publisher = yield* fakeClient("publisher", log);
  const handles = yield* Effect.provideService(
    CH.make({
      clients: { jobbox: jobbox.client, publisher: publisher.client },
      gate: (props) => ({ props }) as unknown as Fetcher,
    }),
    RuntimeContext,
    {} as never,
  );
  return { log, handles, jobbox: jobbox.s, publisher: publisher.s };
});

const refusedCounter = () => {
  const c = {
    n: 0,
    hook: () =>
      Effect.sync(() => {
        c.n += 1;
      }),
  };
  return c;
};

describe("the handles", () => {
  it.effect("view one container: both images are the runner object's", () =>
    Effect.gen(function* () {
      const w = yield* world;
      expect(w.handles.jobbox.container).toBe(w.handles.publisher.container);
    }),
  );

  it.effect(
    "read what runs from inspect, the running flag trusted only to say something runs",
    () =>
      Effect.gen(function* () {
        const w = yield* world;
        const cases = [
          [null, false, CP.NONE],
          [null, true, CP.OTHER],
          [{ image: "image-jobbox", labels: { [CH.LABEL]: "1/2" } }, true, CP.runningAs("1/2")],
          [{ image: "image-jobbox", labels: { [CH.LABEL]: "1/2" } }, false, CP.runningAs("1/2")],
          [{ image: "image-jobbox", labels: {} }, true, CP.OTHER],
          [{ image: "image-publisher", labels: { [CH.LABEL]: "1/2" } }, true, CP.OTHER],
          [{ image: "elsewhere", labels: { [CH.LABEL]: "1/2" } }, true, CP.OTHER],
        ] as const;
        for (const [info, flag, seen] of cases) {
          w.jobbox.info = info === null ? null : { ...info, labels: { ...info.labels } };
          w.jobbox.flag = flag;
          expect(yield* w.handles.jobbox.running, JSON.stringify([info, flag])).toEqual(seen);
        }
      }),
  );
});

describe("a start", () => {
  it.effect(
    "is labelled with its run, the internet off, its image's size, and an empty environment",
    () =>
      Effect.gen(function* () {
        const w = yield* world;
        const refused = refusedCounter();
        for (const image of ["jobbox", "publisher"] as const)
          expect(yield* w.handles[image].start("1/2", refused.hook)).toBe("started");
        for (const image of ["jobbox", "publisher"] as const)
          expect(w[image].starts).toEqual([
            {
              labels: { [CH.LABEL]: "1/2" },
              enableInternet: false,
              instance: CH.SIZE[image],
              env: {},
            },
          ]);
      }),
  );

  it.effect("asks every start with the internet off, and nothing of the runner's in its env", () =>
    Effect.gen(function* () {
      const w = yield* world;
      const refused = refusedCounter();
      for (const label of ["1/1", "1/2", "2/1"]) {
        yield* w.handles.jobbox.start(label, refused.hook);
        yield* w.handles.publisher.start(label, refused.hook);
      }
      const all = [...w.jobbox.starts, ...w.publisher.starts];
      expect(all).toHaveLength(6);
      for (const options of all) {
        expect(options?.enableInternet).toBe(false);
        expect(options?.env).toEqual({});
        expect(Object.keys(options ?? {}).sort()).toEqual([
          "enableInternet",
          "env",
          "instance",
          "labels",
        ]);
      }
    }),
  );

  it.effect("answers the platform's refusals before it ran as values; anything else fails", () =>
    Effect.gen(function* () {
      const w = yield* world;
      const refused = refusedCounter();
      w.jobbox.startFails = new NoContainerInstanceError({ message: "no instance" });
      expect(yield* w.handles.jobbox.start("1/1", refused.hook)).toBe("noInstance");
      w.jobbox.startFails = new ContainerRateLimitedError({ message: "rate limited" });
      expect(yield* w.handles.jobbox.start("1/1", refused.hook)).toBe("rateLimited");
      w.jobbox.startFails = new ContainerError({ message: "broken" });
      const failed = yield* Effect.flip(w.handles.jobbox.start("1/1", refused.hook));
      expect((failed as { _tag: string })._tag).toBe("ContainerError");
      // None of them went on: no monitor is watched.
      expect(w.jobbox.monitored).toBe(0);
      expect(refused.n).toBe(0);
    }),
  );

  for (const [ended, calls] of [
    ["no instance", 1],
    ["rate limited", 1],
    ["a crash", 0],
    ["an exit", 0],
  ] as const)
    it.live(`reported later through the monitor as ${ended}: refused called ${calls}`, () =>
      Effect.gen(function* () {
        const w = yield* world;
        const refused = refusedCounter();
        expect(yield* w.handles.jobbox.start("1/1", refused.hook)).toBe("started");
        yield* Effect.sleep(1);
        expect(w.jobbox.monitored).toBe(1);
        if (ended === "an exit") yield* Deferred.succeed(w.jobbox.monitor, undefined);
        else
          yield* Deferred.fail(
            w.jobbox.monitor,
            ended === "no instance"
              ? new NoContainerInstanceError({ message: "no instance" })
              : ended === "rate limited"
                ? new ContainerRateLimitedError({ message: "rate limited" })
                : new ContainerError({ message: "crashed" }),
          );
        yield* Effect.sleep(5);
        expect(refused.n).toBe(calls);
      }),
    );
});

describe("an intercept", () => {
  it.effect("is registered for its host's own scheme, to the gate with its props", () =>
    Effect.gen(function* () {
      const w = yield* world;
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
      for (const r of rs) yield* w.handles.jobbox.intercept(r);
      expect(w.log).toEqual(
        rs.map(
          (r) =>
            `jobbox intercept ${r.scheme === "https:" ? "https" : "http"} ${r.host} ${JSON.stringify({ props: r.props })}`,
        ),
      );
    }),
  );
});

describe("the handles' other calls", () => {
  it.live("are given up on when interrupted: running, intercept and the timer", () =>
    Effect.gen(function* () {
      const w = yield* world;
      w.jobbox.hang = true;
      const r = { host: "job.mergeloop.internal", scheme: "http:", props: {} } as never;
      for (const call of [
        w.handles.jobbox.running,
        w.handles.jobbox.intercept(r),
        w.handles.jobbox.setInactivityTimeout(1_000),
      ] as ReadonlyArray<Effect.Effect<unknown, unknown>>)
        expect((yield* Effect.timeoutOption(call, 10))._tag).toBe("None");
    }),
  );

  it.effect("signal, destroy and set the timer through the client", () =>
    Effect.gen(function* () {
      const w = yield* world;
      yield* w.handles.publisher.signal(15);
      yield* w.handles.publisher.destroy;
      yield* w.handles.publisher.setInactivityTimeout(5_000);
      expect(w.log).toEqual(["publisher signal 15", "publisher destroy", "publisher timeout 5000"]);
    }),
  );
});
