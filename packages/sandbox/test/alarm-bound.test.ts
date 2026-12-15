// The alarm-bound generator (`test/support/alarmBound.ts`) at a fixed sample: every call
// duration, each with one of its nine counts and failures, and every one of them for the first
// five. The sweeps run every case.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { CALLS, DUES, FAILS, judge, run } from "./support/alarmBound.ts";

describe("the alarm, while commands are in flight", () => {
  it.effect(
    "fires, and writes rows, no more than what is owed calls for",
    () =>
      Effect.gen(function* () {
        const wrong: Array<string> = [];
        let cases = 0;
        const one = process.env.ALARM_BOUND_ONE;
        for (const [i, callMs] of (one ? [Number(one)] : CALLS).entries())
          for (const [j, due] of (one ? [2] : DUES).entries())
            for (const [k, fails] of (one ? (["once"] as const) : FAILS).entries()) {
              if (!one && i >= 5 && j * FAILS.length + k !== i % (DUES.length * FAILS.length))
                continue;
              cases++;
              const r = yield* run(callMs, due, fails);
              wrong.push(...judge(r, `call ${callMs} ms, ${due} due at once, fails ${fails}`, due));
            }
        expect(wrong).toEqual([]);
        if (!one) expect(cases).toBe(45 + CALLS.length - 5);
      }),
    300_000,
  );
});
