// `loop_tests/failed_restack_exit_head.rs`: a failed restack after a fix or a re-check on a lower
// stack layer. Unlike the Rust's, on purpose: here a stack's fix or re-check moves its branches all
// or none, so a restack that fails publishes nothing below, and the Rust's fix "already published
// below" never reaches its branch. What the Rust's tests hold stands: the exit heads the ejection
// records are the branches as the failed restack read them, not the heads the queue's run held
// before its job. Here an author's push to the layer above during the job is what makes the two
// differ.
import { describe, expect } from "@effect/vitest";
import type { Sandbox } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import { test } from "../../support/conformance.ts";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

type Job = Parameters<Sandbox["Service"]["start"]>[0];

/** Layer 0's head as the failing job found it. */
const found: { head?: string } = {};

/** The stack's fix (or, with `recheck`, its re-check) of layer 0 fails restacking the layer above. */
const failedRestack = (recheck: boolean) => {
  found.head = undefined;
  const run = Run.onTheLane(
    new Fake((s) => {
      s.addStack(10 as never, [1, 2] as never, [1, 2] as never);
      s.checks.set("ci", "Failed");
    }),
  );
  run.rebase.custom = (job: Job, gh) => {
    if (job.task === "rebase") return { result: run.rebase.rebase(job, job.conflicts) };
    if (job.task === "fix" && recheck)
      return { result: { kind: "event", event: { kind: "FixGaveUp", reason: "nothing to fix" } } };
    expect(job.layer).toBe(0);
    found.head = gh.state.head(1 as never);
    // The author pushes to the layer above as the job runs; the restack onto layer 0 then fails,
    // and nothing is published below.
    gh.state.push(2 as never, "pr-2-author");
    return {
      result: {
        kind: "event",
        event: {
          kind: "RestackFailed",
          reason: "restacking after it: upper layer conflicts",
          heads: gh.fetched(job.layers.map((l) => l.number)),
        },
      },
    };
  };
  return run;
};

const exitHeadsAreTheBranchesAsTheRestackReadThem = (run: Run) =>
  Effect.gen(function* () {
    yield* run.tick();
    const before = found.head;
    expect(before).toBeDefined();
    expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
    // Nothing published below: layer 0 is where the job found it.
    expect(run.gh.state.head(1 as never)).toBe(before);
    expect(run.gh.state.head(2 as never)).toBe("pr-2-author");
    const exits = yield* run.exitHeads();
    expect(exits.find(([pr]) => pr === 1)?.[1]).toBe(before);
    expect(exits.find(([pr]) => pr === 2)?.[1]).toBe("pr-2-author");
  });

describe("failed_restack_exit_head", () => {
  test(
    "failedRestackExitHeadRecordsTheHeadsAsTheyAreAfterAFixDifferingFromTheRustOnPurpose",
    () => failedRestack(false),
    exitHeadsAreTheBranchesAsTheRestackReadThem,
  );

  test(
    "failedRestackExitHeadRecordsTheHeadsAsTheyAreAfterARecheckDifferingFromTheRustOnPurpose",
    () => failedRestack(true),
    exitHeadsAreTheBranchesAsTheRestackReadThem,
  );
});
