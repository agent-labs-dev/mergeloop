// Every case of `billingKey`: each enqueue's billing key its own, across replays and retries.
import { describe, it } from "@effect/vitest";
import { CASES } from "../support/billingKey.ts";

describe("an enqueue's billing key", () => {
  for (const [name, run] of CASES) it.effect(name, run);
});
