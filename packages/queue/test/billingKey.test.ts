// An enqueue's billing key is its own: a sample of `billingKey`, whose every case runs in the sweeps.
import { describe, it } from "@effect/vitest";
import { CASES } from "./support/billingKey.ts";

const SAMPLE = [
  "alone, one head, the clock still, nothing cut",
  "stack, one head, the clock back, its count failing once",
  "alone, a new head each time, the clock still, cut at commit 4",
];

describe("an enqueue's billing key", () => {
  for (const [name, run] of CASES.filter(([name]) => SAMPLE.includes(name))) it.effect(name, run);
});
