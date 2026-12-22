// The Sandbox Worker's default fetch and the runner object's ports as the Worker builds them, over
// fakes: a request with no props, or props that name no run, gets the gate's bare 404 and reaches
// no runner, through the Worker's own fetch, which hands the gate the request's own signal; the
// model proxy's host is served by the proxy over the props' own runner, behind the gate's own
// refusals; the platform keeps the proxy's writes past its answer, none that rejects; the internet
// is asked as the gate means it; the object's gate binding carries each
// intercept's props; and the object's ports are each the one built for it, over the job the object
// holds, done's check given by none of them.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { fromContainer } from "@alchemy.run/cloudflare/Containers/ContainerClient";
import { describe, expect, it } from "@effect/vitest";
import type { App, Scope } from "@mergeloop/github";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as CP from "../src/containerPorts.ts";
import type * as GF from "../src/gateFetch.ts";
import * as JR from "../src/JobRunner.ts";
import * as JO from "../src/JobRunnerObject.ts";
import * as J from "../src/job.ts";
import type * as Models from "../src/models.ts";
import type * as R from "../src/runner.ts";
import * as RP from "../src/runnerPorts.ts";
import * as S from "../src/sender.ts";
import * as Spec from "../src/spec.ts";
import { PR, requestOf } from "../src/testing.ts";
import * as W from "../src/Worker.ts";

/** A runner that passes every grant, holds no run the proxy may serve, and dies at anything else. */
const runnerOf = (log: Array<string>): GF.Runner<unknown> & Models.Runner => {
  const no = () => Effect.die("not asked here");
  return {
    proxyAccess: (caller) =>
      Effect.sync(() => {
        log.push(`access ${caller.attempt}/${caller.run}`);
        return undefined;
      }),
    proxyAdmit: no,
    proxyWithdraw: no,
    proxySettle: no,
    proxyCut: no,
    proxyAnswered: no,
    proxyEvent: no,
    proxyEnded: no,
    grant: () =>
      Effect.sync(() => {
        log.push("grant");
        return { _tag: "Pass" as const };
      }),
    responseBytes: () => Effect.succeed(true),
    denied: () => Effect.succeed(true),
    spec: no,
    uploadStream: no,
    done: no,
    publisher: no,
    publisherMay: no,
    readStream: no,
  };
};

const namespace = (log: Array<string>): W.RunnerNamespace => ({
  getByName: (key) => {
    log.push(`runner ${key}`);
    return runnerOf(log);
  },
});

/** The model proxy's dependencies: no credential, no provider reached, nothing kept past. */
const MODELS: W.ModelsDeps = {
  credential: () => Effect.succeed(null),
  fetch: () => Promise.reject(new Error("no provider here")),
  waitUntil: Effect.succeed(() => {}),
};

/** The Worker's own fetch, as the platform calls it with `props`. */
const served = (gate: ReturnType<typeof W.gateOf>, props: unknown, request: Request) =>
  W.fetchOf(gate).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
    Effect.provideService(Cloudflare.WorkerExecutionContext, {
      props: Effect.succeed(props),
    } as never),
    Effect.provideService(RuntimeContext, {} as never),
    Effect.map((r) => HttpServerResponse.toWeb(r)),
  );

const RUN = {
  role: "job",
  key: "fake-runner-key",
  nonce: "1/1",
  repo: "Owner/Repo",
  agent: true,
};

describe("the Worker's own fetch", () => {
  it.effect("has no public route: without props that name a run, a bare 404, no runner asked", () =>
    Effect.gen(function* () {
      const log: Array<string> = [];
      const gate = W.gateOf(namespace(log), MODELS);
      for (const props of [
        {},
        { host: "job.mergeloop.internal" },
        { ...RUN, host: "job.mergeloop.internal", nonce: "none" },
        { ...RUN, host: "job.mergeloop.internal", nonce: "0/1" },
      ]) {
        const response = yield* served(
          gate,
          props,
          new Request("http://job.mergeloop.internal/jobs/self/spec"),
        );
        expect([response.status, yield* Effect.promise(() => response.text())]).toEqual([404, ""]);
      }
      expect(log).toEqual([]);
    }),
  );

  it.effect(
    "serves the model proxy's host by the proxy, over the props' run's own record in the object",
    () =>
      Effect.gen(function* () {
        const log: Array<string> = [];
        const gate = W.gateOf(namespace(log), MODELS, () =>
          Promise.reject(new Error("no internet here")),
        );
        const response = yield* served(
          gate,
          { ...RUN, host: "models.mergeloop.internal" },
          new Request("http://models.mergeloop.internal/anthropic/v1/messages", {
            method: "POST",
            body: "{}",
            headers: { "content-type": "application/json", "x-api-key": "fake-token" },
          }),
        );
        // The run has no access the object knows of: the proxy's own refusal, nothing sent on.
        expect(response.status).toBe(400);
        // Every object asked, by the gate and by the proxy, is the props' own.
        const asked = log.filter((l) => l.startsWith("runner "));
        expect(asked.length).toBeGreaterThan(1);
        expect(new Set(asked)).toEqual(new Set(["runner fake-runner-key"]));
        expect(log).toContain("access 1/1");
      }),
  );

  it.effect("refuses, by the gate, a route on the model proxy's host the gate does not allow", () =>
    Effect.gen(function* () {
      const gate = W.gateOf(namespace([]), MODELS, () =>
        Promise.reject(new Error("no internet here")),
      );
      const response = yield* served(
        gate,
        { ...RUN, host: "models.mergeloop.internal" },
        new Request("http://models.mergeloop.internal/other"),
      );
      expect(response.status).toBe(403);
    }),
  );

  it.effect("hands the gate the request's own signal", () =>
    Effect.gen(function* () {
      const hangUp = new AbortController();
      let seen: AbortSignal | undefined;
      const gate = (_props: unknown, request: Request) =>
        Effect.sync(() => {
          seen = request.signal;
          return new Response(null, { status: 204 });
        });
      yield* served(
        gate as never,
        RUN,
        new Request("http://job.mergeloop.internal/jobs/self/spec", { signal: hangUp.signal }),
      );
      expect(seen?.aborted).toBe(false);
      hangUp.abort();
      expect(seen?.aborted).toBe(true);
    }),
  );
});

describe("the internet, as the gate sends to it", () => {
  /** `fetch` and the platform's fixed-length stream, faked for the test's turn. */
  const faked = <A>(
    body: (calls: Array<{ url: string; init: RequestInit }>, lengths: Array<number>) => A,
    o: { throws?: boolean; fails?: boolean } = {},
  ): A => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const lengths: Array<number> = [];
    const g = globalThis as unknown as Record<string, unknown>;
    const was = { fetch: g.fetch, fixed: g.FixedLengthStream };
    g.fetch = (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (o.throws) throw new Error("the platform refused at once");
      if (o.fails) {
        // As the platform's does: it holds the body it was given, then fails.
        (init.body as ReadableStream).getReader();
        return Promise.reject(new Error("upstream hung up"));
      }
      return Promise.resolve(new Response("upstream"));
    };
    g.FixedLengthStream = class extends TransformStream {
      constructor(n: number) {
        super();
        lengths.push(n);
      }
    };
    try {
      return body(calls, lengths);
    } finally {
      g.fetch = was.fetch;
      g.FixedLengthStream = was.fixed;
    }
  };
  const base = {
    method: "POST",
    headers: [["content-type", "application/json"]] as ReadonlyArray<readonly [string, string]>,
    redirect: "manual" as const,
    signal: new AbortController().signal,
  };
  const stream = (s: { cancelled: boolean }) =>
    new ReadableStream<Uint8Array>({
      cancel: () => {
        s.cancelled = true;
      },
    });

  it("sends a declared length as that length, its redirects not followed, its answer encoded", () =>
    faked((calls, lengths) => {
      const body = stream({ cancelled: false });
      void W.internet("https://registry.npmjs.org/a", { ...base, body, length: 12 });
      expect(lengths).toEqual([12]);
      const init = calls[0]?.init as RequestInit & Record<string, unknown>;
      expect(calls[0]?.url).toBe("https://registry.npmjs.org/a");
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual([["content-type", "application/json"]]);
      expect(init.redirect).toBe("manual");
      expect(init.encodeResponseBody).toBe("manual");
      expect(init.signal).toBe(base.signal);
      expect(init.duplex).toBe("half");
      expect(init.body).not.toBe(body);
      expect(init.body).toBeInstanceOf(ReadableStream);
    }));

  it("sends a body of no declared length chunked, as it is; none, with no body", () =>
    faked((calls, lengths) => {
      const body = stream({ cancelled: false });
      void W.internet("https://registry.npmjs.org/a", { ...base, body, length: null });
      void W.internet("https://registry.npmjs.org/b", {
        ...base,
        method: "GET",
        body: null,
        length: null,
      });
      expect(lengths).toEqual([]);
      expect(calls[0]?.init.body).toBe(body);
      expect(calls[1]?.init.body).toBe(null);
      expect("duplex" in (calls[1]?.init ?? {})).toBe(false);
    }));

  it("cancels the body it piped when the platform throws at once", async () => {
    const s = { cancelled: false };
    faked(
      () => {
        expect(() =>
          W.internet("https://registry.npmjs.org/a", { ...base, body: stream(s), length: 4 }),
        ).toThrow();
      },
      { throws: true },
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(s.cancelled).toBe(true);
  });

  it("cancels the body it piped when the platform's fetch fails later, holding the piped end", async () => {
    const s = { cancelled: false };
    const sent = faked(
      () => W.internet("https://registry.npmjs.org/a", { ...base, body: stream(s), length: 4 }),
      { fails: true },
    );
    await expect(sent).rejects.toThrow("upstream hung up");
    await new Promise((r) => setTimeout(r, 5));
    expect(s.cancelled).toBe(true);
  });

  it("leaves the pipe alone when the platform answers", async () => {
    const s = { cancelled: false };
    const sent = faked(() =>
      W.internet("https://registry.npmjs.org/a", { ...base, body: stream(s), length: 4 }),
    );
    expect(await (await sent).text()).toBe("upstream");
    await new Promise((r) => setTimeout(r, 5));
    expect(s.cancelled).toBe(false);
  });
});

describe("the object's gate binding", () => {
  it.effect("carries each intercept's props to the Worker's own default fetch", () =>
    Effect.gen(function* () {
      const asked: Array<unknown> = [];
      const state = {
        exports: {
          default: (o?: { props?: Record<string, unknown> }) =>
            Effect.sync(() => {
              asked.push(o?.props);
              return {} as Cloudflare.Fetcher;
            }),
        },
      } as never;
      const props = { ...RUN, host: "job.mergeloop.internal" };
      yield* Effect.provideService(JO.gateOf(state)(props), RuntimeContext, {} as never);
      expect(asked).toEqual([props]);
    }),
  );
});

describe("the runner object's ports, as the Worker builds them", () => {
  /** The platform's context the object activated in. */
  const ACTIVATION = { activation: "the object's" } as never;

  /** A job the object holds: a rebase of the fixture PR, derived. */
  const jobOf = (): R.Job => {
    const request = requestOf("rebase");
    const d = J.derive(request, PR);
    if (d._tag !== "Job") throw new Error(d.reason);
    return { request, digest: "d", attempt: 1, acceptedAt: 0, derived: d.job } as unknown as R.Job;
  };

  /** The ports over fakes, the object holding `job`; what each fake was asked. */
  const built = (
    job: R.Job | undefined,
    o: {
      clients?: RP.Bindings["clients"];
      row?: CP.Row;
      startRefused?: JO.Own["startRefused"];
    } = {},
  ) =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const sent: Array<readonly [string, unknown]> = [];
      const sentIn: Array<unknown> = [];
      const acquires: Array<unknown> = [];
      const mints: Array<readonly [number, Scope | undefined]> = [];
      let key: string | undefined;
      let row: CP.Row | undefined = o.row;
      const client = new Proxy(
        {},
        {
          get: (_t, k) => () => {
            asked.push(String(k));
            return Effect.die("not asked here");
          },
        },
      );
      const bindings: RP.Bindings = {
        clients: o.clients ?? { jobbox: client as never, publisher: client as never },
        slots: {
          getByName: () => ({
            acquire: (req) =>
              Effect.sync(() => {
                acquires.push(req);
                return { _tag: "Acquired" } as never;
              }),
            release: () => Effect.succeed(true),
          }),
        },
        app: {
          mint: (installationId: number, scope?: Scope) =>
            Effect.sync(() => {
              mints.push([installationId, scope]);
              return Effect.fail(new Error("no token in this test"));
            }).pipe(Effect.flatten),
        } as unknown as App["Service"],
        http: {} as HttpClient.HttpClient,
        // A send runs in the platform's context: the one the ports were built in.
        queue: {
          send: (body, options) =>
            Effect.map(RuntimeContext, (runtime) => {
              sent.push([body, options]);
              sentIn.push(runtime);
            }),
        },
      };
      const own: JO.Own = {
        job: Effect.succeed(job),
        slotsKey: {
          get: Effect.sync(() => key),
          put: (k) =>
            Effect.sync(() => {
              key = k;
            }),
        },
        containers: {
          get: Effect.sync(() => row),
          update: (f) =>
            Effect.sync(() => {
              const [next, answer] = f(row ?? {});
              row = next;
              return answer;
            }),
        },
        startRefused: o.startRefused ?? (() => Effect.void),
      };
      const made = RP.make(bindings, () => Effect.succeed({} as Cloudflare.Fetcher));
      // The wake is unknown until the ports it is over are built.
      const wakeBefore = yield* made.wake;
      const ports = yield* Effect.provideService(made.ports(own), RuntimeContext, ACTIVATION);
      return {
        ports,
        wake: made.wake,
        wakeBefore,
        asked,
        sent,
        sentIn,
        acquires,
        mints,
        key: () => key,
      };
    });

  it.effect("are each the one built for it, with no check of done's given", () =>
    Effect.gen(function* () {
      const job = jobOf();
      const b = yield* built(job);
      const { ports } = b;
      expect(Object.keys(ports).sort()).toEqual([
        "containers",
        "credentials",
        "deliver",
        "github",
        "slots",
        "specOf",
      ]);
      expect("check" in ports || "handed" in ports).toBe(false);
      expect(ports.specOf).toBe(Spec.jobSpecOf);
      // The container port over the handles: a destroy asks the platform's client.
      expect(yield* ports.containers.destroyAttempt(1)).toEqual(JR.Unknown);
      expect(b.asked.length).toBeGreaterThan(0);
      // The slots port, over the slots object, its key the job's, written to the object's row.
      expect(yield* ports.slots.acquire(1, 0)).toEqual(JR.Did());
      expect(b.acquires).toHaveLength(1);
      expect(b.key()).toBe(yield* J.keyOf(job.request));
      // GitHub and its credentials, over the App: a mint of the job's installation and repository.
      yield* ports.credentials.mint("read");
      expect(b.mints).toHaveLength(1);
      expect(b.mints[0]?.[0]).toBe(job.request.installationId);
      // The deliver port over the queue, its message as text.
      const message = { who: { asker: "a" } as never, attempt: 1 };
      expect(yield* ports.deliver(message)).toEqual(JR.Did());
      expect(b.sent).toEqual([[S.encode(message), { contentType: "text" }]]);
      expect(b.sentIn).toEqual([ACTIVATION]);
    }),
  );

  /** The job the object holds, on its JobBox's run, live. */
  const runningJob = () =>
    ({
      ...jobOf(),
      phase: {
        _tag: "Running",
        run: 1,
        bootDeadline: 1e15,
        deadline: null,
        fetched: false,
        starts: 0,
      },
    }) as unknown as R.Job;

  it.effect("wake over the object's live job and row: the container is read", () =>
    Effect.gen(function* () {
      const b = yield* built(runningJob(), {
        row: { runs: { jobbox: { attempt: 1, run: 1, try: 1 } } },
      });
      yield* b.wake;
      expect(b.asked).toContain("inspect");
    }),
  );

  it.effect("tell the object of a refusal its platform reports after a start", () =>
    Effect.gen(function* () {
      const s = {
        running: false,
        info: null as unknown,
        monitors: [] as Array<(e: unknown) => void>,
      };
      const binding = {
        get running() {
          return s.running;
        },
        get images() {
          return { JobBox: "img-jobbox", Publisher: "img-publisher" };
        },
        start(options: { image?: string; labels?: Record<string, string> }) {
          s.running = true;
          s.info = { image: options.image ?? "img", labels: options.labels ?? {} };
        },
        async inspect() {
          return s.info;
        },
        async destroy() {},
        signal() {},
        async setInactivityTimeout() {},
        async interceptOutboundHttp() {},
        async interceptOutboundHttps() {},
        monitor: () => new Promise<void>((_r, reject) => s.monitors.push(reject)),
      };
      const told: Array<string> = [];
      const b = yield* built(runningJob(), {
        clients: {
          jobbox: fromContainer(() => binding as never, "JobBox"),
          publisher: fromContainer(() => binding as never, "Publisher"),
        },
        startRefused: (attempt, run) =>
          Effect.sync(() => {
            told.push(`${attempt}/${run}`);
          }),
      });
      expect(
        yield* b.ports.containers.start({
          _tag: "StartContainer",
          container: "jobbox",
          attempt: 1,
          run: 1,
          inactivityTimeoutMs: 90_000,
        }),
      ).toEqual(JR.Did());
      for (const reject of s.monitors.splice(0))
        reject(
          new Error("There is no container instance that can be provided to this Durable Object"),
        );
      yield* Effect.promise(() => new Promise((r) => setTimeout(r, 5)));
      expect(told).toEqual(["1/1"]);
    }),
  );

  it.effect("start a run's container over the job the object holds, and none without one", () =>
    Effect.gen(function* () {
      const start = {
        _tag: "StartContainer",
        container: "jobbox",
        attempt: 1,
        run: 1,
        inactivityTimeoutMs: 90_000,
      } as const;
      const running = { ...jobOf(), phase: { _tag: "Running", run: 1 } } as unknown as R.Job;
      const held = yield* built(running);
      // The record is on the run: the platform's client is asked what runs.
      yield* held.ports.containers.start(start);
      expect(held.asked).toContain("inspect");
      const none = yield* built(undefined);
      expect(yield* none.ports.containers.start(start)).toEqual(JR.DidNot());
      expect(none.asked).toEqual([]);
    }),
  );

  it.effect("read the job the object holds: holding none, they ask nothing", () =>
    Effect.gen(function* () {
      const b = yield* built(undefined);
      expect(yield* b.ports.slots.acquire(1, 0)).toEqual(JR.Unknown);
      expect((yield* b.ports.credentials.mint("read"))._tag).toBe("DidNot");
      expect([b.acquires, b.mints]).toEqual([[], []]);
      // The wake is unknown until the ports are built; then it is the wake over them: no record,
      // the box left alone.
      expect(b.wakeBefore).toEqual(JR.Unknown);
      expect(yield* b.wake).toEqual(JR.Did(false));
    }),
  );
});

describe("the platform's keeping of the proxy's writes", () => {
  it("is handed each write, waits for it, and is left nothing that rejects", async () => {
    const kept: Array<Promise<unknown>> = [];
    const keep = W.waitUntilOf({ raw: { waitUntil: (p) => void kept.push(p) } });
    // A first try of a write that fails, its caller to try again.
    const failed = Promise.reject(new Error("the object was reset"));
    failed.catch(() => {});
    keep(failed);
    // One still going.
    const going = Promise.withResolvers<void>();
    keep(going.promise);
    expect(kept).toHaveLength(2);
    await expect(kept[0]).resolves.toBeUndefined();
    let settled = false;
    void kept[1]?.then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(settled).toBe(false);
    going.resolve();
    await new Promise((r) => setTimeout(r, 5));
    expect(settled).toBe(true);
  });
});
