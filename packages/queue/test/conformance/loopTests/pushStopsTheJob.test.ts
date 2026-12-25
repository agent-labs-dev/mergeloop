// The Rust's job slots (`crates/mergepatrol/src/slots.rs`; the tests in `loop_tests.rs`): a job is
// for one head of its PR, and a push to the PR, which a tick tells the job of, stops it once its
// branch shows the push; the lane starts over on the new head. Here the job runs in the sandbox,
// which publishes as it ends: it is asked to stop by the id the lane recorded, only while it has
// yet to publish, and the lane starts over once its result comes.
import { describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { test } from "../../support/conformance.ts";
import { ofPr1, slow, stopsOf, until } from "../../support/pushed.ts";

const MIN = 60_000;

describe("loop_tests: a push while the lane's job runs", () => {
  test(
    "aPushToldStopsARunningJobAndFreesItsSlot",
    () => slow(),
    (run) =>
      Effect.gen(function* () {
        const stops = stopsOf(run);
        run.at(5 * MIN, (s) => {
          s.push(1, "pr-1-v1");
          return run.webhook();
        });
        yield* until(run, 70);
        // The job on the old head stopped by its id, at the tick the webhook brought on.
        const [first, second] = ofPr1(run);
        expect(run.rebase.cancelled).toEqual([first]);
        // The stopped run's end starts the unit over within its run: its next job, not a failure.
        expect([first, second]).toEqual(["R/main/1/1/0", "R/main/1/1/1"]);
        expect(stops).toHaveLength(1);
        expect(stops[0]).toBeGreaterThanOrEqual(5 * MIN);
        expect(stops[0]).toBeLessThan(6 * MIN);
        // Its slot freed: the next job, on the new head, began only once it stopped.
        expect(second).toBeDefined();
        expect(run.rebase.publishedFrom.get("pr-1-r2")).toBe("pr-1-v1");
        expect(run.merged()).toContain(1);
        expect(yield* run.kinds(1)).not.toContain("ejected");
      }),
  );

  test(
    "aWebhookForAHeadGithubDoesNotShowLeavesTheJobRunning",
    () => slow(),
    (run) =>
      Effect.gen(function* () {
        // Told of a push the PR's head does not show; then another PR's push.
        run.at(5 * MIN, () => run.webhook());
        run.at(6 * MIN, (s) => {
          s.push(2, "pr-2-v1");
          return run.webhook();
        });
        yield* until(run, 40);
        expect(run.rebase.cancelled).toEqual([]);
        expect(ofPr1(run)).toHaveLength(1);
        expect(run.merged()).toContain(1);
      }),
  );

  test(
    "aTickThatSeesAPushedHeadStopsTheJobOnTheOldOne",
    () => slow(),
    (run) =>
      Effect.gen(function* () {
        const stops = stopsOf(run);
        // No webhook: the poll's own tick reads the PR, a minute on at most.
        run.at(5 * MIN, (s) => s.push(1, "pr-1-v1"));
        yield* until(run, 70);
        expect(run.rebase.cancelled).toEqual([ofPr1(run)[0]]);
        expect(stops[0]).toBeLessThanOrEqual(6 * MIN + 15_000);
        expect(run.merged()).toContain(1);
      }),
  );

  test(
    "aWebhookBeforeGithubShowsThePushStopsTheJobOnALaterTick",
    () => slow(),
    (run) =>
      Effect.gen(function* () {
        const stops = stopsOf(run);
        // Told first, while GitHub still shows the old head; the push shows a minute on.
        run.at(5 * MIN, () => run.webhook());
        run.at(6 * MIN, (s) => s.push(1, "pr-1-v1"));
        yield* until(run, 70);
        expect(run.rebase.cancelled).toEqual([ofPr1(run)[0]]);
        // Not at the webhook: at the first tick whose read shows the push.
        expect(stops[0]).toBeGreaterThanOrEqual(6 * MIN);
        expect(stops[0]).toBeLessThanOrEqual(7 * MIN + 15_000);
        expect(run.merged()).toContain(1);
      }),
  );
});
