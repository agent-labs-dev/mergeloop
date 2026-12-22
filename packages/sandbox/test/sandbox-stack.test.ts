// What the Sandbox Worker's stack builds the runners and the proxy over: the proxy's credential,
// the workspace's of the installation the props' runner holds; each image's client over the
// object's one container, with no environment of the image's own; the runner's word of its job's
// installation; the slots' cron round; and the runner object's construction, as `implementation`
// hands it to the platform.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { describe, expect, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as JO from "../src/JobRunnerObject.ts";
import * as JSO from "../src/JobSlotsObject.ts";
import type * as R from "../src/runner.ts";
import { requestOf } from "../src/testing.ts";
import * as W from "../src/Worker.ts";

describe("the proxy's credential", () => {
  const key = Redacted.make("fake-api-key");
  const over = (installation: number | undefined, looked: Array<string>, asked: Array<string>) =>
    W.credentialOf(
      {
        getByName: (k) => {
          looked.push(k);
          return { installation: () => Effect.succeed(installation) };
        },
      },
      (id, provider) =>
        Effect.sync(() => {
          asked.push(`${id} ${provider}`);
          return { kind: "apiKey" as const, key };
        }),
    );

  it.effect("is the workspace's of the installation the key's runner holds, at each call", () =>
    Effect.gen(function* () {
      const looked: Array<string> = [];
      const asked: Array<string> = [];
      const credential = over(12, looked, asked);
      expect(yield* credential("k1", "openai")).toEqual({ kind: "apiKey", key });
      yield* credential("k1", "anthropic");
      expect(looked).toEqual(["k1", "k1"]);
      expect(asked).toEqual(["12 openai", "12 anthropic"]);
    }),
  );

  it.effect("is none, the workspace not asked, where the runner holds no job", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      expect(yield* over(undefined, [], asked)("k1", "openai")).toBeNull();
      expect(asked).toEqual([]);
    }),
  );

  it.effect("fails where the runner cannot be reached, the workspace not asked", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const credential = W.credentialOf(
        {
          getByName: () => {
            throw new Error("no stub");
          },
        },
        () => Effect.sync(() => void asked.push("asked")).pipe(Effect.as(null)),
      );
      yield* Effect.flip(credential("k1", "openai"));
      expect(asked).toEqual([]);
    }),
  );
});

describe("each image's client", () => {
  it.effect(
    "starts its own image in the object's container, with no environment but its start's",
    () =>
      Effect.gen(function* () {
        const starts: Array<{ image?: string; env?: Record<string, string> }> = [];
        const container = {
          running: false,
          images: { JobBox: "img-jobbox", Publisher: "img-publisher" },
          start: (options: { image?: string; env?: Record<string, string> }) => {
            starts.push(options);
          },
        };
        // What Alchemy binds for a Container's starts sits in the Worker's env; the clients never
        // read it.
        const clients = JO.clientsOf(
          { raw: { container } as never },
          {
            jobbox: "JobBox",
            publisher: "Publisher",
          },
        );
        yield* Effect.ignore(clients.jobbox.start({ env: {} } as never));
        yield* Effect.ignore(clients.publisher.start({ env: {} } as never));
        expect(starts.map((s) => [s.image, s.env])).toEqual([
          ["img-jobbox", {}],
          ["img-publisher", {}],
        ]);
      }).pipe(Effect.provideService(RuntimeContext, {} as never)),
  );
});

describe("the runner's word of its job's installation", () => {
  it.effect("is the held job's request's, read at each call, and none with none held", () =>
    Effect.gen(function* () {
      let job: R.Job | undefined;
      const installation = JO.installationOf({ job: Effect.sync(() => job) });
      expect(yield* installation()).toBeUndefined();
      const request = requestOf("rebase");
      job = { request } as unknown as R.Job;
      expect(yield* installation()).toBe(request.installationId);
    }),
  );
});

describe("the slots' cron", () => {
  it.effect(
    "is one round of the one object's reconcile, by its name, looked up only when run",
    () =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const report = { released: [], kept: [], abandoned: [] } as never;
        const round = JSO.round({
          getByName: (name) => {
            asked.push(`lookup ${name}`);
            return {
              reconcile: () =>
                Effect.sync(() => {
                  asked.push("reconcile");
                  return report;
                }),
            };
          },
        });
        expect(asked).toEqual([]);
        expect(yield* round).toBe(report);
        expect(asked).toEqual([`lookup ${JSO.NAME}`, "reconcile"]);
      }),
  );
});

describe("the runner object's construction", () => {
  /** A Container as the object binds it: yielding it records the binding. */
  const image = (id: string, bound: Array<string>) =>
    Object.assign(
      Effect.sync(() => {
        bound.push(id);
      }),
      { "~alchemy/Id": id },
    );
  const bindings = {
    slots: { getByName: () => ({}) },
    app: { mint: () => Effect.die("not asked here") },
    http: {},
    queue: { send: () => Effect.void },
  } as unknown as Parameters<typeof JO.boundOf>[0];

  it.effect("binds what the Worker binds and both images to its class, activating nothing", () =>
    Effect.gen(function* () {
      const bound: Array<string> = [];
      let asked = 0;
      const activation = yield* JO.build(
        Effect.sync(() => {
          asked++;
          return bindings;
        }),
        { jobbox: image("JobBox", bound), publisher: image("Publisher", bound) },
      ).pipe(
        Effect.provideService(Cloudflare.DurableObjectState, {
          raw: {
            get container() {
              throw new Error("the container is not reached while binding");
            },
          },
          exports: {},
        } as never),
      );
      expect([asked, bound]).toEqual([1, ["JobBox", "Publisher"]]);
      expect(Effect.isEffect(activation)).toBe(true);
    }),
  );

  it.effect("starts each image by its own id, in the object's one container", () =>
    Effect.gen(function* () {
      const starts: Array<string | undefined> = [];
      const container = {
        running: false,
        images: { JobBox: "img-jobbox", Publisher: "img-publisher" },
        start: (options: { image?: string }) => {
          starts.push(options.image);
        },
      };
      const all = JO.boundOf(
        bindings,
        { jobbox: { "~alchemy/Id": "JobBox" }, publisher: { "~alchemy/Id": "Publisher" } },
        { raw: { container } as never },
      );
      expect(all.queue).toBe(bindings.queue);
      yield* Effect.ignore(all.clients.jobbox.start({ env: {} } as never));
      yield* Effect.ignore(all.clients.publisher.start({ env: {} } as never));
      expect(starts).toEqual(["img-jobbox", "img-publisher"]);
    }).pipe(Effect.provideService(RuntimeContext, {} as never)),
  );

  it.effect(
    "answers each call as its runner, its alarm after the wake, its installation at each call",
    () =>
      Effect.gen(function* () {
        const order: Array<string> = [];
        let job: R.Job | undefined;
        const call = (name: string) => () =>
          Effect.sync(() => {
            order.push(name);
          });
        const own: Record<string | symbol, unknown> = {
          job: Effect.sync(() => job),
          alarm: Effect.sync(() => {
            order.push("runner alarm");
          }),
          status: Effect.succeed("status"),
          meter: new Proxy({}, { get: (_t, k) => call(`meter ${String(k)}`) }),
        };
        const runner = new Proxy(own, { get: (t, k) => (k in t ? t[k] : call(String(k))) });
        const shape = JO.shapeOf(runner as never, {
          alarm: Effect.sync(() => {
            order.push("wake");
          }),
        });
        yield* shape.alarm();
        expect(order).toEqual(["wake", "runner alarm"]);
        expect(yield* shape.status()).toBe("status");
        expect(yield* shape.installation()).toBeUndefined();
        const request = requestOf("rebase");
        job = { request } as unknown as R.Job;
        expect(yield* shape.installation()).toBe(request.installationId);
        order.length = 0;
        const calls = [
          "start",
          "cancel",
          "ack",
          "result",
          "grant",
          "responseBytes",
          "denied",
          "spec",
          "uploadStream",
          "done",
          "publisher",
          "publisherMay",
          "readStream",
          "confirm",
          "reconcile",
          "destroy",
        ] as const;
        for (const c of calls) yield* (shape[c] as () => Effect.Effect<unknown>)();
        expect(order).toEqual([...calls]);
        // The proxy's record: each of its calls the runner's access or meter.
        order.length = 0;
        const record = [
          "proxyAccess",
          "proxyAdmit",
          "proxyWithdraw",
          "proxySettle",
          "proxyCut",
          "proxyAnswered",
          "proxyEvent",
          "proxyEnded",
        ] as const;
        for (const c of record) yield* (shape[c] as () => Effect.Effect<unknown>)();
        expect(order).toEqual([
          "access",
          "meter admit",
          "meter withdraw",
          "meter settle",
          "meter cut",
          "meter answered",
          "meter event",
          "meter ended",
        ]);
      }),
  );
});
