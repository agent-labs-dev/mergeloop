// The bounded search over a fork's sequences (`test/support/forkSearch.ts`): the families of the
// searches before it, on its oracles.
import { describe, it } from "@effect/vitest";
import { earlierFamilies, SEARCH_TIMEOUT } from "../support/forkSearch.ts";

describe("a bounded search over a fork's sequences", () => {
  it.effect(
    "noEarlierRelabelSequenceMergesOutsideThePropertyOrSpendsPastItsBound",
    () => earlierFamilies(1),
    SEARCH_TIMEOUT,
  );
  it.effect(
    "noEarlierSequenceWithNothingLostMergesOutsideThePropertyOrSpendsPastItsBound",
    () => earlierFamilies(2),
    SEARCH_TIMEOUT,
  );
  it.effect(
    "noEarlierTimelineOrSkewSequenceMergesOutsideThePropertyOrSpendsPastItsBound",
    () => earlierFamilies(3),
    SEARCH_TIMEOUT,
  );
});
