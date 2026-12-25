import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Checks from "../src/checks.ts";

const checks = (list: ReadonlyArray<readonly [string, Checks.CheckState]>): Checks.Checks =>
  Checks.Checks.make({ byName: list });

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

const encodeChecks = Schema.encodeSync(Checks.ChecksJson);
const decodeChecks = Schema.decodeUnknownSync(Checks.ChecksJson);
const decodeState = (json: string): Checks.CheckState =>
  Schema.decodeUnknownSync(Checks.CheckState)(JSON.parse(json));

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
    const running = (w: boolean) =>
      Checks.Checks.make({ byName: [["lint", "Passed"]], workflowsRunning: Option.some(w) });
    expect(Checks.unreported(running(true), ["sift"])).toEqual([]);
    expect(Checks.unreported(running(false), ["sift"])).toEqual(["sift"]);
  });

  // Not in the Rust suite: however built, `Checks` iterates as Rust's `BTreeMap` and `BTreeSet`
  // do, which the loop relies on, as when it takes every check's name as required.
  it("checksIterateInCodePointOrderHoweverBuilt", () => {
    const c = Checks.Checks.make({
      byName: [
        ["b", "Passed"],
        ["10", "Passed"],
        ["\u{1F600}", "Passed"],
        ["9", "Passed"],
        ["\u{E000}", "Passed"],
        ["a", "Failed"],
        ["a", "Passed"],
      ],
      skipped: ["z", "10", "9", "z"],
      reruns: [
        ["9", 1],
        ["10", 2],
      ],
    });
    expect([...c.byName]).toEqual([
      ["10", "Passed"],
      ["9", "Passed"],
      ["a", "Passed"],
      ["b", "Passed"],
      ["\u{E000}", "Passed"],
      ["\u{1F600}", "Passed"],
    ]);
    expect([...c.skipped]).toEqual(["10", "9", "z"]);
    expect([...c.reruns.keys()]).toEqual(["10", "9"]);
  });

  // Not in the Rust suite. Each expectation is what serde_json gives for the input, from a copy
  // of `CheckState` run through `from_str` and `from_value` (which agree): `"ERR"` for a refusal.
  it("checkStateDecodesWhatSerdeAccepts", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [`"Pending"`, "Pending"],
      [`"Failed"`, "Failed"],
      [`{"Pending":null}`, "Pending"],
      [`{"Passed":null}`, "Passed"],
      [`{"Pending":null,"extra":1}`, "ERR"],
      [`{"Pending":null,"Failed":null}`, "ERR"],
      [`{}`, "ERR"],
      [`{"Pending":1}`, "ERR"],
      [`"pending"`, "ERR"],
      [`{"Bogus":null}`, "ERR"],
    ];
    for (const [json, want] of cases) {
      if (want === "ERR") expect(() => decodeState(json), json).toThrow();
      else expect(decodeState(json), json).toBe(want);
    }
    expect(Schema.encodeSync(Checks.CheckState)("Passed")).toBe("Passed");
  });

  // Not in the Rust suite. The read cache's `checks:<sha>`: each expectation is what serde_json
  // writes back for the input, from a copy of `Checks` run through `from_str` and `from_value`
  // (which agree), then `to_string`; `"ERR"` where it refuses the input.
  it("checksJsonIsSerdes", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        `{"by_name":{"test":"Failed","lint":"Passed","e2e":"Pending"},"skipped":["z","docs"],"workflows_running":false,"reruns":{"test":12345678901}}`,
        `{"by_name":{"e2e":"Pending","lint":"Passed","test":"Failed"},"skipped":["docs","z"],"workflows_running":false,"reruns":{"test":12345678901}}`,
      ],
      [`{"by_name":{}}`, `{"by_name":{},"skipped":[],"workflows_running":null,"reruns":{}}`],
      [
        `{"by_name":{"a":{"Passed":null}},"other":1}`,
        `{"by_name":{"a":"Passed"},"skipped":[],"workflows_running":null,"reruns":{}}`,
      ],
      [
        `{"by_name":{},"skipped":["b","a","b"]}`,
        `{"by_name":{},"skipped":["a","b"],"workflows_running":null,"reruns":{}}`,
      ],
      [`{}`, "ERR"],
      [`{"by_name":{"a":"passed"}}`, "ERR"],
      [`{"by_name":{},"reruns":{"a":-1}}`, "ERR"],
      [`{"by_name":{},"reruns":{"a":1.5}}`, "ERR"],
      [`{"by_name":{},"skipped":null}`, "ERR"],
      [`{"by_name":{},"reruns":null}`, "ERR"],
      [`{"by_name":null}`, "ERR"],
      [
        `{"by_name":{"10":"Passed","9":"Passed","0":"Failed","!":"Pending","a":"Failed"},"reruns":{"10":3,"2":4,"1":5,"!":6}}`,
        `{"by_name":{"!":"Pending","0":"Failed","10":"Passed","9":"Passed","a":"Failed"},"skipped":[],"workflows_running":null,"reruns":{"!":6,"1":5,"10":3,"2":4}}`,
      ],
      [
        `{"by_name":{"\u{E000}":"Failed","\u{1F600}":"Failed","b":"Failed"}}`,
        `{"by_name":{"b":"Failed","\u{E000}":"Failed","\u{1F600}":"Failed"},"skipped":[],"workflows_running":null,"reruns":{}}`,
      ],
      [
        `{"by_name":{"a":"Passed","a":"Failed"}}`,
        `{"by_name":{"a":"Failed"},"skipped":[],"workflows_running":null,"reruns":{}}`,
      ],
      [`{"by_name":{"a":{"Pending":null,"Failed":null}}}`, "ERR"],
      [
        `{"by_name":{},"workflows_running":true}`,
        `{"by_name":{},"skipped":[],"workflows_running":true,"reruns":{}}`,
      ],
      // serde_json also reads a struct from an array of its fields, the defaulted ones optional.
      [
        `[{"a":"Passed"}]`,
        `{"by_name":{"a":"Passed"},"skipped":[],"workflows_running":null,"reruns":{}}`,
      ],
      [
        `[{"a":"Passed"},["b","a"]]`,
        `{"by_name":{"a":"Passed"},"skipped":["a","b"],"workflows_running":null,"reruns":{}}`,
      ],
      [
        `[{},[],true,{"x":2}]`,
        `{"by_name":{},"skipped":[],"workflows_running":true,"reruns":{"x":2}}`,
      ],
      [`[{},[],null,{},1]`, "ERR"],
      [`[]`, "ERR"],
      [`[{},null]`, "ERR"],
      [`not json`, "ERR"],
    ];
    for (const [json, want] of cases) {
      if (want === "ERR") {
        expect(() => decodeChecks(json), json).toThrow();
      } else {
        expect(encodeChecks(decodeChecks(json)), json).toBe(want);
        expect(encodeChecks(decodeChecks(want)), want).toBe(want);
      }
    }
    expect(encodeChecks(Checks.Checks.empty)).toBe(
      `{"by_name":{},"skipped":[],"workflows_running":null,"reruns":{}}`,
    );
    expect(decodeChecks(`{"by_name":{}}`)).toEqual(Checks.Checks.empty);
  });

  // Not in the Rust suite: a `Checks` no `u64` could hold is refused on the way out too.
  it("checksJsonValidatesWhatItWrites", () => {
    expect(() => encodeChecks(Checks.Checks.make({ reruns: [["a", -1]] }))).toThrow();
    expect(() => encodeChecks(Checks.Checks.make({ reruns: [["a", 1.5]] }))).toThrow();
  });

  // Not in the Rust suite. The read cache's `rules:<branch>`: expectations from a copy of
  // `BranchRules` through serde_json, as for `Checks`.
  it("branchRulesJsonIsSerdes", () => {
    const toJson = (r: Checks.BranchRules) =>
      JSON.stringify(Schema.encodeSync(Checks.BranchRules)(r));
    const fromJson = (json: string) =>
      Schema.decodeUnknownSync(Checks.BranchRules)(JSON.parse(json));
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        `{"checks":["ci"],"strict":true,"merge_methods":["rebase"]}`,
        `{"checks":["ci"],"strict":true,"merge_methods":["rebase"]}`,
      ],
      [`{"checks":[],"strict":false}`, "ERR"],
      [
        `{"checks":["b","a"],"strict":false,"merge_methods":["squash","rebase","merge"],"x":1}`,
        `{"checks":["b","a"],"strict":false,"merge_methods":["squash","rebase","merge"]}`,
      ],
      [`[["ci"],true,["merge"]]`, `{"checks":["ci"],"strict":true,"merge_methods":["merge"]}`],
      [`[["ci"],true]`, "ERR"],
      [`[["ci"],true,["merge"],1]`, "ERR"],
    ];
    for (const [json, want] of cases) {
      if (want === "ERR") expect(() => fromJson(json), json).toThrow();
      else expect(toJson(fromJson(json)), json).toBe(want);
    }
    expect(toJson(Checks.defaultBranchRules)).toBe(
      `{"checks":[],"strict":false,"merge_methods":["squash","rebase","merge"]}`,
    );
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
