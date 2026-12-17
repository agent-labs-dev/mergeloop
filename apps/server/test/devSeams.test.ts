// An object answers to a test's fakes only where the dev routes are on (`seamsFor`): a deployment's
// object never reads the URL, whatever a Worker variable says.
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { seamsFor } from "../src/DevSeams.ts";

const withUrl = (dev: boolean) =>
  seamsFor(dev).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { MERGELOOP_DEV_SEAMS: "http://127.0.0.1:9/" } }),
      ),
    ),
  );

describe("an object's test fakes", () => {
  it.effect("areReadOnADevStack", () =>
    Effect.gen(function* () {
      expect(yield* withUrl(true)).toEqual(Option.some("http://127.0.0.1:9/"));
    }),
  );

  it.effect("areNeverReadOnADeploymentWhateverItsVariableSays", () =>
    Effect.gen(function* () {
      expect(yield* withUrl(false)).toEqual(Option.none());
    }),
  );
});
