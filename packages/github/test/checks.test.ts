import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Checks from "../src/checks.ts";

const checks = (list: ReadonlyArray<readonly [string, Checks.CheckState]>): Checks.Checks => ({
  ...Checks.emptyChecks,
  byName: new Map(list),
});

const check = (name: string, status: string, suite: number): Checks.ListedCheckRun => ({
  id: 0,
  name,
  status,
  conclusion: Option.none(),
  suite: Option.some(suite),
  completedAt: Option.none(),
});

const run = (workflowId: number, status: string, suite: number): Checks.ListedWorkflowRun => ({
  id: 0,
  workflowId,
  event: "pull_request",
  status,
  conclusion: Option.none(),
  createdAt: "",
  suite: Option.some(suite),
  runStartedAt: Option.none(),
});

const encodeChecks = (c: Checks.Checks): string =>
  JSON.stringify(Schema.encodeSync(Checks.Checks)(c));
const decodeChecks = (json: string): Checks.Checks =>
  Schema.decodeUnknownSync(Checks.Checks)(JSON.parse(json));
const encodeRules = (r: Checks.BranchRules): string =>
  JSON.stringify(Schema.encodeSync(Checks.BranchRules)(r));
const decodeRules = (json: string): Checks.BranchRules =>
  Schema.decodeUnknownSync(Checks.BranchRules)(JSON.parse(json));

describe("checks", () => {
  it("missingRequiredCheckIsPending", () => {
    const c = checks([["lint", "Passed"]]);
    expect(Checks.verdict(c, ["test"])[0]).toBe("Pending");
  });

  it("aPassedCommitMissingARequiredCheckWaitsForItByName", () => {
    // Every reported check passed, but the required `check` never reported: the verdict still
    // waits, naming the missing check, so the hold can name it too.
    const c = checks([["lint", "Passed"]]);
    const required = ["check"];
    expect(Checks.verdict(c, required)).toEqual(["Pending", ["check"]]);
    expect(Checks.unreported(c, required)).toEqual(["check"]);
  });

  it("aRequiredCheckIsUnreportedOnlyOnceEveryReportedCheckIsDone", () => {
    const required = ["test", "sift"];
    const running = checks([
      ["test", "Passed"],
      ["build", "Pending"],
    ]);
    expect(Checks.unreported(running, required)).toEqual([]);
    const done = checks([
      ["test", "Passed"],
      ["build", "Failed"],
    ]);
    expect(Checks.unreported(done, required)).toEqual(["sift"]);
    expect(Checks.unreported(done, [])).toEqual([]);
  });

  it("withNoCheckReportedAtAllNoneIsUnreportedYet", () => {
    expect(Checks.unreported(checks([]), ["sift"])).toEqual([]);
  });

  it("onlyRequiredChecksCount", () => {
    const c = checks([
      ["test", "Passed"],
      ["flaky-optional", "Failed"],
    ]);
    expect(Checks.verdict(c, ["test"])[0]).toBe("Passed");
  });

  it("aPendingVerdictNamesTheChecksItWaitsFor", () => {
    const c = checks([
      ["lint", "Passed"],
      ["test", "Pending"],
    ]);
    expect(Checks.verdict(c, ["lint", "test", "e2e"])).toEqual(["Pending", ["test", "e2e"]]);
  });

  it("theDefaultMergeMethodStaysWhileAllowed", () => {
    const squashOnly = { ...Checks.defaultBranchRules, mergeMethods: ["squash"] };
    expect(Checks.mergeMethod(squashOnly, "merge")).toBe("squash");
    expect(Checks.mergeMethod(squashOnly, "squash")).toBe("squash");
    const noMerge = { ...Checks.defaultBranchRules, mergeMethods: ["squash", "rebase"] };
    expect(Checks.mergeMethod(noMerge, "rebase")).toBe("rebase");
    expect(Checks.mergeMethod(noMerge, "merge")).toBe("squash");
  });

  it("withoutRequiredChecksAllCount", () => {
    const c = checks([
      ["test", "Passed"],
      ["lint", "Failed"],
    ]);
    expect(Checks.verdict(c, [])).toEqual(["Failed", ["lint"]]);
  });

  it("onlyARunOfAChecksOwnWorkflowCanReportItAgain", () => {
    const ci = ["ci"];
    // ci failed in suite 1, of workflow 7; a deploy, workflow 9, waits for an approval.
    const listing: Checks.CheckListing = {
      checkRuns: [check("ci", "completed", 1), check("deploy", "waiting", 3)],
      workflowRuns: [run(7, "completed", 1), run(9, "waiting", 3)],
    };
    expect(Checks.rerunning(listing, ci)).toBe(false);
    expect(Checks.rerunning(listing, [])).toBe(true);
    // A second run of workflow 7 is queued, with no check runs yet.
    const queued = { ...listing, workflowRuns: [...listing.workflowRuns, run(7, "queued", 2)] };
    expect(Checks.rerunning(queued, ci)).toBe(true);
  });

  it("aSiblingJobStillRunningIsNotASecondRunOfTheCheck", () => {
    const listing: Checks.CheckListing = {
      checkRuns: [{ ...check("ci", "completed", 1), conclusion: Option.some("success") }],
      workflowRuns: [run(7, "in_progress", 1)],
    };
    expect(Checks.rerunning(listing, ["ci"])).toBe(false);
  });

  // Not in the Rust suite: the attempt's start against a check's finish, compared as text.
  it("aCheckFinishedBeforeTheAttemptStartedIsARerun", () => {
    const at = (completedAt: string): Checks.CheckListing => ({
      checkRuns: [
        {
          ...check("ci", "completed", 1),
          conclusion: Option.some("failure"),
          completedAt: Option.some(completedAt),
        },
      ],
      workflowRuns: [
        { ...run(7, "in_progress", 1), runStartedAt: Option.some("2026-12-01T10:00:00Z") },
      ],
    });
    expect(Checks.rerunning(at("2026-12-01T09:59:59Z"), ["ci"])).toBe(true);
    expect(Checks.rerunning(at("2026-12-01T10:00:00Z"), ["ci"])).toBe(false);
  });

  // Not in the Rust suite: `BTreeMap` order is code point order, which JavaScript's `<` is not.
  it("allChecksCountInCodePointOrder", () => {
    const c = checks([
      ["\u{1F600}", "Failed"],
      ["\u{E000}", "Failed"],
      ["b", "Failed"],
      ["a", "Failed"],
    ]);
    expect(Checks.verdict(c, [])).toEqual(["Failed", ["a", "b", "\u{E000}", "\u{1F600}"]]);
  });

  // Not in the Rust suite: a known running workflow keeps every required check unreported.
  it("aRunningWorkflowKeepsRequiredChecksUnreported", () => {
    const c = { ...checks([["lint", "Passed"]]), workflowsRunning: Option.some(true) };
    expect(Checks.unreported(c, ["sift"])).toEqual([]);
    expect(Checks.unreported({ ...c, workflowsRunning: Option.some(false) }, ["sift"])).toEqual([
      "sift",
    ]);
  });

  // Not in the Rust suite: the JSON is serde's, as the read cache's `checks:<sha>` holds it.
  it("checksRoundTripSerdeJson", () => {
    const c: Checks.Checks = {
      byName: new Map<string, Checks.CheckState>([
        ["test", "Failed"],
        ["lint", "Passed"],
        ["e2e", "Pending"],
      ]),
      skipped: new Set(["z", "docs"]),
      workflowsRunning: Option.some(false),
      reruns: new Map([["test", 12_345_678_901]]),
    };
    const json = `{"by_name":{"e2e":"Pending","lint":"Passed","test":"Failed"},"skipped":["docs","z"],"workflows_running":false,"reruns":{"test":12345678901}}`;
    expect(encodeChecks(c)).toBe(json);
    expect(Checks.checksJson(c)).toBe(json);
    expect(decodeChecks(json)).toEqual(c);
    const empty = `{"by_name":{},"skipped":[],"workflows_running":null,"reruns":{}}`;
    expect(encodeChecks(Checks.emptyChecks)).toBe(empty);
    expect(decodeChecks(empty)).toEqual(Checks.emptyChecks);
  });

  // Not in the Rust suite: what else serde accepts, and what it refuses.
  it("checksDecodeWhatSerdeAccepts", () => {
    // Every field but `by_name` defaults; serde_json reads a unit variant as `{"Name":null}` too.
    expect(decodeChecks(`{"by_name":{"a":{"Passed":null}},"other":1}`)).toEqual(
      checks([["a", "Passed"]]),
    );
    expect(decodeChecks(`{"by_name":{},"skipped":["b","a","b"]}`).skipped).toEqual(
      new Set(["a", "b"]),
    );
    expect(() => decodeChecks(`{}`)).toThrow();
    expect(() => decodeChecks(`{"by_name":{"a":"passed"}}`)).toThrow();
    expect(() => decodeChecks(`{"by_name":{},"reruns":{"a":-1}}`)).toThrow();
  });

  // Not in the Rust suite: an array-index key, which `JSON.stringify` writes first.
  it("checksJsonWritesSerdesKeyOrder", () => {
    const c = checks([
      ["9", "Passed"],
      ["10", "Passed"],
      ["a", "Failed"],
    ]);
    expect(Checks.checksJson(c)).toBe(
      `{"by_name":{"10":"Passed","9":"Passed","a":"Failed"},"skipped":[],"workflows_running":null,"reruns":{}}`,
    );
    // The Schema's encoding, stringified, puts them in index order; it decodes the same.
    expect(encodeChecks(c)).toBe(
      `{"by_name":{"9":"Passed","10":"Passed","a":"Failed"},"skipped":[],"workflows_running":null,"reruns":{}}`,
    );
    expect(decodeChecks(Checks.checksJson(c))).toEqual(c);
  });

  // Not in the Rust suite: the read cache's `rules:<branch>`.
  it("branchRulesRoundTripSerdeJson", () => {
    const rules: Checks.BranchRules = { checks: ["ci"], strict: true, mergeMethods: ["rebase"] };
    const json = `{"checks":["ci"],"strict":true,"merge_methods":["rebase"]}`;
    expect(encodeRules(rules)).toBe(json);
    expect(decodeRules(json)).toEqual(rules);
    expect(encodeRules(Checks.defaultBranchRules)).toBe(
      `{"checks":[],"strict":false,"merge_methods":["squash","rebase","merge"]}`,
    );
    // No field defaults.
    expect(() => decodeRules(`{"checks":[],"strict":false}`)).toThrow();
  });

  // Not in the Rust suite: the texts the ejection and the fix agent read.
  it("displaysAsTheRustDoes", () => {
    expect(Checks.displayJobFailure({ kind: "step", step: "test" })).toBe(
      "a test failure, in its step `test`",
    );
    expect(Checks.displayJobFailure({ kind: "infrastructure", conclusion: "timed_out" })).toBe(
      "an infrastructure failure: no step failed, and the job ended `timed_out`",
    );
    const listing: Checks.CheckListing = {
      checkRuns: [
        { ...check("ci", "completed", 1), id: 5, conclusion: Option.some("failure") },
        { ...check("lint", "queued", 1), suite: Option.none() },
      ],
      workflowRuns: [{ ...run(7, "in_progress", 1), id: 3, createdAt: "t" }],
    };
    expect(Checks.displayCheckListing(listing)).toBe(
      "check runs: ci (5, suite 1) completed failure; lint (0, suite ) queued; workflow runs: 3 (workflow 7, pull_request, suite 1, created t) in_progress;",
    );
    expect(Checks.pullRequestRun(listing)).toBe(true);
    expect(Checks.pullRequestRun({ ...listing, workflowRuns: [] })).toBe(false);
  });
});
