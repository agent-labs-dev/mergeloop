// The bounded search over a fork's sequences (`test/support/forkSearch.ts`): the repeated cycles, I, on the cost oracle.
import { describe, it } from "@effect/vitest";
import { mainSearch, SEARCH_TIMEOUT } from "../support/forkSearch.ts";

describe("a bounded search over a fork's sequences", () => {
  it.effect("noRepeatedCycleSpendsPastItsBound", () => mainSearch("loops"), SEARCH_TIMEOUT);
});
