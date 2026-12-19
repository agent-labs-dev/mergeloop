// The model proxy behind the gate, through the Sandbox Worker's own gate (`Worker.gateOf`), over a
// runner kept in memory as the object keeps it (`JobRunnerObject.proxyCalls`) and a fake provider:
// a container that hangs up while its body is read, while its call waits for admission, or while
// the provider's call is in flight, ends with no error logged, nothing of
// it left in flight in the record; the platform keeps the proxy's writes, by default its own
// keeping of the request; the providers are the platform's own fetch, by default; and one bound on
// request bodies is shared by every call the isolate serves, counted by each call's job.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { describe, expect, it } from "@effect/vitest";
import { Bodies, type Credential } from "@mergeloop/proxy";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as JR from "../src/JobRunner.ts";
import * as JO from "../src/JobRunnerObject.ts";
import * as Meter from "../src/meter.ts";
import { harness, requestOf } from "../src/testing.ts";
import * as W from "../src/Worker.ts";

const caller = { attempt: 1, run: 1 };
const KEY = "fake-runner-key";
const credential: Credential = { kind: "apiKey", key: Redacted.make("fake-provider-key") };
const text = (s: string) => new TextEncoder().encode(s);
const turn = (ms: number) => Effect.promise(() => new Promise((r) => setTimeout(r, ms)));

/** A provider's streamed answer: ten tokens read, five written. */
const answered = () =>
  new Response(
    text(
      `${[
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ].join("\n\n")}\n\n`,
    ),
    { headers: { "content-type": "text/event-stream" } },
  );

/** A job granted the proxy, its JobBox running; a gate over it; what it logged. */
const world = (
  o: {
    models?: Partial<W.ModelsDeps>;
    admit?: (go: Effect.Effect<unknown>) => Effect.Effect<unknown>;
    settle?: (go: Effect.Effect<unknown>) => Effect.Effect<unknown, unknown>;
    /** Each lookup of a runner by key, and each of the record's calls, as they are made. */
    seen?: Array<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const h = harness();
    const runner = yield* JR.make(h.storage, h.alarm, h.ports);
    yield* runner.start(requestOf("fix"));
    yield* runner.spec(caller);
    const access = yield* runner.access(caller);
    if (access === undefined) throw new Error("no access");
    const record = JO.proxyCalls(runner);
    const object = {
      grant: () => Effect.succeed({ _tag: "Pass" as const }),
      responseBytes: () => Effect.succeed(true),
      denied: () => Effect.succeed(true),
      ...record,
      proxyAdmit: ((...a: Parameters<typeof record.proxyAdmit>) =>
        o.admit === undefined
          ? record.proxyAdmit(...a)
          : o.admit(record.proxyAdmit(...a))) as typeof record.proxyAdmit,
      proxySettle: ((...a: Parameters<typeof record.proxySettle>) =>
        o.settle === undefined
          ? record.proxySettle(...a)
          : o.settle(record.proxySettle(...a))) as unknown as typeof record.proxySettle,
    } as unknown as ReturnType<W.RunnerNamespace["getByName"]>;
    const seen = o.seen;
    const counted =
      seen === undefined
        ? object
        : (Object.fromEntries(
            Object.entries(object).map(([k, f]) => [
              k,
              k.startsWith("proxy")
                ? (...a: Array<never>) =>
                    Effect.suspend(() => {
                      seen.push(`call ${k}`);
                      return (f as (...a: Array<never>) => Effect.Effect<unknown>)(...a);
                    })
                : f,
            ]),
          ) as typeof object);
    const logs: Array<string> = [];
    const gate = W.gateOf(
      {
        getByName: (key) => {
          o.seen?.push(`lookup ${key}`);
          return counted;
        },
      },
      {
        credential: () => Effect.succeed(credential),
        fetch: async () => answered(),
        waitUntil: Effect.succeed(() => {}),
        ...o.models,
      },
      () => Promise.reject(new Error("no internet here")),
    );
    const served = (request: Request) =>
      gate(
        {
          role: "job",
          key: KEY,
          nonce: "1/1",
          host: "models.mergeloop.internal",
          repo: "o/r",
          agent: true,
        },
        request,
      ).pipe(
        Effect.provideService(References.MinimumLogLevel, "All"),
        Effect.provide(
          Logger.layer([
            Logger.make((l) => {
              logs.push(Logger.formatLogFmt.log(l));
            }),
          ]),
        ),
      );
    return { h, runner, access, served, logs };
  });

/** A call's body, for the run's model. */
const bodyOf = (model: string) =>
  JSON.stringify({
    model,
    max_tokens: 1024,
    stream: true,
    messages: [{ role: "user", content: "hi" }],
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  });

/** The container's request, its body `body` of the declared `length`, its signal `signal`. */
const call = (
  token: string,
  body: string | ReadableStream<Uint8Array>,
  length: number,
  signal: AbortSignal = new AbortController().signal,
) =>
  new Request("http://models.mergeloop.internal/anthropic/v1/messages?beta=true", {
    method: "POST",
    body,
    signal,
    headers: {
      "content-type": "application/json",
      "content-length": String(length),
      "x-api-key": token,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "claude-code-20250219",
      accept: "application/json",
      "x-app": "cli",
    },
    duplex: "half",
  } as RequestInit);

/** A body that sends nothing until it is cancelled; whether it was read at all. */
const stalled = () => {
  const s = { pulled: false };
  const body = new ReadableStream<Uint8Array>({
    pull: () => {
      s.pulled = true;
      return new Promise<void>(() => {});
    },
  });
  return { s, body };
};

describe("a container that hangs up on a call to the proxy", () => {
  for (const stage of [
    "as its body is read",
    "waiting for admission",
    "with the provider's call in flight",
  ] as const)
    it.live(`${stage}: no error logged, nothing left in flight`, () =>
      Effect.gen(function* () {
        const hangUp = new AbortController();
        const admitted = Promise.withResolvers<void>();
        const sent = Promise.withResolvers<void>();
        const w = yield* world({
          admit:
            stage === "waiting for admission"
              ? (go) =>
                  Effect.andThen(
                    Effect.promise(() => {
                      hangUp.abort();
                      return admitted.promise;
                    }),
                    go,
                  )
              : undefined,
          models: {
            fetch: (_url, init) =>
              new Promise<Response>((_resolve, reject) => {
                sent.resolve();
                init.signal?.addEventListener("abort", () =>
                  reject(new DOMException("aborted", "AbortError")),
                );
              }),
          },
        });
        const body = bodyOf(w.access.model);
        const request =
          stage === "as its body is read"
            ? call(w.access.token, stalled().body, text(body).length, hangUp.signal)
            : call(w.access.token, body, text(body).length, hangUp.signal);
        const serving = Effect.runFork(w.served(request));
        if (stage === "as its body is read") {
          yield* turn(10);
          hangUp.abort();
        }
        if (stage === "waiting for admission") {
          yield* turn(10);
          admitted.resolve();
        }
        if (stage === "with the provider's call in flight") {
          yield* Effect.promise(() => sent.promise);
          hangUp.abort();
        }
        yield* Effect.promise(() => new Promise((r) => serving.addObserver(() => r(undefined))));
        // The record's writes past the hang-up, given their turn.
        yield* turn(50);
        expect(
          w.logs.filter((l) => l.includes("level=ERROR")),
          stage,
        ).toEqual([]);
        expect(Meter.keptFor(yield* w.h.storage.meter, 1).inFlight.size, stage).toBe(0);
      }),
    );
});

describe("the proxy behind the Worker's gate, by default", () => {
  it.live("keeps its writes with the platform, and sends to the providers by its fetch", () =>
    Effect.gen(function* () {
      const kept: Array<Promise<unknown>> = [];
      const sent: Array<string> = [];
      const was = globalThis.fetch;
      globalThis.fetch = (async (url: string) => {
        sent.push(String(url));
        return answered();
      }) as typeof fetch;
      try {
        const w = yield* world({ models: { fetch: undefined, waitUntil: undefined } });
        const body = bodyOf(w.access.model);
        const response = yield* w.served(call(w.access.token, body, text(body).length)).pipe(
          Effect.provideService(Cloudflare.WorkerExecutionContext, {
            raw: { waitUntil: (p: Promise<unknown>) => void kept.push(p) },
          } as never),
        );
        yield* Effect.promise(() => response.text());
        yield* turn(20);
        expect(sent).toEqual(["https://api.anthropic.com/v1/messages?beta=true"]);
        expect(kept.length).toBeGreaterThan(0);
      } finally {
        globalThis.fetch = was;
      }
    }),
  );
});

describe("the isolate's bound on request bodies", () => {
  it.live("is one for every call, counted by each call's job", () =>
    Effect.gen(function* () {
      const jobs: Array<string> = [];
      const real = new Bodies();
      const bodies = {
        acquire: (job: string, n: number, signal?: AbortSignal) => {
          jobs.push(job);
          return real.acquire(job, n, signal);
        },
      } as unknown as Bodies;
      const w = yield* world({ models: { bodies } });
      for (let i = 0; i < 2; i++) {
        const body = bodyOf(w.access.model);
        const response = yield* w.served(call(w.access.token, body, text(body).length));
        yield* Effect.promise(() => response.text());
      }
      expect(jobs).toEqual([KEY, KEY]);
    }),
  );

  it.live("made once: a second large body of the same job waits for room the first holds", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const w = yield* world({
        models: {
          fetch: async (url) => {
            sent.push(url);
            return answered();
          },
        },
      });
      const big = 7_000_000;
      const hangUp = new AbortController();
      // The first holds its room, its body never sent.
      const first = Effect.runFork(
        w.served(call(w.access.token, stalled().body, big, hangUp.signal)),
      );
      yield* turn(20);
      // The second's body is whole, and as large: only room for it stands between it and the
      // provider.
      const shell = bodyOf(w.access.model).replace('"hi"', '"PAD"');
      const whole = shell.replace("PAD", "x".repeat(big - text(shell).length + 3));
      const second = Effect.runFork(w.served(call(w.access.token, whole, text(whole).length)));
      // Room for it never comes while the first holds its own: a second of waiting reaches no
      // provider. With a bound of its own, it would.
      for (let i = 0; i < 100 && sent.length === 0; i++) yield* turn(10);
      expect(sent).toEqual([]);
      hangUp.abort();
      for (const f of [first, second])
        yield* Effect.promise(() => new Promise((r) => f.addObserver(() => r(undefined))));
      expect(sent).toHaveLength(1);
    }),
  );
});

describe("the object's calls for the proxy's record", () => {
  it.effect("are each its runner's own", () =>
    Effect.gen(function* () {
      const log: Array<string> = [];
      const said =
        (name: string) =>
        (...a: Array<unknown>) =>
          Effect.sync(() => {
            log.push(`${name} ${JSON.stringify(a)}`);
          });
      const calls = JO.proxyCalls({
        access: said("access"),
        meter: {
          admit: said("admit"),
          withdraw: said("withdraw"),
          settle: said("settle"),
          cut: said("cut"),
          answered: said("answered"),
          event: said("event"),
          ended: said("ended"),
        },
      } as never);
      yield* calls.proxyAccess(caller);
      yield* calls.proxyAdmit(caller, "generation", "usd", 1, 2);
      yield* calls.proxyWithdraw(caller, 2);
      yield* calls.proxySettle(caller, 3, 0.5);
      yield* calls.proxyCut(caller, 3);
      yield* calls.proxyAnswered(caller, "model-response");
      yield* calls.proxyEvent(caller, { kind: "proxy-cap", cap: "spend" });
      yield* calls.proxyEnded(caller);
      const c = JSON.stringify(caller);
      expect(log).toEqual([
        `access [${c}]`,
        `admit [${c},"generation","usd",1,2]`,
        `withdraw [${c},2]`,
        `settle [${c},3,0.5]`,
        `cut [${c},3]`,
        `answered [${c},"model-response"]`,
        `event [${c},{"kind":"proxy-cap","cap":"spend"}]`,
        `ended [${c}]`,
      ]);
    }),
  );
});

describe("the proxy's record, through the Worker's gate", () => {
  it.live("looks the props' runner up anew for each of its calls", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const w = yield* world({ seen });
      const body = bodyOf(w.access.model);
      const response = yield* w.served(call(w.access.token, body, text(body).length));
      yield* Effect.promise(() => response.text());
      yield* turn(20);
      const calls = seen.filter((s) => s.startsWith("call"));
      const lookups = seen.filter((s) => s.startsWith("lookup"));
      expect(calls.length).toBeGreaterThan(2);
      expect(lookups.every((l) => l === `lookup ${KEY}`)).toBe(true);
      // A lookup of its own for each record call, the gate's own beside them.
      expect(lookups.length).toBeGreaterThan(calls.length);
    }),
  );

  it.live(
    "kept by the platform by default, leaves it nothing that rejects when a write fails",
    () =>
      Effect.gen(function* () {
        const kept: Array<Promise<unknown>> = [];
        let settles = 0;
        const w = yield* world({
          models: { waitUntil: undefined },
          // The settle's first try fails, as an object reset mid-call would fail it.
          settle: (go) => (++settles === 1 ? Effect.fail(new Error("the object was reset")) : go),
        });
        const body = bodyOf(w.access.model);
        const response = yield* w.served(call(w.access.token, body, text(body).length)).pipe(
          Effect.provideService(Cloudflare.WorkerExecutionContext, {
            raw: { waitUntil: (p: Promise<unknown>) => void kept.push(p) },
          } as never),
        );
        yield* Effect.promise(() => response.text());
        yield* turn(50);
        expect(settles).toBeGreaterThan(1);
        expect(kept.length).toBeGreaterThan(0);
        const settled = yield* Effect.promise(() => Promise.allSettled(kept));
        expect(settled.filter((r) => r.status === "rejected")).toEqual([]);
        expect(Meter.keptFor(yield* w.h.storage.meter, 1).inFlight.size).toBe(0);
      }),
  );
});
