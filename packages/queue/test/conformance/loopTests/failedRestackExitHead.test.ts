// `loop_tests/failed_restack_exit_head.rs`: a failed restack can follow a fix already published
// to a lower stack layer.
import { describe } from "@effect/vitest";
import { todo } from "../../support/conformance.ts";

describe("failed_restack_exit_head", () => {
  todo("failedRestackExitHeadRecordsTheFixAlreadyPublishedBelow", "stacks");
  todo("failedRestackExitHeadRecordsTheRecheckAlreadyPublishedBelow", "stacks");
});
