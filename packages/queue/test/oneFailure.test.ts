// The one fold of an alarm's failures (`oneFailure`), which `runDue` makes over its wakeups and a
// tick over its trunks and its delivery: the answer is recorded only if every failure was. One the
// queue could not record wins, in whatever order it came; of the recorded, the tick's meeting the
// queue's own defect, which the alarm counts as failing.
import { describe, expect, it } from "@effect/vitest";
import { Loop, oneFailure, StepFailed } from "@mergeloop/queue";

const recorded = (key: string) => new StepFailed({ key, error: key, recorded: true });
const unrecorded = (key: string) => new StepFailed({ key, error: key, recorded: false });

describe("an alarm's failures, as one", () => {
  it("isARecordedFailureThenAnUnrecordedOnesUnrecorded", () => {
    // A tick's trunk, recorded with it, then its delivery that failed.
    expect(oneFailure([recorded("tick:main"), unrecorded("tick")])?.recorded).toBe(false);
  });

  it("isAnUnrecordedFailureThenARecordedOnesUnrecorded", () => {
    expect(oneFailure([unrecorded("lane:main"), recorded("tick:main")])?.recorded).toBe(false);
  });

  it("isTheQueuesOwnDefectOfTheRecordedOnesInWhateverOrderItCame", () => {
    const defect = new StepFailed({
      key: "tick",
      error: new Loop.QueueFailed({ reason: "what it holds is of two kinds" }),
      recorded: true,
    });
    expect(oneFailure([recorded("lane:main"), defect])).toBe(defect);
    expect(oneFailure([defect, recorded("lane:main")])).toBe(defect);
    // A lane's own step meeting it is not the tick's: the first, as any other.
    const lanes = new StepFailed({
      key: "lane:main",
      error: new Loop.QueueFailed({ reason: "the sandbox job was never recorded" }),
      recorded: true,
    });
    const tickMain = recorded("tick:main");
    expect(oneFailure([tickMain, lanes])).toBe(tickMain);
    // One the queue could not record still wins over it.
    expect(oneFailure([defect, unrecorded("lane:main")])?.recorded).toBe(false);
  });

  it("isRecordedOnlyWhenEveryFailureWas", () => {
    const first = recorded("tick:main");
    expect(oneFailure([first, recorded("tick:release")])).toBe(first);
    expect(oneFailure([])).toBeUndefined();
  });
});
