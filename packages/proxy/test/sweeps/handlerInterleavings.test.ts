// Every turn of a call, generated (review 7, I4, I10): the CLI hanging up, the job's deadline,
// the call's lease and the job's end (heard at a poll), each coming at every microtask turn a call
// takes, for each kind of answer (a stream, whole or broken midway; a provider's error, quick or
// slow; a 204; an error frame) and each way the record's end writes go (at once; failing once;
// failing twice; slow), with the checks of `handlerHarness.ts` (`checked`). The other ways a call
// goes are in `handlerPaths.test.ts`; a fixed sample of these runs in `handlerSample.test.ts`.
import { describe, expect, it } from "vitest";
import { ANSWERS, checked, interleaved, MODEL, TRIGGERS, WRITES } from "../handlerHarness.ts";
import { type Captured, capture } from "../upstream.ts";

let streamed: Captured;

describe("every turn of a call, every trigger, every answer, every way the record's writes go (review 7, I4, I10)", () => {
  it("records a stream to relay", async () => {
    streamed = await capture("messages", { text: "Done." }, MODEL);
    expect(streamed.bytes.length).toBeGreaterThan(0);
  });

  for (const trigger of TRIGGERS)
    for (const answer of ANSWERS)
      it(`${trigger}, ${answer}: at every turn, for every way the record's writes go`, async () => {
        let cases = 0;
        // The clock's triggers also come for a CLI that never reads a stream.
        const ways = [true, ...(trigger !== "hang-up" && answer === "stream" ? [false] : [])];
        for (const writes of WRITES)
          for (const reads of ways) {
            const dry = await interleaved(streamed, trigger, answer, writes, undefined, reads);
            expect(dry.ticks).toBeGreaterThan(20);
            for (let at = 0; at <= dry.ticks; at++) {
              const r = await interleaved(streamed, trigger, answer, writes, at, reads);
              checked(r, JSON.stringify({ trigger, answer, writes, at, reads }), trigger);
              cases++;
            }
          }
        expect(cases).toBeGreaterThan(80);
      });
});
