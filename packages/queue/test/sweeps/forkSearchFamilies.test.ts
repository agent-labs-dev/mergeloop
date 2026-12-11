// The bounded search over a fork's sequences (`test/support/forkSearch.ts`): the families A to H.
import { describe, it } from "@effect/vitest";
import { mainSearch, SEARCH_TIMEOUT } from "../support/forkSearch.ts";

describe("a bounded search over a fork's sequences", () => {
  it.effect(
    "noSequenceMergesOutsideThePropertyOrSpendsPastItsBoundButTheKnownLimits",
    () => mainSearch("families"),
    SEARCH_TIMEOUT,
  );
});
