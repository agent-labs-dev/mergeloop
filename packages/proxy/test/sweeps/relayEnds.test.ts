// Every order of up to three frames through the relay's state machine and end policy (review 8,
// J3, J4): the oracle and the harness are `../relayEnds.ts`.
import { describe, expect, it } from "vitest";
import { everyEnd } from "../relayEnds.ts";

describe("one state machine and one end policy, for every order, chunking and end write (review 8, J3, J4)", () => {
  for (const api of ["messages", "responses"] as const)
    it(`${api}: every order of up to three frames, every chunking of its events, every end-write mode`, async () => {
      const { cases, failures } = await everyEnd(api, 3);
      console.log(`relay ends ${api}: ${cases} cases`);
      expect(failures).toEqual([]);
      expect(cases).toBeGreaterThan(5_000);
    }, 300_000);
});
