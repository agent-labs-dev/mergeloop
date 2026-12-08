// `loop_tests/status_comment_regression.rs`: a stack's queue entry can survive individual layers
// joining or leaving.
import { describe } from "@effect/vitest";
import { todo } from "../../support/conformance.ts";

describe("status_comment_regression", () => {
  todo("aLayerMergedOutsideTheQueueGetsAFinalCommentWhileItsStackStays", "stacks");
  todo("aNewLayerGetsAStatusCommentWhenItJoinsAnAlreadyHeldStack", "stacks");
});
