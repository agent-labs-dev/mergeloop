// The Sandbox Worker as the plan declares it: no address of its own, and of the Api's bindings only
// the dev switch and the vault's keys, read back as the plan bound them; and its slots' round.
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { DEV_ROUTES } from "../src/DevRoutes.ts";
import { SLOTS_CRON, sandboxProps } from "../src/Sandbox.ts";
import { DEV_SECRET_KEY, SECRET_KEY } from "../src/Secrets.ts";

const KEY = "ZmFrZS10ZXN0LWtleS1mYWtlLXRlc3Qta2V5LWZha2U=";

const propsWith = (env: Record<string, string>) =>
  sandboxProps.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))));

describe("the Sandbox Worker's props", () => {
  it.effect("at plan, bind the dev switch and the key alone, and no workers.dev address", () =>
    Effect.gen(function* () {
      const props = yield* propsWith({ [SECRET_KEY]: KEY });
      expect(props.workersDev).toBe(false);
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
  it("runs every ten minutes", () => {
    expect(SLOTS_CRON).toBe("*/10 * * * *");
  });
});
