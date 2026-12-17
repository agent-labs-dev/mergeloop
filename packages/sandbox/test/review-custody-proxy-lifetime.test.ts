import { describe, expect, it } from "@effect/vitest";
import { Windows } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as JR from "../src/JobRunner.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

describe("custody cleanup and the attempt proxy", () => {
  it.effect("keeps the live agent's proxy when its fetch window expires", () =>
    Effect.gen(function* () {
      const h = harness();
      const runner = yield* JR.make(h.storage, h.alarm, {
        ...h.ports,
        containers: {
          ...h.ports.containers,
          status: (_attempt, _run, inactivity) => Effect.succeed(JR.Did(inactivity !== undefined)),
        },
      });
      yield* runner.start(requestOf("fix"));
      yield* runner.spec({ attempt: 1, run: 1 });
      yield* runner.settled;
      const held = yield* h.storage.proxy;
      expect(held).toMatchObject({ attempt: 1 });
      yield* TestClock.adjust(Windows.FETCH_WINDOW_MS);
      yield* runner.alarm;
      expect(yield* runner.status).toMatchObject({ state: "Running:working" });
      expect(h.revoked).toEqual(["fake-read-1"]);
      expect(yield* h.storage.proxy, "the agent still needs its attempt proxy").toEqual(held);
    }),
  );
});
