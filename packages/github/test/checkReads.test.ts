// The tests of `crates/github/src/checks.rs` that exercise the reads, against the fake, with the
// Rust's fixtures verbatim; `crates/github/tests/in_progress_rerun.rs`; and the log tail.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import * as Checks from "../src/checks.ts";
import { GitHub } from "../src/GitHub.ts";
import { LOG_TAIL_BYTES, LogTail, logTail } from "../src/wire/logTail.ts";
import { repo, type Scripted, serve } from "./support/fake.ts";

const withGitHub = <A, E>(
  responses: ReadonlyArray<Scripted>,
  f: (gh: GitHub["Service"]) => Effect.Effect<A, E>,
) => {
  const fake = serve(responses);
  return { ...fake, effect: Effect.provide(GitHub.use(f), fake.layer) };
};

const ok = (body: string): Scripted => [200, "", body];
const NO_STATUSES = ok('{"total_count":0,"statuses":[]}');
const byName = (c: Checks.Checks) => Object.fromEntries(c.byName);

/** A page of `n` items under `key`, named `<prefix><i>`, of `total` in all. */
const page = (
  key: string,
  field: string,
  prefix: string,
  n: number,
  total: number,
  extra: string,
) =>
  `{"total_count":${total},"${key}":[${Array.from({ length: n }, (_, i) => `{"${field}":"${prefix}${i}",${extra}}`).join(",")}]}`;

describe("check reads", () => {
  it.effect("aWorkflowRunQueuedBehindItsConcurrencyGroupKeepsItsChecksUnreported", () =>
    Effect.gen(function* () {
      // `lint` finished; the workflow that runs `sift` waits in its concurrency group, so it
      // has no check run yet.
      const runs = `{"total_count":1,"check_runs":[
            {"name":"lint","status":"completed","conclusion":"success","check_suite":{"id":10},"app":{"slug":"github-actions"}}]}`;
      const queued = `{"total_count":2,"workflow_runs":[
            {"id":1,"workflow_id":7,"check_suite_id":10,"status":"completed"},
            {"id":2,"workflow_id":8,"check_suite_id":20,"status":"queued"}]}`;
      const done = `{"total_count":2,"workflow_runs":[
            {"id":1,"workflow_id":7,"check_suite_id":10,"status":"completed"},
            {"id":2,"workflow_id":8,"check_suite_id":20,"status":"completed"}]}`;
      const required = ["lint", "sift"];
      const { effect } = withGitHub(
        [ok(runs), ok(queued), NO_STATUSES, ok(runs), ok(done), NO_STATUSES],
        (gh) =>
          Effect.gen(function* () {
            const first = yield* gh.checks(repo(), "abc");
            expect(first.workflowsRunning).toEqual(Option.some(true));
            expect(Checks.unreported(first, required)).toEqual([]);
            const second = yield* gh.checks(repo(), "abc");
            expect(second.workflowsRunning).toEqual(Option.some(false));
            expect(Checks.unreported(second, required)).toEqual(["sift"]);
          }),
      );
      yield* effect;
    }),
  );

  it.effect("withoutAnActionsCheckRunTheWorkflowRunsAreReadOnlyWhenAsked", () =>
    Effect.gen(function* () {
      // `lint` is a commit status; the workflow that runs `sift` is queued.
      const runs = '{"total_count":0,"check_runs":[]}';
      const statuses = '{"total_count":1,"statuses":[{"context":"lint","state":"success"}]}';
      const queued = `{"total_count":1,"workflow_runs":[
            {"id":2,"workflow_id":8,"check_suite_id":20,"status":"queued"}]}`;
      const { effect, calls, lines } = withGitHub([ok(runs), ok(statuses), ok(queued)], (gh) =>
        Effect.gen(function* () {
          const checks = yield* gh.checks(repo(), "abc");
          expect(checks.workflowsRunning).toEqual(Option.none());
          expect(calls.length).toBe(2);
          expect(yield* gh.workflowsRunning(repo(), "abc")).toBe(true);
        }),
      );
      yield* effect;
      expect(lines()[2]).toBe("GET /repos/o/r/actions/runs?head_sha=abc&per_page=100&page=1");
    }),
  );

  it.effect("checksPastTheFirstPageCount", () =>
    Effect.gen(function* () {
      const passed = '"status":"completed","conclusion":"success"';
      const { effect, lines } = withGitHub(
        [
          ok(page("check_runs", "name", "run", 100, 101, passed)),
          ok(page("check_runs", "name", "late", 1, 101, '"status":"queued"')),
          ok(page("statuses", "context", "ctx", 100, 101, '"state":"success"')),
          ok(page("statuses", "context", "slow", 1, 101, '"state":"pending"')),
        ],
        (gh) => gh.checks(repo(), "abc"),
      );
      const checks = yield* effect;
      expect(checks.byName.size).toBe(202);
      expect(Checks.verdict(checks, ["late0", "slow0", "run99"])).toEqual([
        "Pending",
        ["late0", "slow0"],
      ]);
      expect(lines()).toEqual([
        "GET /repos/o/r/commits/abc/check-runs?filter=latest&per_page=100&page=1",
        "GET /repos/o/r/commits/abc/check-runs?filter=latest&per_page=100&page=2",
        "GET /repos/o/r/commits/abc/status?per_page=100&page=1",
        "GET /repos/o/r/commits/abc/status?per_page=100&page=2",
      ]);
    }),
  );

  it.effect("aFailedGateJobBringsTheLogsOfTheFailedJobsItGates", () =>
    Effect.gen(function* () {
      const run = (id: number, name: string, conclusion: string, suite: number) =>
        `{"id":${id},"name":"${name}","conclusion":"${conclusion}","check_suite":{"id":${suite}},"app":{"slug":"github-actions"},"output":{}}`;
      const runs = `{"total_count":4,"check_runs":[${[
        run(1, "Integration Tests", "failure", 7),
        run(2, "Integration Tests / shard-1", "success", 7),
        run(3, "Integration Tests / shard-2", "failure", 7),
        run(4, "Lint", "failure", 8),
      ].join(",")}]}`;
      const { effect, lines } = withGitHub(
        [
          ok(runs),
          ok('{"total_count":0,"workflow_runs":[]}'),
          ok("Integration suite failed"),
          ok("FAIL auth.test.ts > reads the user once"),
          NO_STATUSES,
        ],
        (gh) => gh.checkFailures(repo(), "abc", ["Integration Tests"]),
      );
      const failures = yield* effect;
      expect(failures.map((f) => f.name)).toEqual([
        "Integration Tests",
        "Integration Tests / shard-2",
      ]);
      expect(failures[1]?.details).toContain("FAIL auth.test.ts");
      expect(lines().slice(2, 4)).toEqual([
        "GET /repos/o/r/actions/jobs/1/logs",
        "GET /repos/o/r/actions/jobs/3/logs",
      ]);
    }),
  );

  it.effect("aCancelledRunWaitsForTheLaterRunThatReplacedIt", () =>
    Effect.gen(function* () {
      // Two pushes in a second ran the workflow twice. The first run was cancelled, and its
      // gate failed; the second still runs, and has no gate yet.
      const runs = `{"total_count":3,"check_runs":[
            {"name":"Integration Tests / shard-1","status":"in_progress","check_suite":{"id":20},"app":{"slug":"github-actions"}},
            {"name":"Integration Tests","status":"completed","conclusion":"failure","check_suite":{"id":10},"app":{"slug":"github-actions"}},
            {"name":"Lint","status":"completed","conclusion":"failure","check_suite":{"id":30},"app":{"slug":"github-actions"}}]}`;
      const workflowRuns = `{"total_count":3,"workflow_runs":[
            {"id":2,"workflow_id":7,"check_suite_id":20,"status":"in_progress"},
            {"id":1,"workflow_id":7,"check_suite_id":10,"status":"completed"},
            {"id":3,"workflow_id":8,"check_suite_id":30,"status":"completed"}]}`;
      const { effect } = withGitHub([ok(runs), ok(workflowRuns), NO_STATUSES], (gh) =>
        gh.checks(repo(), "abc"),
      );
      const checks = yield* effect;
      expect(Checks.verdict(checks, ["Integration Tests"])).toEqual([
        "Pending",
        ["Integration Tests"],
      ]);
      expect(Checks.verdict(checks, ["Lint"])).toEqual(["Failed", ["Lint"]]);
    }),
  );

  it.effect("aLaterRunThatSkipsARequiredCheckUnderAnotherNameDoesNotHideIt", () =>
    Effect.gen(function* () {
      // nebula-desktop PR #6303's head: three runs of one workflow. The first ran the required
      // jobs and passed; the two later ones skipped them, and a skipped job reports under its
      // `name:` expression's text, so they never report the required names.
      const runs = `{"total_count":22,"check_runs":[
            {"id":144206428290,"name":"github.event_name && 'Desktop Pack Gate'","status":"completed","conclusion":"skipped","check_suite":{"id":127360383410},"app":{"slug":"github-actions"}},
            {"id":144206426789,"name":"github.event_name && 'Desktop Vitest'","status":"completed","conclusion":"skipped","check_suite":{"id":127360383410},"app":{"slug":"github-actions"}},
            {"id":144206426042,"name":"github.event_name && 'Umbrella Bun test'","status":"completed","conclusion":"skipped","check_suite":{"id":127360383410},"app":{"slug":"github-actions"}},
            {"id":144206425750,"name":"github.event_name && 'CLI Bun test'","status":"completed","conclusion":"skipped","check_suite":{"id":127360383410},"app":{"slug":"github-actions"}},
            {"id":144206425011,"name":"github.event_name && 'Lint and ratchets'","status":"completed","conclusion":"skipped","check_suite":{"id":127360383410},"app":{"slug":"github-actions"}},
            {"id":144206425006,"name":"github.event_name && 'Typecheck and build'","status":"completed","conclusion":"skipped","check_suite":{"id":127360383410},"app":{"slug":"github-actions"}},
            {"id":144206422673,"name":"Source checks","status":"completed","conclusion":"success","check_suite":{"id":127360383410},"app":{"slug":"github-actions"}},
            {"id":144187246677,"name":"Desktop Pack Gate","status":"completed","conclusion":"success","check_suite":{"id":127345244986},"app":{"slug":"github-actions"}},
            {"id":144186637905,"name":"github.event_name && 'Desktop Pack Gate'","status":"completed","conclusion":"skipped","check_suite":{"id":127345280329},"app":{"slug":"github-actions"}},
            {"id":144186637368,"name":"Socket Security: Pull Request Alerts","status":"completed","conclusion":"success","check_suite":{"id":127345221055},"app":{"slug":"socket-security"}},
            {"id":144186637167,"name":"github.event_name && 'CLI Bun test'","status":"completed","conclusion":"skipped","check_suite":{"id":127345280329},"app":{"slug":"github-actions"}},
            {"id":144186636988,"name":"github.event_name && 'Desktop Vitest'","status":"completed","conclusion":"skipped","check_suite":{"id":127345280329},"app":{"slug":"github-actions"}},
            {"id":144186636279,"name":"github.event_name && 'Typecheck and build'","status":"completed","conclusion":"skipped","check_suite":{"id":127345280329},"app":{"slug":"github-actions"}},
            {"id":144186635298,"name":"github.event_name && 'Umbrella Bun test'","status":"completed","conclusion":"skipped","check_suite":{"id":127345280329},"app":{"slug":"github-actions"}},
            {"id":144186634901,"name":"github.event_name && 'Lint and ratchets'","status":"completed","conclusion":"skipped","check_suite":{"id":127345280329},"app":{"slug":"github-actions"}},
            {"id":144186632663,"name":"Source checks","status":"completed","conclusion":"success","check_suite":{"id":127345280329},"app":{"slug":"github-actions"}},
            {"id":144186586706,"name":"Desktop Vitest","status":"completed","conclusion":"success","check_suite":{"id":127345244986},"app":{"slug":"github-actions"}},
            {"id":144186586377,"name":"Umbrella Bun test","status":"completed","conclusion":"success","check_suite":{"id":127345244986},"app":{"slug":"github-actions"}},
            {"id":144186586376,"name":"CLI Bun test","status":"completed","conclusion":"success","check_suite":{"id":127345244986},"app":{"slug":"github-actions"}},
            {"id":144186585985,"name":"Source checks","status":"completed","conclusion":"success","check_suite":{"id":127345244986},"app":{"slug":"github-actions"}},
            {"id":144186585828,"name":"Typecheck and build","status":"completed","conclusion":"success","check_suite":{"id":127345244986},"app":{"slug":"github-actions"}},
            {"id":144186585115,"name":"Lint and ratchets","status":"completed","conclusion":"success","check_suite":{"id":127345244986},"app":{"slug":"github-actions"}}]}`;
      const workflowRuns = `{"total_count":3,"workflow_runs":[
            {"id":47092958204,"workflow_id":264948576,"check_suite_id":127360383410,"status":"completed","run_attempt":1},
            {"id":47087282014,"workflow_id":264948576,"check_suite_id":127345280329,"status":"completed","run_attempt":1},
            {"id":47087268633,"workflow_id":264948576,"check_suite_id":127345244986,"status":"completed","run_attempt":1}]}`;
      const { effect } = withGitHub([ok(runs), ok(workflowRuns), NO_STATUSES], (gh) =>
        gh.checks(repo(), "abc"),
      );
      const checks = yield* effect;
      const required = [
        "CLI Bun test",
        "Desktop Pack Gate",
        "Desktop Vitest",
        "Lint and ratchets",
        "Typecheck and build",
        "Umbrella Bun test",
      ];
      expect(Checks.verdict(checks, required)).toEqual(["Passed", []]);
      expect(Checks.unreported(checks, required)).toEqual([]);
    }),
  );

  it.effect("theLatestRunOfAWorkflowThatReportsANameDecidesIt", () =>
    Effect.gen(function* () {
      // Two finished runs of workflow 7: `scan` was cancelled in the first and passed in the
      // second; `test` failed in the second, though the first's passed after it. `lint` failed
      // in the first, and another app's `lint` passed after it.
      const runs = `{"total_count":6,"check_runs":[
            {"id":11,"name":"scan","status":"completed","conclusion":"cancelled","completed_at":"2026-12-03T10:00:00Z","check_suite":{"id":10},"app":{"slug":"github-actions"}},
            {"id":22,"name":"test","status":"completed","conclusion":"failure","completed_at":"2026-12-03T10:06:00Z","check_suite":{"id":20},"app":{"slug":"github-actions"}},
            {"id":21,"name":"scan","status":"completed","conclusion":"success","completed_at":"2026-12-03T10:05:00Z","check_suite":{"id":20},"app":{"slug":"github-actions"}},
            {"id":12,"name":"test","status":"completed","conclusion":"success","completed_at":"2026-12-03T10:10:00Z","check_suite":{"id":10},"app":{"slug":"github-actions"}},
            {"id":13,"name":"lint","status":"completed","conclusion":"failure","completed_at":"2026-12-03T10:01:00Z","check_suite":{"id":10},"app":{"slug":"github-actions"}},
            {"id":31,"name":"lint","status":"completed","conclusion":"success","completed_at":"2026-12-03T10:09:00Z","check_suite":{"id":30},"app":{"slug":"other-ci"}}]}`;
      const workflowRuns = `{"total_count":2,"workflow_runs":[
            {"id":1,"workflow_id":7,"check_suite_id":10,"status":"completed","run_attempt":1},
            {"id":2,"workflow_id":7,"check_suite_id":20,"status":"completed","run_attempt":1}]}`;
      const { effect } = withGitHub([ok(runs), ok(workflowRuns), NO_STATUSES], (gh) =>
        gh.checks(repo(), "abc"),
      );
      const checks = yield* effect;
      expect(byName(checks)).toMatchObject({ scan: "Passed", test: "Failed", lint: "Passed" });
      expect([...checks.reruns]).toEqual([["test", 2]]);
    }),
  );

  it.effect("aFailedGateBringsItsOwnRunsJobsThoughALaterRunHasOneOfThatName", () =>
    Effect.gen(function* () {
      // Run 1 has the failed gate and its failed `shard`; run 2 skipped the gate under another
      // name, and its `shard` passed.
      const run = (id: number, name: string, conclusion: string, suite: number) =>
        `{"id":${id},"name":"${name}","status":"completed","conclusion":"${conclusion}","check_suite":{"id":${suite}},"app":{"slug":"github-actions"},"output":{}}`;
      const runs = `{"total_count":3,"check_runs":[${[
        run(1, "gate", "failure", 10),
        run(2, "shard", "failure", 10),
        run(3, "shard", "success", 20),
      ].join(",")}]}`;
      const { effect, lines } = withGitHub(
        [
          ok(runs),
          ok(`{"total_count":2,"workflow_runs":[
                    {"id":1,"workflow_id":7,"check_suite_id":10,"status":"completed"},
                    {"id":2,"workflow_id":7,"check_suite_id":20,"status":"completed"}]}`),
          ok("gate failed"),
          ok("FAIL shard"),
          NO_STATUSES,
        ],
        (gh) => gh.checkFailures(repo(), "abc", ["gate"]),
      );
      const failures = yield* effect;
      expect(failures.map((f) => f.name)).toEqual(["gate", "shard"]);
      expect(lines()[3]).toBe("GET /repos/o/r/actions/jobs/2/logs");
    }),
  );

  // The reads half of `a_job_failed_on_its_first_attempt_may_run_again_once`: its reruns are
  // the write ticket's.
  it.effect("aJobFailedOnItsFirstAttemptMayRunAgainOnce", () =>
    Effect.gen(function* () {
      // `test` failed on the first attempt of run 1, and `lint` on the second of run 2. Run 3
      // runs `e2e` again: its first attempt's failure is not its verdict.
      const runs = `{"total_count":4,"check_runs":[
            {"name":"test","status":"completed","conclusion":"failure","check_suite":{"id":10},"app":{"slug":"github-actions"}},
            {"name":"lint","status":"completed","conclusion":"failure","check_suite":{"id":20},"app":{"slug":"github-actions"}},
            {"name":"e2e","status":"completed","conclusion":"failure","check_suite":{"id":30},"app":{"slug":"github-actions"}},
            {"name":"build","status":"completed","conclusion":"success","check_suite":{"id":30},"app":{"slug":"github-actions"}}]}`;
      const workflowRuns = `{"total_count":3,"workflow_runs":[
            {"id":1,"workflow_id":7,"check_suite_id":10,"run_attempt":1,"status":"completed"},
            {"id":2,"workflow_id":8,"check_suite_id":20,"run_attempt":2,"status":"completed"},
            {"id":3,"workflow_id":9,"check_suite_id":30,"run_attempt":2,"status":"queued"}]}`;
      const { effect } = withGitHub([ok(runs), ok(workflowRuns), NO_STATUSES], (gh) =>
        gh.checks(repo(), "abc"),
      );
      const checks = yield* effect;
      expect([...checks.reruns]).toEqual([["test", 1]]);
      expect(byName(checks)).toMatchObject({ lint: "Failed", e2e: "Pending", build: "Passed" });
    }),
  );

  it.effect("aFailedJobSaysWhetherAStepOrItsRunnerFailed", () =>
    Effect.gen(function* () {
      const jobs = `{"total_count":4,"jobs":[
            {"name":"test","conclusion":"failure","html_url":"https://github.com/o/r/actions/runs/1/job/11",
             "steps":[{"name":"Checkout","conclusion":"success"},{"name":"Run tests","conclusion":"failure"}]},
            {"name":"e2e","conclusion":"failure","html_url":"https://github.com/o/r/actions/runs/1/job/12",
             "steps":[{"name":"Checkout","conclusion":"success"}]},
            {"name":"slow","conclusion":"timed_out","html_url":"https://github.com/o/r/actions/runs/1/job/13","steps":[]},
            {"name":"lint","conclusion":"failure","html_url":"https://github.com/o/r/actions/runs/1/job/14","steps":[]},
            {"name":"build","conclusion":"success","html_url":"https://github.com/o/r/actions/runs/1/job/15","steps":[]}]}`;
      const { effect, lines } = withGitHub([ok(jobs)], (gh) =>
        gh.failedJobs(repo(), 1, ["test", "e2e", "slow", "build"]),
      );
      const failed = yield* effect;
      expect(lines()[0]).toBe(
        "GET /repos/o/r/actions/runs/1/jobs?filter=latest&per_page=100&page=1",
      );
      const job = (name: string, n: number, cause: Checks.JobFailure) => ({
        name,
        url: `https://github.com/o/r/actions/runs/1/job/${n}`,
        cause,
      });
      expect(failed).toEqual([
        job("test", 11, { kind: "step", step: "Run tests" }),
        job("e2e", 12, { kind: "infrastructure", conclusion: "failure" }),
        job("slow", 13, { kind: "infrastructure", conclusion: "timed_out" }),
      ]);
    }),
  );

  it.effect("rulesOutOfReachOnGithubFreeCountAsNone", () =>
    Effect.gen(function* () {
      const upgrade =
        '{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature."}';
      const { effect } = withGitHub(
        [
          [403, "", upgrade],
          [403, "", upgrade],
        ],
        (gh) => gh.branchRules(repo(), "main"),
      );
      const rules = yield* effect;
      expect(rules.checks).toEqual([]);
      expect(Checks.mergeMethod(rules, "merge")).toBe("merge");
      // The contract: a 403 on classic protection makes the branch strict.
      expect(rules.strict).toBe(true);
    }),
  );

  it.effect("aRulesetNarrowsTheMergeMethods", () =>
    Effect.gen(function* () {
      const rules = `[
            {"type":"pull_request","parameters":{"allowed_merge_methods":["squash","rebase"]}},
            {"type":"required_linear_history"},
            {"type":"pull_request","parameters":{"allowed_merge_methods":["merge","rebase"]}},
            {"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"ci"}]}}]`;
      const { effect } = withGitHub([ok(rules), [404, "", "{}"]], (gh) =>
        gh.branchRules(repo(), "main"),
      );
      const read = yield* effect;
      expect(read.checks).toEqual(["ci"]);
      expect(read.mergeMethods).toEqual(["rebase"]);
      expect(Checks.mergeMethod(read, "merge")).toBe("rebase");
    }),
  );

  // Not in the Rust suite: every status the contract names, the checks sorted and once each.
  it.effect("branchRulesReadEachStatusAsTheContractSays", () =>
    Effect.gen(function* () {
      const rules = `[{"type":"required_status_checks","parameters":{"strict_required_status_checks_policy":false,"required_status_checks":[{"context":"z"},{"context":"b"}]}}]`;
      const classic = '{"strict":true,"contexts":["b","é","a"]}';
      const { effect, lines } = withGitHub(
        [
          ok(rules),
          ok(classic),
          [404, "", "{}"],
          [404, "", "{}"],
          [500, "", "{}"],
          [500, "", "{}"],
          [500, "", "{}"],
          [500, "", "{}"],
          [500, "", "{}"],
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.branchRules(repo(), "main")).toEqual({
              checks: ["a", "b", "z", "é"],
              strict: true,
              mergeMethods: ["squash", "rebase", "merge"],
            });
            expect(yield* gh.branchRules(repo(), "main")).toEqual(Checks.defaultBranchRules);
            // A 500 on the rulesets, after its retries, fails the call: no rules read as none.
            const failing = yield* Effect.forkChild(Effect.flip(gh.branchRules(repo(), "main")));
            yield* TestClock.adjust("15 seconds");
            expect(yield* Fiber.join(failing)).toMatchObject({ _tag: "GitHubFailed" });
          }),
      );
      yield* effect;
      expect(lines().length).toBe(9);
      expect(lines().slice(0, 2)).toEqual([
        "GET /repos/o/r/rules/branches/main",
        "GET /repos/o/r/branches/main/protection/required_status_checks",
      ]);
    }),
  );

  it.effect("anInProgressRerunDoesNotJudgeThePreviousAttemptsSuccess", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [
          // GitHub's lists carry `total_count`, which the Rust's fixture left out.
          ok(`{"total_count":1,"check_runs":[{
                "id":100,"name":"ci","status":"completed","conclusion":"success",
                "check_suite":{"id":10},
                "started_at":"2026-12-03T09:00:00Z",
                "completed_at":"2026-12-03T09:01:00Z"
            }]}`),
          ok(`{"total_count":1,"workflow_runs":[{
                "id":1,"workflow_id":7,"event":"pull_request",
                "status":"in_progress","conclusion":null,"check_suite_id":10,
                "run_attempt":2,"created_at":"2026-12-03T09:00:00Z",
                "run_started_at":"2026-12-03T10:00:00Z"
            }]}`),
        ],
        (gh) => gh.checkListing(repo(), "head"),
      );
      const listing = yield* effect;
      // ci finished before attempt 2 began; it is not a completed sibling of that attempt.
      expect(Checks.rerunning(listing, ["ci"])).toBe(true);
    }),
  );

  // Not in the Rust suite: the listing's timestamps in the one form `rerunning` orders as text.
  it.effect("aListingsTimestampsAreUtcToTheMillisecond", () =>
    Effect.gen(function* () {
      const { effect, lines } = withGitHub(
        [
          ok(
            '{"total_count":1,"check_runs":[{"id":1,"name":"ci","status":"completed","completed_at":"2026-12-03T10:00:00.900+01:00","check_suite":{"id":10}}]}',
          ),
          ok(
            '{"total_count":1,"workflow_runs":[{"id":2,"workflow_id":7,"status":"queued","run_started_at":"2026-12-03T09:30:00Z","created_at":"c"}]}',
          ),
        ],
        (gh) => gh.checkListing(repo(), "abc"),
      );
      const listing = yield* effect;
      expect(listing.checkRuns[0]?.completedAt).toEqual(Option.some("2026-12-03T09:00:00.900Z"));
      expect(listing.workflowRuns[0]?.runStartedAt).toEqual(
        Option.some("2026-12-03T09:30:00.000Z"),
      );
      expect(listing.workflowRuns[0]?.suite).toEqual(Option.none());
      expect(lines()).toEqual([
        "GET /repos/o/r/commits/abc/check-runs?filter=all&per_page=100&page=1",
        "GET /repos/o/r/actions/runs?head_sha=abc&per_page=100&page=1",
      ]);
    }),
  );

  // Not in the Rust suite: what `checkFailures` shows of a check run's output, annotations, log
  // and page; a log refused for want of `actions: read`; a commit status; a name never seen.
  it.effect("aFailureShowsWhatGithubShows", () =>
    Effect.gen(function* () {
      const runs = JSON.stringify({
        total_count: 2,
        check_runs: [
          {
            id: 5,
            name: "test",
            status: "completed",
            conclusion: "failure",
            check_suite: { id: 1 },
            app: { slug: "github-actions" },
            details_url: "https://x/5",
            output: {
              title: " Tests failed ",
              summary: "",
              text: "2 failed",
              annotations_count: 1,
            },
          },
          {
            id: 6,
            name: "lint",
            status: "completed",
            conclusion: "failure",
            check_suite: { id: 2 },
            app: { slug: "github-actions" },
            output: {},
          },
        ],
      });
      const statuses = JSON.stringify({
        total_count: 2,
        statuses: [
          { context: "deploy", state: "error", description: "boom", target_url: "" },
          { context: "test", state: "failure", description: "shadowed" },
        ],
      });
      const { effect, lines } = withGitHub(
        [
          ok(runs),
          ok('{"total_count":0,"workflow_runs":[]}'),
          // By name, in code point order: `lint` first.
          [403, "", '{"message":"Resource not accessible by integration"}'],
          ok('[{"path":"a.ts","start_line":3,"annotation_level":"failure","message":" bad \\n"}]'),
          ok("2026-10-29T10:00:00.1234567Z ##[error]Process completed with exit code 1."),
          ok(statuses),
        ],
        (gh) => gh.checkFailures(repo(), "abc", ["test", "lint", "deploy", "ghost"]),
      );
      const failures = yield* effect;
      expect(failures).toEqual([
        {
          name: "test",
          details:
            "Check run: failure\n\nTests failed\n\n2 failed\n\nAnnotations:\n- a.ts:3 [failure] bad\n\nThe end of the log:\n```\n##[error]Process completed with exit code 1.\n```\n\nDetails: https://x/5",
        },
        {
          name: "lint",
          details:
            "Check run: failure\n\n(No log: the GitHub App lacks the `actions: read` permission.)",
        },
        { name: "deploy", details: "Commit status: error\nDescription: boom" },
        { name: "ghost", details: "GitHub shows nothing about this check." },
      ]);
      expect(lines().slice(2, 5)).toEqual([
        "GET /repos/o/r/actions/jobs/6/logs",
        "GET /repos/o/r/check-runs/5/annotations?per_page=50",
        "GET /repos/o/r/actions/jobs/5/logs",
      ]);
    }),
  );

  it("aLogTailStartsAtALineAndDropsTheTimestamps", () => {
    const log = `${"x".repeat(LOG_TAIL_BYTES)}\n2026-10-29T10:00:00.1234567Z error[E0425]: cannot find value \`x\`\nplain line`;
    expect(logTail(log)).toBe("error[E0425]: cannot find value `x`\nplain line");
  });

  it("aLogTailEndsAtTheLastError", () => {
    const log = `FAILED test_x\n2026-10-29T10:00:00.1234567Z ##[error]Process completed with exit code 1.\n${"post-job cleanup\n".repeat(LOG_TAIL_BYTES)}`;
    expect(logTail(log)).toBe("FAILED test_x\n##[error]Process completed with exit code 1.");
  });

  // Not in the Rust suite: streamed in chunks of any size, the tail is the one the whole log
  // gives, a mark and a character split across chunks too; and only the tail is held.
  it("aLogTailStreamedInChunksIsTheWholeLogsTail", () => {
    const line = (i: number) => `2026-10-29T10:00:00.0000000Z step ${i} é\u{1F600}\n`;
    const body = Array.from({ length: 3000 }, (_, i) => line(i)).join("");
    const logs = [
      body,
      `${body}##[error]first\n${body.slice(0, 5000)}##[error]last one\npost\n`,
      `${"y".repeat(LOG_TAIL_BYTES - 3)}éé\n##[error]x`,
      "##[error]",
      "",
    ];
    const rustTail = (log: string): string => {
      // `log_tail`, over bytes, as the Rust has it.
      const bytes = new TextEncoder().encode(log);
      const mark = new TextEncoder().encode("##[error]");
      let found = -1;
      outer: for (let i = bytes.length - mark.length; i >= 0; i--) {
        for (let j = 0; j < mark.length; j++) if (bytes[i + j] !== mark[j]) continue outer;
        found = i;
        break;
      }
      let end = bytes.length;
      if (found >= 0) {
        const nl = bytes.indexOf(0x0a, found);
        end = nl >= 0 ? nl : bytes.length;
      }
      let start = Math.max(0, end - LOG_TAIL_BYTES);
      while (start < end && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
      let tail = bytes.subarray(start, end);
      if (start > 0) {
        const nl = tail.indexOf(0x0a);
        if (nl >= 0) tail = tail.subarray(nl + 1);
      }
      return new TextDecoder()
        .decode(tail)
        .split("\n")
        .filter((l, i, all) => !(i === all.length - 1 && l === ""))
        .map((l) => {
          const s = l.indexOf(" ");
          const stamp = s < 0 ? "" : l.slice(0, s);
          return s >= 0 &&
            new TextEncoder().encode(stamp).length >= 20 &&
            stamp.endsWith("Z") &&
            stamp[4] === "-"
            ? l.slice(s + 1)
            : l;
        })
        .join("\n");
    };
    for (const log of logs) {
      const bytes = new TextEncoder().encode(log);
      for (const size of [1, 7, 4096, bytes.length + 1]) {
        const tail = new LogTail();
        for (let i = 0; i < bytes.length; i += size) tail.push(bytes.subarray(i, i + size));
        expect(tail.finish(), `${log.slice(0, 20)} by ${size}`).toBe(rustTail(log));
      }
    }
  });
});
