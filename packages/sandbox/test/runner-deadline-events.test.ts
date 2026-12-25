import { describe, expect, it } from "@effect/vitest";
import type { Pr, Request } from "../src/job.ts";
import * as R from "../src/runner.ts";

const request: Request = {
  requesterTag: "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  task: "review",
  // Changed: params added, as a review now requires (R3-F5).
  params: {
    answered: [],
    sent_back: [],
    since: null,
    reviewed: null,
    depth: "standard",
    max_turns: 100,
  },
  agent: true,
  publishMode: "move",
  trunk: "main",
  trunkSha: "7".repeat(40),
  base: null,
  upstream: null,
  update: "rebase",
  settings: {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "medium",
    verify: [],
    settingsUrl: null,
    onPlan: false,
  },
};
const pr: Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
};
const accepting = () =>
  R.step(undefined, { _tag: "Start", request, digest: "d", attempt: 1 }, 0).job;
const leased = () => R.step(accepting(), { _tag: "LeaseAcquired", attempt: 1 }, 0).job;
const booting = () => R.step(leased(), { _tag: "PrRead", pr, attempt: 1 }, 0).job;

describe("deadlines apply when an external event beats a delayed alarm", () => {
  it("rolls back an expired acceptance instead of reading the PR", () => {
    const late = R.step(accepting(), { _tag: "LeaseAcquired", attempt: 1 }, R.STALE_MS + 1);
    expect(late.job).toBeUndefined();
    expect(late.effects.map((c) => c._tag)).toEqual(["Revoke", "ReleaseLease"]);
  });

  it("rolls back an expired acceptance instead of starting a container", () => {
    const late = R.step(leased(), { _tag: "PrRead", pr, attempt: 1 }, R.STALE_MS + 1);
    expect(late.job).toBeUndefined();
    expect(late.effects.map((c) => c._tag)).toEqual(["Revoke", "ReleaseLease"]);
  });

  it("does not let a late spec fetch disarm the boot deadline", () => {
    const late = R.step(booting(), { _tag: "SpecFetched", attempt: 1, run: 1 }, R.BOOT_MS + 1);
    expect(late.job?.phase).toMatchObject({
      _tag: "Stopping",
      result: { _tag: "Failure", failure: "BootFailed" },
    });
  });

  it("does not turn a report past the run deadline into a successful output", () => {
    const working = R.step(booting(), { _tag: "SpecFetched", attempt: 1, run: 1 }, 1).job;
    const late = R.step(
      working,
      { _tag: "Done", attempt: 1, run: 1, result: { _tag: "Output", output: "too late" } },
      1 + R.RUN_MS + 1,
    );
    expect(late.job?.phase).toMatchObject({
      _tag: "Stopping",
      result: { _tag: "Failure", failure: "DeadlineExceeded" },
    });
  });
});
