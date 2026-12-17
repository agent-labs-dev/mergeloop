import { describe, expect, it } from "@effect/vitest";
import { Windows } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

describe("custody cleanup and the attempt proxy", () => {
  it.effect("keeps the live agent's proxy when its fetch window expires", () =>
    Effect.gen(function* () {
      const h = harness();
      const proxies: number[] = [];
      const runner = yield* JR.make(h.storage, h.alarm, {
        ...h.ports,
        containers: {
          ...h.ports.containers,
          status: (_attempt, _run, inactivity) => Effect.succeed(JR.Did(inactivity !== undefined)),
        },
        revoke: (attempt) =>
          Effect.sync(() => {
            proxies.push(attempt);
            return JR.Did();
          }),
      });
      yield* runner.start(requestOf("fix"));
      yield* runner.spec({ attempt: 1, run: 1 });
      yield* TestClock.adjust(Windows.FETCH_WINDOW_MS);
      yield* runner.alarm;
      expect(yield* runner.status).toMatchObject({ state: "Running:working" });
      expect(h.revoked).toEqual(["fake-read-1"]);
      expect(proxies, "the agent still needs its attempt proxy").toEqual([]);
    }),
  );

  it.effect("retries terminal proxy revocation after custody is empty", () =>
    Effect.gen(function* () {
      const h = harness();
      let calls = 0;
      let refuse = true;
      const runner = yield* JR.make(h.storage, h.alarm, {
        ...h.ports,
        revoke: () =>
          Effect.sync(() => {
            calls++;
            return refuse ? JR.Unknown : JR.Did();
          }),
      });
      yield* runner.start(requestOf("fix"));
      yield* runner.cancel((h.s.job as R.Job).digest);
      const before = calls;
      expect(before).toBeGreaterThan(0);
      expect(h.revokesOwed().length).toBeGreaterThan(0);
      refuse = false;
      yield* TestClock.adjust(R.STOP_TICK_MS);
      yield* runner.alarm;
      expect(calls).toBeGreaterThan(before);
      expect(h.revokesOwed()).toEqual([]);
    }),
  );
});
