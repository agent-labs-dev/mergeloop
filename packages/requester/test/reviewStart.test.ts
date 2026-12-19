// The review requester's start of a run (`reviewStarts`), over the fake runner reached through the
// review's front: counted first, then recorded as awaited, then sent, by the queue's own rules
// (`askCounted`). Each way a start ends, and a cut after the count, after the record and after the
// send, replayed under the same id: one run, one count's key, never a second run.
import { describe, expect, it } from "@effect/vitest";
import { PR } from "@mergeloop/sandbox/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { runKeyOf } from "../src/request.ts";
import { type Named, REVIEW_TAG, type ReviewAsk, reviewIdOf } from "../src/review.ts";
import { reviewStarts } from "../src/reviewStart.ts";
import { FakeRunner } from "./fakeRunner.ts";
import { PLACE, settings, TRUNK_SHA } from "./support.ts";

const HERE = { ...PLACE, repoId: PR.baseRepoId };
const NODE = "R_node";

const ask = (o: Partial<ReviewAsk> = {}): ReviewAsk => ({
  place: HERE,
  repo: PR.baseFullName,
  pr: PR.number,
  review: 12,
  attempt: 1,
  head: PR.headSha,
  trunk: "main",
  onto: TRUNK_SHA,
  below: null,
  fork: false,
  settings: settings({ model: "claude-x" }),
  onPlan: false,
  depth: "standard",
  since: null,
  reviewed: null,
  answered: [],
  sentBack: [],
  files: 9,
  ...o,
});
const NAMED: Named = { kind: "review", pr: PR.number, review: 12, attempt: 1 };
const RID = reviewIdOf(NAMED);
const KEY = runKeyOf(NODE, RID);

/** The review's starts over the fake runner; what was counted, taken back and awaited, in order. */
const world = (o: { awaitedFails?: boolean; countFails?: boolean } = {}) => {
  const runner = new FakeRunner([], REVIEW_TAG);
  /** Each step, with how many runner calls came before it. */
  const steps: Array<string> = [];
  const at = () => runner.calls.filter((c) => c.startsWith("start")).length;
  const starts = reviewStarts({
    runner: runner.port,
    runs: {
      counted: (run, isPrivate) =>
        o.countFails === true
          ? Effect.fail(new Error("the plan's store is down"))
          : Effect.sync(() => void steps.push(`counted ${run} ${isPrivate} sent=${at()}`)),
      takenBack: (run, _, why) => Effect.sync(() => void steps.push(`back ${run} ${why}`)),
    },
    repoNodeId: Effect.succeed(NODE),
    awaited: (named, requesterId) =>
      o.awaitedFails === true
        ? Effect.fail(new Error("the review's row cannot be written"))
        : Effect.sync(
            () =>
              void steps.push(
                `awaited ${JSON.stringify(named)} ${requesterId ?? "none"} sent=${at()}`,
              ),
          ),
  });
  const start = (a: ReviewAsk = ask()) => Effect.runPromiseExit(starts.review(a, false));
  return { runner, steps, start };
};

describe("a review's run, started", () => {
  it("is counted, then recorded as awaited, then sent, by its run's key", async () => {
    const w = world();
    expect(Exit.isSuccess(await w.start())).toBe(true);
    expect(w.steps).toEqual([
      `counted ${KEY} false sent=0`,
      `awaited ${JSON.stringify(NAMED)} ${RID} sent=0`,
    ]);
    expect(w.runner.began).toBe(1);
  });

  it("takes its count back, and is awaited no more, where it certainly never began", async () => {
    for (const how of ["refused for now", "refused as a request", "not found"] as const) {
      const w = world();
      if (how === "refused for now") w.runner.refusing = "AtCapacity";
      w.runner.invalid = how === "refused as a request";
      w.runner.startsUnreached = how === "not found";
      const exit = await w.start();
      expect(Exit.isFailure(exit), how).toBe(true);
      expect(w.steps.slice(2), how).toEqual([
        `back ${KEY} refused`,
        `awaited ${JSON.stringify(NAMED)} none sent=${how === "refused for now" ? 1 : 0}`,
      ]);
    }
  });

  it("asks nothing, counting and recording nothing, for a request the runner would not take", async () => {
    const w = world();
    // A plan for another provider's model is none the runner takes.
    const exit = await w.start(ask({ onPlan: true }));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain("not what the job runner takes");
    expect([w.steps, w.runner.calls]).toEqual([[], []]);
  });

  it("asks nothing where it cannot be counted", async () => {
    const w = world({ countFails: true });
    expect(Exit.isFailure(await w.start())).toBe(true);
    expect([w.steps, w.runner.calls.filter((c) => c.startsWith("start"))]).toEqual([[], []]);
  });

  it("cut after its count, its record not written: its count goes, and nothing is sent", async () => {
    const w = world({ awaitedFails: true });
    expect(Exit.isFailure(await w.start())).toBe(true);
    expect(w.steps).toEqual([`counted ${KEY} false sent=0`, `back ${KEY} refused`]);
    expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([]);
  });

  it("cut after its record, or after it was sent: asked again under its id, one run", async () => {
    for (const cut of ["recorded, never reached", "sent, its answer lost"] as const) {
      const w = world();
      if (cut === "recorded, never reached") w.runner.startsLost = 1;
      else w.runner.answersLost = true;
      expect(JSON.stringify(await w.start()), cut).toContain("SandboxNotYet");
      w.runner.answersLost = false;
      expect(Exit.isSuccess(await w.start()), cut).toBe(true);
      // Kept, never taken back; the same run's key each time; the runner began it once.
      expect(
        w.steps.filter((s) => s.startsWith("back")),
        cut,
      ).toEqual([]);
      expect(
        w.steps
          .filter((s) => s.startsWith("counted"))
          .map((s) => `${s.split(" ")[1]} ${s.split(" ")[2]}`),
        cut,
      ).toEqual([`${NODE} ${RID}`, `${NODE} ${RID}`]);
      expect(w.runner.began, cut).toBe(1);
    }
  });

  it("is the review's alone: built over another front, it refuses", () => {
    expect(() =>
      reviewStarts({
        runner: new FakeRunner([]).port,
        runs: { counted: () => Effect.void, takenBack: () => Effect.void },
        repoNodeId: Effect.succeed(NODE),
        awaited: () => Effect.void,
      }),
    ).toThrow();
  });
});
