// `crates/github/tests/queued_rerun.rs`, `multi_check_in_progress_rerun.rs`,
// `multi_check_second_run.rs` and `superseded_check_runs.rs`: `rerunning` on listings.
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Checks from "../src/checks.ts";

const checkRun = (over: Partial<Checks.ListedCheckRun>): Checks.ListedCheckRun => ({
  id: 0,
  name: "",
  status: "",
  conclusion: Option.none(),
  suite: Option.none(),
  completedAt: Option.none(),
  ...over,
});

const workflowRun = (over: Partial<Checks.ListedWorkflowRun>): Checks.ListedWorkflowRun => ({
  id: 0,
  workflowId: 0,
  event: "",
  status: "",
  conclusion: Option.none(),
  createdAt: "",
  suite: Option.none(),
  runStartedAt: Option.none(),
  ...over,
});

describe("listing", () => {
  it("aQueuedRerunWithItsPreviousSuccessIsStillRunning", () => {
    const listing: Checks.CheckListing = {
      // GitHub still lists the successful check from the previous attempt until the queued
      // rerun starts the job. A rerun retains its run ID and check suite ID.
      checkRuns: [
        checkRun({
          id: 100,
          name: "ci",
          status: "completed",
          conclusion: Option.some("success"),
          suite: Option.some(10),
        }),
      ],
      workflowRuns: [
        workflowRun({
          id: 1,
          workflowId: 7,
          event: "pull_request",
          status: "queued",
          createdAt: "2026-12-03T10:00:00Z",
          suite: Option.some(10),
        }),
      ],
    };
    expect(Checks.rerunning(listing, ["ci"])).toBe(true);
  });

  it("aCompletedRerunJobDoesNotHideAnotherRequiredChecksOldResult", () => {
    const completed = (id: number, name: string, at: string) =>
      checkRun({
        id,
        name,
        status: "completed",
        conclusion: Option.some("success"),
        suite: Option.some(10),
        completedAt: Option.some(at),
      });
    const listing: Checks.CheckListing = {
      checkRuns: [
        completed(100, "lint", "2026-12-03T09:01:00Z"),
        completed(101, "test", "2026-12-03T09:02:00Z"),
        completed(102, "lint", "2026-12-03T10:01:00Z"),
        checkRun({ id: 103, name: "build", status: "in_progress", suite: Option.some(10) }),
      ],
      workflowRuns: [
        workflowRun({
          id: 1,
          workflowId: 7,
          event: "pull_request",
          status: "in_progress",
          createdAt: "2026-12-03T09:00:00Z",
          suite: Option.some(10),
          runStartedAt: Option.some("2026-12-03T10:00:00Z"),
        }),
      ],
    };
    // Attempt 2 has finished lint; test depends on the still-running build, so GitHub still
    // lists test from attempt 1 until its replacement starts.
    expect(Checks.rerunning(listing, ["lint"])).toBe(false);
    expect(Checks.rerunning(listing, ["test"])).toBe(true);
    expect(Checks.rerunning(listing, ["lint", "test"])).toBe(true);
  });

  it("aNewSuiteWithOneCompletedCheckStillHasToReplaceTheOtherCheck", () => {
    const check = (id: number, name: string, suite: number, at: string) =>
      checkRun({
        id,
        name,
        status: "completed",
        conclusion: Option.some("success"),
        suite: Option.some(suite),
        completedAt: Option.some(at),
      });
    const run = (id: number, suite: number, status: string, began: string) =>
      workflowRun({
        id,
        workflowId: 7,
        event: "pull_request",
        status,
        suite: Option.some(suite),
        runStartedAt: Option.some(began),
      });
    const listing: Checks.CheckListing = {
      checkRuns: [
        check(100, "lint", 10, "2026-12-03T09:01:00Z"),
        check(101, "test", 10, "2026-12-03T09:02:00Z"),
        check(200, "lint", 20, "2026-12-03T10:01:00Z"),
        checkRun({ id: 201, name: "build", status: "in_progress", suite: Option.some(20) }),
      ],
      workflowRuns: [
        run(1, 10, "completed", "2026-12-03T09:00:00Z"),
        run(2, 20, "in_progress", "2026-12-03T10:00:00Z"),
      ],
    };
    // Run 2's test job depends on build and has not created its check run yet.
    expect(Checks.rerunning(listing, ["lint"])).toBe(false);
    expect(Checks.rerunning(listing, ["test"])).toBe(true);
    expect(Checks.rerunning(listing, ["lint", "test"])).toBe(true);
  });

  const workflow = (id: number, status: string) =>
    workflowRun({
      id,
      workflowId: 7,
      event: "pull_request",
      status,
      conclusion: status === "completed" ? Option.some("success") : Option.none(),
      createdAt: `2026-12-03T10:00:0${id}Z`,
      suite: Option.some(id * 10),
    });

  const check = (id: number, status: string) =>
    checkRun({
      id,
      name: "ci",
      status,
      conclusion: status === "completed" ? Option.some("success") : Option.none(),
      suite: Option.some(id * 10),
    });

  it("anOlderQueuedWorkflowCannotReplaceTheNewerSuccess", () => {
    const listing = {
      checkRuns: [check(2, "completed")],
      workflowRuns: [workflow(2, "completed"), workflow(1, "queued")],
    };
    expect(Checks.rerunning(listing, ["ci"])).toBe(false);
  });

  it("anOlderRunningCheckCannotReplaceTheNewerSuccess", () => {
    const listing = {
      checkRuns: [check(2, "completed"), check(1, "in_progress")],
      workflowRuns: [workflow(2, "completed"), workflow(1, "in_progress")],
    };
    expect(Checks.rerunning(listing, ["ci"])).toBe(false);
  });

  it("aNewerQueuedWorkflowCanReplaceThePreviousSuccess", () => {
    const listing = {
      checkRuns: [check(1, "completed")],
      workflowRuns: [workflow(2, "queued"), workflow(1, "completed")],
    };
    expect(Checks.rerunning(listing, ["ci"])).toBe(true);
  });
});
