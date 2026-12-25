import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as CP from "../src/containerPorts.ts";
import * as JR from "../src/JobRunner.ts";

it.effect(
  "destroyAttempt tries every container when both the row and the first destroy defect",
  () =>
    Effect.gen(function* () {
      const tried: Array<string> = [];
      const handle = (container: string): CP.Handle => ({
        container,
        running: Effect.succeed(CP.runningAs("1/1")),
        start: () => Effect.succeed("started" as const),
        signal: () => Effect.void,
        destroy: Effect.gen(function* () {
          tried.push(container);
          if (container === "jobbox") return yield* Effect.die(new Error("destroy failed"));
        }),
        setInactivityTimeout: () => Effect.void,
        intercept: () => Effect.void,
      });
      const port = CP.make({
        handles: { jobbox: handle("jobbox"), publisher: handle("publisher") },
        job: Effect.succeed(undefined),
        row: {
          get: Effect.succeed(undefined),
          update: () => Effect.die(new Error("the rows failed")),
        },
      });
      expect(yield* port.destroyAttempt(1)).toEqual(JR.Unknown);
      expect(tried).toEqual(["jobbox", "publisher"]);
    }),
);
