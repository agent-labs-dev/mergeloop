// A fixed sample of the handler's interleavings (`sweeps/handlerInterleavings.test.ts`): each
// trigger (the CLI hanging up, the deadline, the lease, the job's end) at a few fixed turns, on a
// few of its answers, for each way the record's end writes go but slow; the checks are its own
// (`checked` in `handlerHarness.ts`).
import { beforeAll, describe, expect, it } from "vitest";
import { checked, interleaved, MODEL, TRIGGERS } from "./handlerHarness.ts";
import { type Captured, capture } from "./upstream.ts";

const ANSWERS = ["stream", "error, quick", "a 204", "an error frame"] as const;
const WRITES = ["at once", "failing once", "failing twice"] as const;
/** The turns a trigger comes at: before the call is sent, while it is, while it streams; never. */
const AT = [0, 15, 40, 90, undefined] as const;

let streamed: Captured;
beforeAll(async () => {
  streamed = await capture("messages", { text: "Done." }, MODEL);
});

describe("a sample of every turn of a call (the handler's sweeps)", () => {
  for (const trigger of TRIGGERS)
    it(`${trigger}: on each answer, at a few turns, each way the record's writes go`, async () => {
      let cases = 0;
      for (const answer of ANSWERS)
        for (const writes of WRITES)
          for (const at of AT) {
            const r = await interleaved(streamed, trigger, answer, writes, at);
            const label = JSON.stringify({ trigger, answer, writes, at });
            checked(r, label, trigger);
            // Untriggered, a stream is read whole and settled: the sample reaches the relay.
            if (
              at === undefined &&
              answer === "stream" &&
              trigger !== "lease" &&
              writes !== "failing twice"
            )
              expect([label, r.log.includes("cli:usage"), r.log.at(-1)]).toEqual([
                label,
                true,
                "cli:close:0",
              ]);
            cases++;
          }
      expect(cases).toBe(ANSWERS.length * WRITES.length * AT.length);
    });
});
