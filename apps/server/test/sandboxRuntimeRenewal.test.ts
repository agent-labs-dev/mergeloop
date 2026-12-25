// A model call through the Sandbox Worker's own fetch, as Alchemy builds it for workerd, for a
// workspace whose ChatGPT login is due for renewal: the credential the proxy reads asks the
// installation's login writer object, through its binding, and no renewal is made in the isolate.
// The vault is in memory, seeded with the login; the writer answers that it could not renew, so
// nothing is sent anywhere and the call is refused.
import { readFileSync } from "node:fs";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironmentService";
import {
  fromExecutionContext,
  WorkerExecutionContext,
} from "@alchemy.run/cloudflare/Workers/WorkerRuntime";
import { describe, expect, it } from "@effect/vitest";
import { CHATGPT_LOGIN, Scope, SecretRows, Vault } from "@mergeloop/vault";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { getWorkerExport } from "alchemy/Workers/Worker";
import { processEvent } from "alchemy/Workers/WorkerBridge";
import { workerdBuildOptions } from "alchemy/Workers/Workerd/WorkerBridge";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { vi } from "vitest";
import { jwt } from "../../../packages/handlers/test/fixtures/providers/cases.ts";
import { SECRET_KEY } from "../src/Secrets.ts";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const TOKEN = "job_fake-token-fake-token-fake-token-fake-token";
const RUNNER = "fake-runner-key";

// The vault's rows, in memory and seeded below, in place of the database's.
const rows = vi.hoisted(() => ({ layer: undefined as unknown }));
vi.mock("../src/Services.ts", async (original) => ({
  ...(await original<typeof import("../src/Services.ts")>()),
  storesOn: () => rows.layer,
}));

import SandboxLive from "../src/Sandbox.ts";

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

/** Codex's recorded call, as the job's CLI makes it with the job's token. */
const codexCall = () => {
  const recordings = new URL("../../../packages/proxy/recordings/", import.meta.url);
  const run = JSON.parse(
    readFileSync(new URL("codex-openai-reasoned.json", recordings), "utf8"),
  ) as {
    model: string;
    requests: Array<{
      method: string;
      path: string;
      headers: Record<string, string>;
      body: string;
    }>;
  };
  const r = run.requests.findLast((q) => q.method === "POST");
  if (r === undefined) throw new Error("no recorded call");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.headers)) headers[k.toLowerCase()] = v;
  headers.authorization = `Bearer ${TOKEN}`;
  delete headers.host;
  delete headers.connection;
  headers["content-length"] = String(new TextEncoder().encode(r.body).length);
  return {
    model: run.model,
    request: new Request(`http://models.mergeloop.internal${r.path}`, {
      method: "POST",
      headers,
      body: r.body,
    }),
  };
};

describe("the Sandbox's fetch, for a login due for renewal", () => {
  it.live("asks the installation's writer object, and renews nothing itself", () =>
    Effect.gen(function* () {
      // A login a minute from its expiry, in the vault's rows.
      const secretRows = yield* Layer.build(SecretRows.memory());
      rows.layer = Layer.succeedContext(secretRows);
      const vault = yield* Effect.service(Vault).pipe(
        Effect.provide(Vault.layerFromKeys(Redacted.make(KEY))),
        Effect.provide(Layer.succeedContext(secretRows)),
      );
      const exp = Math.floor(Date.now() / 1000) + 60;
      yield* vault.setWithHint(
        Scope.installation(12),
        CHATGPT_LOGIN,
        JSON.stringify({
          access_token: jwt({ exp, "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }),
          refresh_token: "rt_due",
          account_id: "acct",
          email: null,
          expires_at: exp,
        }),
        "acct",
      );
      const call = codexCall();
      const asked: Array<string> = [];
      const objects = (label: string, answers: Record<string, unknown>) => {
        const stub = (name: string) =>
          new Proxy(
            {},
            {
              get:
                (_t, method) =>
                async (...args: Array<unknown>) => {
                  asked.push(
                    `${label} ${name} ${String(method)} ${args.map(String).join(" ")}`.trim(),
                  );
                  return answers[String(method)];
                },
            },
          );
        return { getByName: stub, idFromName: (name: string) => name, get: stub };
      };
      const env = {
        ALCHEMY_PHASE: "runtime",
        ALCHEMY_STACK_NAME: "MergeLoop",
        ALCHEMY_STAGE: "prod",
        ALCHEMY_CLOUDFLARE_ACCOUNT_ID: "0",
        MERGELOOP_DEV_ROUTES: "false",
        [SECRET_KEY]: KEY,
        JobSlots: objects("slots", {}),
        JobRunner: objects("runner", {
          grant: { _tag: "Pass" },
          proxyAccess: {
            token: TOKEN,
            running: true,
            deadline: Date.now() + 3_600_000,
            provider: "openai",
            model: call.model,
          },
          installation: 12,
        }),
        // The writer could not renew it: nothing is sent to any provider.
        LoginRenewals: objects("writer", {
          renew: {
            _tag: "Failed",
            kind: "credentials",
            message: "OpenAI's sign-in could not be reached to renew the workspace's ChatGPT login",
          },
        }),
        Database: {},
        JobResults: { send: async () => undefined },
      };
      const exported = getWorkerExport(
        {
          entrypoint: SandboxLive as never,
          stack: { name: "MergeLoop", stage: "prod" },
          exportName: "default",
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
      const ctx = {
        props: {
          role: "job",
          key: RUNNER,
          nonce: "1/1",
          host: "models.mergeloop.internal",
          repo: "o/r",
          agent: true,
        },
        waitUntil() {},
        passThroughOnException() {},
      };
      const response = (yield* Effect.promise(
        () =>
          processEvent(exported.build, {
            makeEffect: (built: Built) => {
              const run = built.export.fetch;
              if (run === undefined) throw new Error("the Worker exports no fetch handler");
              return run(call.request, env, ctx);
            },
            services: (built: Built) =>
              Layer.mergeAll(
                Layer.succeed(WorkerExecutionContext, fromExecutionContext(ctx as never, env)),
                Layer.succeed(RuntimeContext, built.runtimeContext as never),
              ),
            waitUntil: () => {},
            onExit: (exit: Exit.Exit<unknown, unknown>) =>
              Exit.isSuccess(exit) ? exit.value : Promise.reject(Cause.squash(exit.cause)),
          } as never) as Promise<Response>,
      )) as Response;
      // The installation's own writer was asked, by its name and its id.
      expect(asked).toContain("writer 12 renew 12");
      // Refused, nothing sent (#817 answers it as the proxy's own 401).
      expect(response.status).toBeGreaterThanOrEqual(400);
      // The isolate renewed nothing: the stored login stands as it was.
      const stored = yield* vault.get(Scope.installation(12), CHATGPT_LOGIN);
      expect(JSON.stringify(stored)).not.toContain("rt_due_next");
    }).pipe(Effect.scoped),
  );
});
