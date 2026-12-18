// The Sandbox Worker's default fetch and the runner object's ports as the Worker builds them, over
// fakes: a request with no props, or props that name no run, gets the gate's bare 404 and reaches
// no runner, through the Worker's own fetch; the model proxy's host answers one fixed refusal, its
// request's body let go of; and the object's ports are each the one built for it, done's check
// given by none of them.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { describe, expect, it } from "@effect/vitest";
import type { App } from "@mergeloop/github";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as GF from "../src/gateFetch.ts";
import * as JR from "../src/JobRunner.ts";
import type * as JO from "../src/JobRunnerObject.ts";
import * as RP from "../src/runnerPorts.ts";
import * as S from "../src/sender.ts";
import * as Spec from "../src/spec.ts";
import * as W from "../src/Worker.ts";

/** A runner that passes every grant, and dies at anything else. */
const runnerOf = (log: Array<string>): GF.Runner<unknown> => {
  const no = () => Effect.die("not asked here");
  return {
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
      const gate = W.gateOf(namespace(log));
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

  it.effect("refuses the model proxy's host with one fixed answer, its body let go of", () =>
    Effect.gen(function* () {
      const log: Array<string> = [];
      const gate = W.gateOf(namespace(log), () => Promise.reject(new Error("no internet here")));
      const s = { cancelled: false };
      const body = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(new Uint8Array(4)),
        cancel: () => {
          s.cancelled = true;
        },
      });
      const response = yield* served(
        gate,
        { ...RUN, host: "models.mergeloop.internal" },
        new Request("http://models.mergeloop.internal/anthropic/v1/messages", {
          method: "POST",
          body,
          headers: { "content-type": "application/json" },
          duplex: "half",
        } as RequestInit),
      );
      expect([response.status, yield* Effect.promise(() => response.text())]).toEqual([
        W.MODELS_REFUSED.status,
        W.MODELS_REFUSED.body,
      ]);
      expect(log).toContain("runner fake-runner-key");
      expect(s.cancelled).toBe(true);
    }),
  );
});

describe("the runner object's ports, as the Worker builds them", () => {
  it.effect("are each the one built for it, with no check of done's given", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const sent: Array<string> = [];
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
        clients: { jobbox: client as never, publisher: client as never },
        slots: { getByName: () => ({}) as never },
        app: {} as App["Service"],
        http: {} as HttpClient.HttpClient,
        queue: {
          send: (body) =>
            Effect.sync(() => {
              sent.push(body);
            }),
        },
      };
      const own: JO.Own = {
        job: Effect.succeed(undefined),
        slotsKey: { get: Effect.succeed(undefined), put: () => Effect.void },
        containers: { get: Effect.succeed(undefined), update: () => Effect.die("no") },
      };
      const ports = yield* Effect.provideService(
        RP.make(bindings, () => Effect.die("no gate here"))(own),
        RuntimeContext,
        {} as never,
      );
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
      expect(asked.length).toBeGreaterThan(0);
      // The deliver port over the queue.
      const message = { who: { asker: "a" } as never, attempt: 1 };
      expect(yield* ports.deliver(message)).toEqual(JR.Did());
      expect(sent).toEqual([S.encode(message)]);
    }),
  );
});
