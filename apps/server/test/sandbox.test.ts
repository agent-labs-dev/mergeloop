// The Sandbox Worker as the plan declares it: no address of its own, and of the Api's bindings only
// the dev switch and the vault's keys, read back as the plan bound them; and its slots' round.
import { describe, expect, it } from "@effect/vitest";
import { ModelCredentials } from "@mergeloop/handlers";
import type { JobSlots } from "@mergeloop/sandbox";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { DEV_ROUTES } from "../src/DevRoutes.ts";
import {
  COMPATIBILITY_DATE,
  CPU_MS,
  countsOf,
  proxyCredential,
  SLOTS_CRON,
  SLOTS_LIMIT,
  sandboxProps,
  slotsRound,
} from "../src/Sandbox.ts";
import { DEV_SECRET_KEY, SECRET_KEY } from "../src/Secrets.ts";

const KEY = "ZmFrZS10ZXN0LWtleS1mYWtlLXRlc3Qta2V5LWZha2U=";

const propsWith = (env: Record<string, string>) =>
  sandboxProps.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))));

describe("the Sandbox Worker's props", () => {
  it.effect("at plan, bind the dev switch and the key alone, and no workers.dev address", () =>
    Effect.gen(function* () {
      const props = yield* propsWith({ [SECRET_KEY]: KEY });
      // The closed set of its props: no routes, domain, preview or other address among them.
      expect(Object.keys(props).sort()).toEqual([
        "compatibility",
        "env",
        "limits",
        "main",
        "workersDev",
      ]);
      expect(props.workersDev).toBe(false);
      expect(props.limits).toEqual({ cpuMs: CPU_MS });
      expect(props.compatibility).toEqual({ date: COMPATIBILITY_DATE });
      expect(Object.keys(props.env).sort()).toEqual([DEV_ROUTES, SECRET_KEY].sort());
      expect(props.env[DEV_ROUTES]).toBe("false");
      const key = props.env[SECRET_KEY];
      expect(Redacted.isRedacted(key) && Redacted.value(key)).toBe(KEY);
    }),
  );

  it.effect("stop the plan of a deploy with no key, or the dev stack's own", () =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(propsWith({})))._tag).toBe("ConfigError");
      const dev = yield* Effect.flip(propsWith({ [SECRET_KEY]: DEV_SECRET_KEY }));
      expect(dev._tag).toBe("ConfigError");
    }),
  );

  it.effect("running, read back what the plan bound: dev as its switch says", () =>
    Effect.gen(function* () {
      const deploy = yield* propsWith({ ALCHEMY_PHASE: "runtime", [SECRET_KEY]: KEY });
      expect(deploy.env[DEV_ROUTES]).toBe("false");
      const dev = yield* propsWith({
        ALCHEMY_PHASE: "runtime",
        [DEV_ROUTES]: "true",
        [SECRET_KEY]: DEV_SECRET_KEY,
      });
      expect(dev.env[DEV_ROUTES]).toBe("true");
    }),
  );
});

describe("the slots' reconcile", () => {
  it("runs every ten minutes, within nine", () => {
    expect(SLOTS_CRON).toBe("*/10 * * * *");
    expect(Duration.toMillis(SLOTS_LIMIT)).toBe(9 * 60_000);
  });

  /** A round over `reconcile`, and what it logged. */
  const logged = (reconcile: Effect.Effect<unknown>) =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const exit = yield* Effect.exit(
        slotsRound({ getByName: () => ({ reconcile: () => reconcile as never }) }).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make((l) => {
                logs.push(Logger.formatLogFmt.log(l));
              }),
            ]),
          ),
        ),
      );
      return { exit, logs };
    });

  it.effect("logs a round with its counts, never the runners' keys", () =>
    Effect.gen(function* () {
      const key = (n: number) => String(n).repeat(64);
      const report: JobSlots.Report = {
        released: [key(1), key(2)],
        kept: [key(3)],
        abandoned: [{ key: key(4), destroyed: true }],
      };
      const { exit, logs } = yield* logged(Effect.succeed(report));
      expect(exit._tag).toBe("Success");
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("slots-reconcile: done");
      expect(countsOf(report)).toEqual({ released: 2, kept: 1, abandoned: 1 });
      // The counts as logged: each kind with its own number.
      const result = /result=(".*?[^\\]"|\S+)/.exec(logs[0] ?? "")?.[1] ?? "";
      expect(JSON.parse(JSON.parse(result))).toEqual({ released: 2, kept: 1, abandoned: 1 });
      for (const n of [1, 2, 3, 4]) expect(logs[0]).not.toContain(key(n));
    }),
  );

  it.effect(
    "logs a round that failed, with its cause, and leaves the cron nothing that fails",
    () =>
      Effect.gen(function* () {
        const { exit, logs } = yield* logged(
          Effect.die(new Error("the object could not be reached")),
        );
        expect(exit._tag).toBe("Success");
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain("slots-reconcile: failed");
        expect(logs[0]).toContain("the object could not be reached");
      }),
  );
});

describe("the proxy's credential, as the Worker builds it", () => {
  it.effect("is the vault's for the installation the props' runner holds, asked at each call", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const credentials = Context.make(
        ModelCredentials,
        ModelCredentials.of({
          renewedLogin: () => Effect.die("not asked here"),
          credential: (scope, provider) =>
            Effect.sync(() => {
              asked.push(`${JSON.stringify(scope)} ${provider}`);
              return Option.some({ kind: "apiKey", key: Redacted.make("fake-api-key") });
            }),
        }),
      );
      let installation: number | undefined = 12;
      const looked: Array<string> = [];
      const credential = proxyCredential(
        {
          getByName: (key) => {
            looked.push(key);
            return { installation: () => Effect.sync(() => installation) };
          },
        },
        credentials,
      );
      expect((yield* credential("k1", "openai"))?.kind).toBe("apiKey");
      installation = 34;
      yield* credential("k2", "anthropic");
      installation = undefined;
      expect(yield* credential("k3", "openai")).toBeNull();
      expect(looked).toEqual(["k1", "k2", "k3"]);
      expect(asked).toEqual([
        '{"_tag":"Installation","installationId":12} openai',
        '{"_tag":"Installation","installationId":34} anthropic',
      ]);
    }),
  );
});
