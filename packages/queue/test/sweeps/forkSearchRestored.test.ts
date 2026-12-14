// The bounded search over a fork's sequences (`test/support/forkSearch.ts`): the sequences of the
// searches before it that its families do not repeat, each family as it was, on its oracles.
import { describe, it } from "@effect/vitest";
import { earlierFamilies, SEARCH_TIMEOUT } from "../support/forkSearch.ts";

describe("a bounded search over a fork's sequences", () => {
  it.effect(
    "noRestoredEarlierSequenceMergesOutsideThePropertyOrSpendsPastItsBound",
    () => earlierFamilies(4),
    SEARCH_TIMEOUT,
  );
});
