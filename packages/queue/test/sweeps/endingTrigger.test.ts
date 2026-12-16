// Every case of `endingTrigger`: each ending kind against each point of the queue's trigger write.
import { describe, it } from "@effect/vitest";
import { CASES, endingCase } from "../support/endingTrigger.ts";

describe("an ending takes back the trigger the queue was putting on its PRs", () => {
  it.effect.each(CASES)("stack of %i, the write %s, the enqueue %s", ([size, add, ending]) =>
    endingCase(size, add, ending),
  );
});
