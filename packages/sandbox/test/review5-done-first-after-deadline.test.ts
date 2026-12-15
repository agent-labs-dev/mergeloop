import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { memoryWorld } from "./support/doneOnce.ts";
import { requestOf } from "./support/request.ts";

describe("the first done after its deadline", () => {
  for (const alarmRan of [false, true]) {
    it.effect(`records the late answer with alarmRan=${alarmRan}`, () =>
      Effect.gen(function* () {
        const w = memoryWorld();
        let checks = 0;
        const ports: JR.Ports = {
          ...w.ports,
          check: () =>
            Effect.sync(() => {
              checks++;
              return { _tag: "Output", output: "out" } as const;
            }),
        };
        const runner = yield* JR.make(w.storage, w.alarm, ports);
        yield* runner.start(requestOf());
        const caller = { attempt: 1, run: 1 };
        expect((yield* runner.spec(caller))._tag).toBe("Spec");
        yield* TestClock.adjust(R.RUN_MS);
        if (alarmRan) yield* runner.alarm;

        // Unrelated callers must still get no access to the old mailbox.
        expect(yield* runner.done({ attempt: 2, run: 1 })).toMatchObject({
          _tag: "Refused",
          status: 404,
        });
        const answer = yield* runner.done(caller);
        expect(answer).toEqual({
          _tag: "Refused",
          status: 410,
          reason: "the run is past its time",
        });
        expect(w.s.box?.answered).toEqual(answer);
        expect(checks).toBe(0);
        const fresh = yield* JR.make(w.storage, w.alarm, ports);
        expect(yield* fresh.done(caller)).toEqual(answer);
      }),
    );
  }
});
