// The Sandbox Worker's own handlers, as Alchemy builds them for workerd, run here over bindings of
// the test's own: its cron runs one logged round of the slots object's reconcile, and its fetch
// serves the model proxy with the credential of the installation the props' runner holds.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironmentService";
import { fromDurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import {
  fromExecutionContext,
  WorkerExecutionContext,
} from "@alchemy.run/cloudflare/Workers/WorkerRuntime";
import { describe, expect, it } from "@effect/vitest";
import { durableStorage } from "@mergeloop/sandbox/testing";
import { apiKeySecret } from "@mergeloop/vault";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { makeDurableObjectInstance } from "alchemy/Workers/DurableObjectBridge";
import { getWorkerExport } from "alchemy/Workers/Worker";
import { processEvent } from "alchemy/Workers/WorkerBridge";
import { workerdBuildOptions } from "alchemy/Workers/Workerd/WorkerBridge";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as ContextOf from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import SandboxLive from "../src/Sandbox.ts";
import { SECRET_KEY } from "../src/Secrets.ts";

const KEY = "ZmFrZS10ZXN0LWtleS1mYWtlLXRlc3Qta2V5LWZha2U=";
const TOKEN = "job_fake-token-fake-token-fake-token-fake-token";
const RUNNER = "fake-runner-key";

/** The Worker as Alchemy builds it: its handlers, and its runtime's context. */
interface Built {
  readonly export: Record<
    string,
    (
      input: unknown,
      env: unknown,
      ctx: unknown,
    ) => readonly [Effect.Effect<unknown>, Context.Context<never>]
  >;
  readonly runtimeContext: unknown;
}

/** An object namespace: each call recorded, each answered as `answers` says. */
const namespace = (label: string, asked: Array<string>, answers: Record<string, unknown>) => {
  const stub = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method) => async () => {
          asked.push(`${label} ${name} ${String(method)}`);
          return answers[String(method)];
        },
      },
    );
  return { getByName: stub, idFromName: (name: string) => name, get: stub };
};

/** What the bindings were asked, since the last test cleared it. */
const asked: Array<string> = [];
/** The database's reads, each statement with its parameters, since the last test cleared them. */
const reads: Array<{ readonly sql: string; readonly params: ReadonlyArray<unknown> }> = [];

/**
 * The Worker's default export, built over bindings of the test's own. Alchemy keeps one build of an
 * entrypoint for the process, so every test shares it and clears `asked` first.
 */
const built = () =>
  Effect.gen(function* () {
    asked.length = 0;
    reads.length = 0;
    const env = {
      ALCHEMY_PHASE: "runtime",
      ALCHEMY_STACK_NAME: "MergeLoop",
      ALCHEMY_STAGE: "prod",
      ALCHEMY_CLOUDFLARE_ACCOUNT_ID: "0",
      MERGELOOP_DEV_ROUTES: "false",
      [SECRET_KEY]: KEY,
      JobSlots: namespace("slots", asked, {
        reconcile: { released: [], kept: [], abandoned: [] },
      }),
      JobRunner: namespace("runner", asked, {
        grant: { _tag: "Pass" },
        proxyAccess: {
          token: TOKEN,
          running: true,
          deadline: Date.now() + 3_600_000,
          provider: "anthropic",
          model: "claude-opus-5-5",
        },
        installation: 12,
      }),
      // The vault reads no rows: the workspace keeps no credential. What it was asked, kept.
      Database: {
        prepare: (sql: string) => ({
          bind: (...params: Array<unknown>) => {
            reads.push({ sql, params });
            return { all: async () => ({ results: [] }), raw: async () => [] };
          },
          all: async () => ({ results: [] }),
          raw: async () => [],
        }),
      },
      JobResults: { send: async () => undefined },
      LoginRenewals: namespace("writer", asked, {}),
    };
    const exportOf = (exportName: string) =>
      getWorkerExport(
        {
          entrypoint: SandboxLive as never,
          stack: { name: "MergeLoop", stage: "prod" },
          exportName,
        },
        {
          platform: workerdBuildOptions.platform,
          env: Effect.succeed(env),
          extra: (e: Record<string, unknown>) =>
            Layer.succeed(CloudflareEnvironment, {
              account: e.ALCHEMY_CLOUDFLARE_ACCOUNT_ID,
            } as never),
        } as never,
      );
    const exported = exportOf("default");
    /**
     * One handler's invocation, as workerd's bridge runs it (`processEvent`): the built Worker's
     * handler, with the event's execution context; a handler the Worker does not export fails.
     */
    const invoke = (handler: string, input: unknown, ctx: object) =>
      Effect.promise(
        () =>
          processEvent(exported.build, {
            makeEffect: (built: Built) => {
              const run = built.export[handler];
              if (run === undefined) throw new Error(`the Worker exports no ${handler} handler`);
              return run(input, env, ctx);
            },
            services: (built: Built) =>
              Layer.mergeAll(
                Layer.succeed(WorkerExecutionContext, fromExecutionContext(ctx as never, env)),
                Layer.succeed(RuntimeContext, built.runtimeContext as never),
              ),
            waitUntil: () => {},
            onExit: (exit: Exit.Exit<unknown, unknown>) =>
              Exit.isSuccess(exit) ? exit.value : Promise.reject(Cause.squash(exit.cause)),
          } as never) as Promise<unknown>,
      );
    /** The runners' object, activated as the platform activates one, over storage in memory. */
    const runnerObject = Effect.promise(async () => {
      const object = makeDurableObjectInstance({
        build: exportOf("JobRunner").build,
        services: ContextOf.make(
          Cloudflare.DurableObjectState,
          fromDurableObjectState({
            id: { toString: () => RUNNER },
            storage: durableStorage(),
            container: {
              running: false,
              images: { JobBox: "img-jobbox", Publisher: "img-publisher" },
            },
            exports: {},
            blockConcurrencyWhile: (f: () => Promise<unknown>) => f(),
            waitUntil: () => {},
          } as never),
        ),
        waitUntil: () => {},
        dispatch: "proxy",
        gate: (run: () => Promise<unknown>) => run(),
      } as never) as {
        instance: Promise<{ instance: Record<string, (...a: Array<unknown>) => unknown> }>;
      };
      return (await object.instance).instance;
    });
    return { asked, reads, invoke, runnerObject };
  });

describe("the Sandbox Worker's handlers", () => {
  it.live("its cron runs one round of the slots object's reconcile, logged", () =>
    Effect.gen(function* () {
      const w = yield* built();
      const logs: Array<string> = [];
      const was = console.log;
      console.log = (...a: Array<unknown>) => void logs.push(a.map(String).join(" "));
      try {
        yield* w.invoke(
          "scheduled",
          { cron: "*/10 * * * *", scheduledTime: 0, noRetry() {} },
          { waitUntil() {}, passThroughOnException() {} },
        );
      } finally {
        console.log = was;
      }
      expect(w.asked).toEqual(["slots global reconcile"]);
      expect(logs.some((l) => l.includes("slots-reconcile: done"))).toBe(true);
    }),
  );

  it.live("its fetch asks the props' runner whose installation the credential is for", () =>
    Effect.gen(function* () {
      const w = yield* built();
      // A call as Claude Code makes it (`packages/sandbox/test/models-gate.test.ts`).
      const body = JSON.stringify({
        model: "claude-opus-5-5",
        max_tokens: 1024,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
      });
      const request = new Request(
        "http://models.mergeloop.internal/anthropic/v1/messages?beta=true",
        {
          method: "POST",
          body,
          headers: {
            "content-type": "application/json",
            "content-length": String(new TextEncoder().encode(body).length),
            "x-api-key": TOKEN,
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "claude-code-20250219",
            accept: "application/json",
            "x-app": "cli",
          },
        },
      );
      const props = {
        role: "job",
        key: RUNNER,
        nonce: "1/1",
        host: "models.mergeloop.internal",
        repo: "o/r",
        agent: true,
      };
      const response = (yield* w.invoke("fetch", request, {
        props,
        waitUntil() {},
        passThroughOnException() {},
      })) as Response;
      expect(w.asked).toContain(`runner ${RUNNER} installation`);
      // The vault was asked for that installation's key for the job's provider, and no other.
      const scopes = reads
        .flatMap((r) => r.params)
        .filter((p) => String(p).startsWith("installation:"));
      expect(new Set(scopes)).toEqual(new Set(["installation:12"]));
      expect(reads.flatMap((r) => r.params)).toContain(apiKeySecret("anthropic"));
      // The workspace keeps none: the proxy's own answer, sending nothing.
      expect(response.status).toBe(401);
    }),
  );

  it.live("its runners' object is the one built for it, activated over its own storage", () =>
    Effect.gen(function* () {
      const w = yield* built();
      const object = yield* w.runnerObject;
      // Its calls are its shape's own: each an Effect of the object's.
      const installation = object.installation?.() as Effect.Effect<number | undefined>;
      expect(yield* installation).toBeUndefined();
      expect(typeof object.start).toBe("function");
    }),
  );
});
