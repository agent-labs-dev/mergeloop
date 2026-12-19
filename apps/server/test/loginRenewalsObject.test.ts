// The writer of a workspace's login renewals as the platform runs it: the real `LoginRenewals`
// class, built by Alchemy's own Durable Object bridge, reached through Alchemy's own RPC stub, by
// the Sandbox's isolates' own credentials (`modelCredentials` over `writerOf`). The provider and the
// vault's write are real asynchronous work (promises and timers), each held at a gate the test
// opens, so callers arrive while a renewal is on its way.

import { readFileSync } from "node:fs";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironmentService";
import {
  DurableObjectState,
  fromDurableObjectState,
} from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { makeRpcStub } from "@alchemy.run/cloudflare/Workers/Rpc";
import { ModelCredentials, type RenewalAnswer } from "@mergeloop/handlers";
import { CHATGPT_LOGIN, Scope, SecretRows, Vault } from "@mergeloop/vault";
import { getWorkerExport } from "alchemy/Workers/Worker";
import { makeDurableObjectBridge } from "alchemy/Workers/Workerd/DurableObjectBridge";
import { workerdBuildOptions } from "alchemy/Workers/Workerd/WorkerBridge";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { jwt } from "../../../packages/handlers/test/fixtures/providers/cases.ts";
import { LoginRenewals, loginRenewals, writerOf } from "../src/LoginRenewals.ts";
import SandboxLive from "../src/Sandbox.ts";
import { LoginWriter, modelCredentials, writerCredentials } from "../src/SandboxServices.ts";
import { SECRET_KEY } from "../src/Secrets.ts";

const KEYS = Vault.layerFromKeys(
  Redacted.make("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="),
).pipe(Layer.provide(SecretRows.memory()));
const AUTH = "https://api.openai.com/auth";

/** A gate a piece of work waits at, and whether it has been reached. */
const gate = () => {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((r) => {
    open = r;
  });
  const arrived = new Promise<void>((r) => {
    reached = r;
  });
  return { open, opened, reached, arrived };
};

/** A login a minute from its expiry, renewable with `refresh`. */
const dueLogin = (refresh: string) => {
  const exp = Math.floor(Date.now() / 1000) + 60;
  return JSON.stringify({
    access_token: jwt({ exp, [AUTH]: { chatgpt_account_id: "acct" } }),
    refresh_token: refresh,
    account_id: "acct",
    email: "someone@example.com",
    expires_at: exp,
  });
};

/** The provider, real asynchronous work: each refresh waits at `held`, then renews if it may. */
const providerOf = (refreshable: Set<string>, held: ReturnType<typeof gate>) => {
  const sent: Array<string> = [];
  const client = HttpClient.make((request) =>
    Effect.promise(async () => {
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const refresh = new URLSearchParams(body).get("refresh_token") ?? "";
      sent.push(refresh);
      held.reached();
      await held.opened;
      await new Promise((r) => setTimeout(r, 5));
      const json = refreshable.delete(refresh)
        ? {
            access_token: jwt({
              exp: Math.floor(Date.now() / 1000) + 36_000,
              [AUTH]: { chatgpt_account_id: "acct" },
            }),
            refresh_token: `${refresh}_next`,
          }
        : { error: "invalid_grant" };
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(json), {
          status: "error" in json ? 400 : 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  return { client, sent };
};

class Host {
  state: unknown;
  env: unknown;
  constructor(state: unknown, env: unknown) {
    this.state = state;
    this.env = env;
  }
}

/** The name of an object that has none. */
const NO_NAME = "<no name>";

/** The platform's state of an object named `name`, its kept work recorded. */
const stateOf = (name: string) => {
  const kept: Array<Promise<unknown>> = [];
  return {
    kept,
    state: {
      // An object reached otherwise than by name has none.
      id: { name: name === NO_NAME ? undefined : name, toString: () => `id-of-${name}` },
      storage: {
        sql: {
          exec: () => ({ toArray: () => [], raw: () => [][Symbol.iterator](), columnNames: [] }),
        },
        getAlarm: async () => null,
        setAlarm: async () => {},
        deleteAlarm: async () => {},
        transaction: async <T>(f: () => Promise<T>) => f(),
      },
      blockConcurrencyWhile: async <T>(f: () => Promise<T>) => f(),
      waitUntil: (p: Promise<unknown>) => {
        kept.push(p);
        void p.catch(() => {});
      },
    },
  };
};

/**
 * The real class, hosted by a Worker of the test's, over a vault whose writes wait at `write`,
 * and reached through Alchemy's RPC stub; the objects by name.
 */
const objectsOver = (
  vault: Vault["Service"],
  client: HttpClient.HttpClient,
  write: ReturnType<typeof gate> | undefined,
) => {
  const writing: Vault["Service"] =
    write === undefined
      ? vault
      : {
          ...vault,
          setWithHintReplacing: (...a) =>
            Effect.promise(async () => {
              write.reached();
              await write.opened;
            }).pipe(Effect.andThen(vault.setWithHintReplacing(...a))),
        };
  class HostWorker extends Cloudflare.Worker<HostWorker, Cloudflare.WorkerShape, LoginRenewals>()(
    "HostWorker",
  ) {}
  const live = HostWorker.make(
    { main: import.meta.url },
    Effect.gen(function* () {
      yield* LoginRenewals;
      return { fetch: Effect.die("unused") };
    }).pipe(
      Effect.provide(
        loginRenewals(
          Layer.build(
            writerCredentials.pipe(
              Layer.provideMerge(Layer.succeed(Vault, writing)),
              Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            ),
          ),
        ),
      ),
    ),
  );
  const env = { ALCHEMY_CLOUDFLARE_ACCOUNT_ID: "0", LoginRenewals: { getByName: () => ({}) } };
  const Bridge = makeDurableObjectBridge(
    Host as never,
    {
      getExport: (exportName: string) =>
        getWorkerExport(
          { entrypoint: live, stack: { name: "Test", stage: "prod" }, exportName } as never,
          {
            platform: workerdBuildOptions.platform,
            env: Effect.succeed(env),
            extra: () =>
              Layer.succeed(CloudflareEnvironment, Effect.succeed({ account: "0" }) as never),
          } as never,
        ),
      services: (state: unknown) =>
        Context.make(DurableObjectState, fromDurableObjectState(state as never)),
    } as never,
  )("LoginRenewals");
  const made = new Map<string, { instance: unknown; kept: Array<Promise<unknown>> }>();
  const objectOf = (name: string) => {
    let o = made.get(name);
    if (o === undefined) {
      const s = stateOf(name);
      o = {
        instance: new (Bridge as new (s: unknown, e: unknown) => unknown)(s.state, env),
        kept: s.kept,
      };
      made.set(name, o);
    }
    return o;
  };
  const namespace = {
    getByName: (name: string) =>
      makeRpcStub(objectOf(name).instance as never, { traceContext: false }) as unknown as {
        renew: (id: number) => Effect.Effect<RenewalAnswer>;
      },
  };
  return { namespace, objectOf };
};

/** An isolate of the Sandbox: its own build of the credentials it binds, its writer the objects. */
const isolateOf = (
  vault: Vault["Service"],
  client: HttpClient.HttpClient,
  namespace: Parameters<typeof writerOf>[0],
) =>
  Effect.runPromise(
    Layer.build(
      modelCredentials.pipe(
        Layer.provide(Layer.succeed(Vault, vault)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provide(Layer.succeed(LoginWriter, writerOf(namespace))),
      ),
    ).pipe(Effect.scoped),
  );

const askIn = (context: Context.Context<ModelCredentials>, id = 7) =>
  Effect.gen(function* () {
    return yield* (yield* ModelCredentials).credential(Scope.installation(id), "openai");
  }).pipe(Effect.provide(context));

const accessOf = (o: Option.Option<unknown>) =>
  Redacted.value((Option.getOrThrow(o) as { accessToken: Redacted.Redacted<string> }).accessToken);

/** How many of `kept` are still on their way, after the turns already due have run. */
const pendingOf = async (kept: ReadonlyArray<Promise<unknown>>) => {
  await new Promise((r) => setTimeout(r, 0));
  const pending = Symbol("pending");
  const states = await Promise.all(
    kept.map((p) =>
      Promise.race([
        p.then(
          () => "done",
          () => "done",
        ),
        Promise.resolve(pending),
      ]),
    ),
  );
  return states.filter((s) => s === pending).length;
};

const vaultOf = () => Effect.runPromise(Effect.service(Vault).pipe(Effect.provide(KEYS)));

const storedRefresh = async (vault: Vault["Service"], id = 7) => {
  const row = await Effect.runPromise(vault.get(Scope.installation(id), CHATGPT_LOGIN));
  return (JSON.parse(Redacted.value(Option.getOrThrow(row).value)) as { refresh_token: string })
    .refresh_token;
};

describe("the login writer object, through Alchemy's bridge and RPC stub", () => {
  it("renews once for four isolates arriving before, during and after the provider's answer", async () => {
    const vault = await vaultOf();
    await Effect.runPromise(
      vault.setWithHint(Scope.installation(7), CHATGPT_LOGIN, dueLogin("rt_one"), "acct"),
    );
    const provider = gate();
    const write = gate();
    const { client, sent } = providerOf(new Set(["rt_one"]), provider);
    const { namespace, objectOf } = objectsOver(vault, client, write);
    const isolates = await Promise.all([1, 2, 3, 4].map(() => isolateOf(vault, client, namespace)));
    const [a, b, c, d] = isolates as [
      (typeof isolates)[0],
      (typeof isolates)[0],
      (typeof isolates)[0],
      (typeof isolates)[0],
    ];
    // What the object keeps of its own construction, before any call.
    objectOf("7");
    await new Promise((r) => setTimeout(r, 20));
    const built = objectOf("7").kept.length;
    const first = Effect.runPromise(askIn(a));
    const second = Effect.runPromise(askIn(b));
    await provider.arrived;
    // The renewal is the object's own work, kept by the platform while it runs: one piece of
    // work kept since the calls began, and still on its way.
    const since = objectOf("7").kept.slice(built);
    expect(since).toHaveLength(1);
    expect(await pendingOf(since)).toBe(1);
    const third = Effect.runPromise(askIn(c));
    provider.open();
    await write.arrived;
    const fourth = Effect.runPromise(askIn(d));
    write.open();
    const tokens = (await Promise.all([first, second, third, fourth])).map(accessOf);
    expect(sent).toEqual(["rt_one"]);
    expect(new Set(tokens).size).toBe(1);
    expect(await storedRefresh(vault)).toBe("rt_one_next");
    // The kept work ends with the renewal.
    await Promise.all(since);
  });

  it("finishes a renewal its only caller hung up on, the vault written", async () => {
    const vault = await vaultOf();
    await Effect.runPromise(
      vault.setWithHint(Scope.installation(7), CHATGPT_LOGIN, dueLogin("rt_gone"), "acct"),
    );
    const provider = gate();
    const { client, sent } = providerOf(new Set(["rt_gone"]), provider);
    const { namespace, objectOf } = objectsOver(vault, client, undefined);
    const isolate = await isolateOf(vault, client, namespace);
    const call = Effect.runFork(askIn(isolate));
    await provider.arrived;
    // The caller hangs up while the provider is asked.
    await Effect.runPromise(Fiber.interrupt(call));
    provider.open();
    await Promise.all(objectOf("7").kept);
    expect(sent).toEqual(["rt_gone"]);
    expect(await storedRefresh(vault)).toBe("rt_gone_next");
  });

  it("answers across its binding the login's grant alone", async () => {
    const vault = await vaultOf();
    await Effect.runPromise(
      vault.setWithHint(Scope.installation(7), CHATGPT_LOGIN, dueLogin("rt_grant"), "acct"),
    );
    const provider = gate();
    provider.open();
    const { client } = providerOf(new Set(["rt_grant"]), provider);
    const { namespace } = objectsOver(vault, client, undefined);
    const answer = await Effect.runPromise(namespace.getByName("7").renew(7));
    expect(answer._tag).toBe("Login");
    expect(Object.keys(answer).sort()).toEqual([
      "_tag",
      "access_token",
      "account_id",
      "expires_at",
    ]);
    const text = JSON.stringify(answer);
    for (const secret of ["rt_grant", "someone@example.com"]) expect(text).not.toContain(secret);
  });

  it("refuses a login not its own name's installation, asking nothing", async () => {
    const vault = await vaultOf();
    await Effect.runPromise(
      vault.setWithHint(Scope.installation(8), CHATGPT_LOGIN, dueLogin("rt_eight"), "acct"),
    );
    const provider = gate();
    provider.open();
    const { client, sent } = providerOf(new Set(["rt_eight"]), provider);
    const { namespace } = objectsOver(vault, client, undefined);
    for (const [name, asked] of [
      ["7", 8],
      ["not-an-id", 8],
      ["0", 0],
      // Names `Number` reads as the id, but no writer's name: only its id's own digits name it.
      ["008", 8],
      ["8.0", 8],
      [" 8", 8],
      ["0x8", 8],
      // Past the safe integers, and no name at all.
      ["9007199254740993", Number.MAX_SAFE_INTEGER + 2],
      [NO_NAME, 8],
    ] as const) {
      const answer = await Effect.runPromise(namespace.getByName(name).renew(asked));
      expect(answer).toMatchObject({ _tag: "Failed", kind: "read" });
    }
    expect(sent).toEqual([]);
    // Its own, it renews.
    const own = await Effect.runPromise(namespace.getByName("8").renew(8));
    expect(own._tag).toBe("Login");
  });

  it("is reached only for an installation's id: a positive safe integer", async () => {
    const asked: Array<string> = [];
    const writer = writerOf({
      getByName: (name) => {
        asked.push(name);
        return { renew: () => Effect.succeed({ _tag: "None" } as const) };
      },
    });
    for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2, Number.NaN]) {
      const exit = await Effect.runPromiseExit(writer.renew(Scope.installation(id as never)));
      expect(exit._tag).toBe("Failure");
    }
    expect(asked).toEqual([]);
    // The instance's own scope has no login to renew.
    const instance = await Effect.runPromiseExit(writer.renew({ _tag: "Instance" }));
    expect(instance._tag).toBe("Failure");
    expect(await Effect.runPromise(writer.renew(Scope.installation(7)))).toEqual({ _tag: "None" });
    expect(asked).toEqual(["7"]);
  });

  it("is the Sandbox's own: built from its Worker, it answers for its installation", async () => {
    const env = {
      ALCHEMY_CLOUDFLARE_ACCOUNT_ID: "0",
      MERGELOOP_DEV_ROUTES: "false",
      [SECRET_KEY]: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
      // The vault reads no rows: the workspace has no login.
      Database: {
        prepare: () => ({
          bind: () => ({ all: async () => ({ results: [] }), raw: async () => [] }),
          all: async () => ({ results: [] }),
          raw: async () => [],
        }),
      },
      JobResults: { send: async () => {} },
      JobRunner: { getByName: () => ({}) },
      JobSlots: { getByName: () => ({}) },
      LoginRenewals: { getByName: () => ({}) },
    };
    const Bridge = makeDurableObjectBridge(
      Host as never,
      {
        getExport: (exportName: string) =>
          getWorkerExport(
            {
              entrypoint: SandboxLive,
              stack: { name: "MergeLoop", stage: "prod" },
              exportName,
            } as never,
            {
              platform: workerdBuildOptions.platform,
              env: Effect.succeed(env),
              extra: () =>
                Layer.succeed(CloudflareEnvironment, Effect.succeed({ account: "0" }) as never),
            } as never,
          ),
        services: (state: unknown) =>
          Context.make(DurableObjectState, fromDurableObjectState(state as never)),
      } as never,
    )("LoginRenewals");
    const object = new (
      Bridge as new (
        s: unknown,
        e: unknown,
      ) => {
        renew: (id: number) => Promise<RenewalAnswer>;
      }
    )(stateOf("7").state, env);
    expect(await object.renew(7)).toEqual({ _tag: "None" });
    expect(await object.renew(8)).toMatchObject({ _tag: "Failed", kind: "read" });
  });

  it("is what the Sandbox's model proxy renews by, never renewals of its own", () => {
    const sandbox = readFileSync(new URL("../src/Sandbox.ts", import.meta.url), "utf8");
    expect(sandbox).toContain(
      "modelCredentials.pipe(Layer.provide(Layer.succeed(LoginWriter, writerOf(writers))))",
    );
    expect(sandbox).toContain("Effect.provide(loginRenewals(overVault(writerCredentials)))");
    expect(sandbox).not.toMatch(/Renewals\.(memory|never|remote)/);
  });
});
