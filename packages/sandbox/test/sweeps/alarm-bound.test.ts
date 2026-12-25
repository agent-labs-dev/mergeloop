// Every alarm-bound case (`test/support/alarmBound.ts`): every call duration, count and failure.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { CALLS, DUES, FAILS, judge, run } from "../support/alarmBound.ts";
import { CROSSINGS } from "../support/times.ts";

describe("the alarm, while commands are in flight, in every case", () => {
  it.effect("fires, and writes rows, no more than what is owed calls for", () =>
    Effect.gen(function* () {
      expect(CROSSINGS.filter((ms) => !CALLS.includes(ms))).toEqual([]);
      const wrong: Array<string> = [];
      for (const callMs of CALLS)
        for (const due of DUES)
          for (const fails of FAILS)
            wrong.push(
              ...judge(
                yield* run(callMs, due, fails),
                `call ${callMs} ms, ${due} due at once, fails ${fails}`,
                due,
              ),
            );
      expect(wrong.slice(0, 10)).toEqual([]);
    }),
  );
});
