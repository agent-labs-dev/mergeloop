// A label the queue is putting on, and GitHub does not show yet, is on its way (`adding`): never
// decided again while it goes, and never read as a person's change.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a stack's layer the queue labels", () => {
  it.effect("isLabeledOnceWhileGitHubRefusesIt", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1)]);
        s.failingAlways = ["addLabel"];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        let n = 0;
        yield* run.alarms(() => n++ >= 30, 40);
        const adds = (yield* QueueStore.use((q) => q.labelEffects)).filter((e) => {
          const op = e.op as { change: string; label: string };
          return e.pr === 2 && op.change === "add" && op.label === TRIGGER;
        });
        expect(adds).toHaveLength(1);
      }),
      run.layer,
    );
  });
});

describe("a stack ejected while its layer's label is on its way", () => {
  // Labeled on #1, the queue puts the trigger on #2, which GitHub keeps refusing; the stack's
  // checks fail. The ejection takes the trigger off #2 too, after the add: it never lands alone.
  it.effect("takesTheLabelOffThatLayerToo", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1)]);
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.failingAlways = ["addLabel"];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.kinds(pr(1)), (k) => k.includes("ejected")),
          200,
        );
        const writes = (yield* QueueStore.use((q) => q.labelEffects))
          .filter((e) => e.pr === 2 && (e.op as { label: string }).label === TRIGGER)
          .map((e) => (e.op as { change: string }).change);
        expect(writes).toEqual(["add", "remove"]);
      }),
      run.layer,
    );
  });
});

describe("a failed PR whose read does not add up", () => {
  // Ejected for its checks, a new head passes: it would be queued again, but its read miscounts
  // its label events. Nothing is decided of it until a read adds up.
  it.effect("isNotQueuedAgainUntilItsReadAddsUp", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.pr(pr(1)).labels = [FAILED];
        s.push(pr(1), "h1");
        s.checksOn.set("h1", new Map([["ci", "Passed"]]));
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(pr(1), `retry-checks:${FAILED}`, "old"));
        run.gh.state.miscounted.set(1, 1_000);
        yield* run.tick();
        yield* run.tick();
        expect(yield* run.kinds(pr(1))).not.toContain("requeued");
        run.gh.state.miscounted.delete(1);
        yield* run.tick();
        expect(yield* run.kinds(pr(1))).toContain("requeued");
      }),
      run.layer,
    );
  });
});
