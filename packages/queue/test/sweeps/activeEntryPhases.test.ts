// Every case of `activeEntryPhases`: a lane's active entry read wrongly for a tick, at each phase.
import { describe, it } from "@effect/vitest";
import { CASES } from "../support/activeEntryPhases.ts";

describe("a lane whose active entry is read wrongly for a tick", () => {
  for (const [name, run] of CASES) it.effect(name, run);
});
