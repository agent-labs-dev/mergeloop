// The reads of checks, branch rules, workflow runs and job logs: `crates/github/src/checks.rs`.
import type { CheckFailure, RepoName } from "@mergeloop/core";
import { Str } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  type BranchRules,
  type CheckListing,
  type CheckState,
  Checks,
  defaultBranchRules,
  type FailedJob,
} from "../checks.ts";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import type { Api } from "../http/Api.ts";
import { refPath } from "../http/paths.ts";
import { isSuccess } from "../http/transport.ts";
import { failed, failedJobOf, latestByName, unfinished, workflowRunOf } from "../wire/checkRuns.ts";
import { arr, at, eq, isNull, type Json, show, str, u64, WireError } from "../wire/json.ts";
import { LogTail } from "../wire/logTail.ts";
import { parsing } from "./repo.ts";

type Api_ = Api["Service"];

const ANNOTATIONS = 50;
/** How many failed jobs beside the required ones the fix agent gets the logs of. */
const UPSTREAM_JOBS = 5;

/** What the branch's rulesets and classic protection ask of a merge into it. */
export const branchRules = (
  api: Api_,
  repo: RepoName,
  branch: string,
): Effect.Effect<BranchRules, GitHubError> =>
  Effect.gen(function* () {
    let strict = defaultBranchRules.strict;
    const checks: Array<string> = [];
    let mergeMethods = [...defaultBranchRules.mergeMethods];
    const rulesRes = yield* api.request(
      "GET",
      `/repos/${repo.toString()}/rules/branches/${yield* refPath(branch)}`,
    );
    let active: ReadonlyArray<Json>;
    if (isSuccess(rulesRes.status)) active = arr(rulesRes.body) ?? [];
    // GitHub Free has no rulesets on a private repo, and answers 403 for them.
    else if (rulesRes.status === 404 || rulesRes.status === 403) active = [];
    else {
      return yield* new GitHubFailed({
        reason: `rules of ${branch}: ${rulesRes.status} ${show(rulesRes.body)}`,
      });
    }
    for (const rule of active) {
      const params = at(rule, "parameters");
      switch (str(at(rule, "type"))) {
        case "required_status_checks":
          strict ||= at(params, "strict_required_status_checks_policy") === true;
          for (const check of arr(at(params, "required_status_checks")) ?? []) {
            const c = str(at(check, "context"));
            if (c !== undefined) checks.push(c);
          }
          break;
        case "pull_request": {
          const allowed = arr(at(params, "allowed_merge_methods"));
          if (allowed !== undefined) mergeMethods = mergeMethods.filter((m) => allowed.includes(m));
          break;
        }
        case "required_linear_history":
          mergeMethods = mergeMethods.filter((m) => m !== "merge");
          break;
      }
    }
    // Classic protection needs `administration: read`. Without it, rulesets are all MergeLoop
    // sees, and the branch counts as strict: a batch would be refused on a strict one.
    const classic = yield* api.request(
      "GET",
      `/repos/${repo.toString()}/branches/${yield* refPath(branch)}/protection/required_status_checks`,
    );
    if (isSuccess(classic.status)) {
      strict ||= at(classic.body, "strict") === true;
      for (const c of arr(at(classic.body, "contexts")) ?? []) {
        const s = str(c);
        if (s !== undefined) checks.push(s);
      }
    } else if (classic.status === 403) {
      strict = true;
    } else if (classic.status !== 404) {
      return yield* new GitHubFailed({
        reason: `required status checks of ${branch}: ${classic.status} ${show(classic.body)}`,
      });
    }
    const sorted = [...new Set(checks)].sort(Str.compareCodePoints);
    return { checks: sorted, strict, mergeMethods };
  });

const workflowRunsOf = (api: Api_, repo: RepoName, sha: string) =>
  api.allPages(`/repos/${repo.toString()}/actions/runs?head_sha=${sha}`, "workflow_runs");

/**
 * The check runs on `sha`, the latest of each name in each check suite, and its workflow runs,
 * read only when a GitHub Actions check run is on it.
 */
const checkRuns = (api: Api_, repo: RepoName, sha: string) =>
  Effect.gen(function* () {
    const runs = yield* api.allPages(
      `/repos/${repo.toString()}/commits/${sha}/check-runs?filter=latest`,
      "check_runs",
    );
    if (!runs.some((r) => at(r, "app", "slug") === "github-actions")) {
      return [runs, undefined] as const;
    }
    return [runs, yield* workflowRunsOf(api, repo, sha)] as const;
  });

const statuses = (api: Api_, repo: RepoName, sha: string) =>
  api.allPages(`/repos/${repo.toString()}/commits/${sha}/status?`, "statuses");

/** The checks on `sha`, one entry per name. */
export const checks = (
  api: Api_,
  repo: RepoName,
  sha: string,
): Effect.Effect<Checks, GitHubError> =>
  Effect.gen(function* () {
    const byName: Array<readonly [string, CheckState]> = [];
    const skipped: Array<string> = [];
    const reruns: Array<readonly [string, number]> = [];
    const [runs, read] = yield* checkRuns(api, repo, sha);
    const workflowRuns = read ?? [];
    for (const run of latestByName(runs, workflowRuns)) {
      const workflowRun = workflowRunOf(run, workflowRuns);
      // Whether a run of this check's workflow on the commit has yet to finish: it may run the
      // job again, and a job run again shows its first attempt's failure until it starts; or it
      // replaced this run, which it cancelled, and has yet to create its own check of this name.
      const workflowRunning =
        workflowRun !== undefined &&
        workflowRuns.some(
          (w) => eq(at(w, "workflow_id"), at(workflowRun, "workflow_id")) && unfinished(w),
        );
      const status = str(at(run, "status"));
      const conclusion = str(at(run, "conclusion"));
      const state: CheckState =
        status === "completed" &&
        (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped")
          ? "Passed"
          : status === "completed"
            ? workflowRunning
              ? "Pending"
              : "Failed"
            : "Pending";
      const name = str(at(run, "name"));
      if (name === undefined) continue;
      byName.push([name, state]);
      const firstAttempt = workflowRun !== undefined && at(workflowRun, "run_attempt") === 1;
      const runId = firstAttempt ? u64(at(workflowRun, "id")) : undefined;
      if (state === "Failed" && runId !== undefined) reruns.push([name, runId]);
      if (conclusion === "neutral" || conclusion === "skipped") skipped.push(name);
    }
    for (const s of yield* statuses(api, repo, sha)) {
      const st = str(at(s, "state"));
      const state: CheckState =
        st === "success" ? "Passed" : st === "failure" || st === "error" ? "Failed" : "Pending";
      const name = str(at(s, "context"));
      if (name !== undefined) byName.push([name, state]);
    }
    return Checks.make({
      byName,
      skipped,
      reruns,
      workflowsRunning:
        read === undefined ? Option.none() : Option.some(read.some((w) => unfinished(w))),
    });
  });

/** Whether a workflow run on `sha` has yet to finish. */
export const workflowsRunning = (api: Api_, repo: RepoName, sha: string) =>
  Effect.map(workflowRunsOf(api, repo, sha), (runs) => runs.some((w) => unfinished(w)));

const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/**
 * An ISO 8601 timestamp as `CheckListing` keeps it: UTC, three fractional digits, `Z`, so two
 * order as text as they do in time. `undefined` for anything else: `Date.parse` would guess.
 */
export const utcMillis = (s: string): string | undefined => {
  const m = ISO.exec(s);
  if (m === null) return undefined;
  const [, y, mo, d, h, mi, se, frac = "", zone = "Z"] = m;
  const n = (v: string | undefined) => Number(v);
  if (n(mo) < 1 || n(mo) > 12 || n(d) < 1 || n(h) > 23 || n(mi) > 59 || n(se) > 59) {
    return undefined;
  }
  // An offset of hours 00 to 23 and minutes 00 to 59: `+25:00` and `+00:60` are none.
  const [zh, zm] = zone === "Z" ? [0, 0] : [n(zone.slice(1, 3)), n(zone.slice(4))];
  if (zh > 23 || zm > 59) return undefined;
  const offset = (zone[0] === "-" ? -1 : 1) * (zh * 60 + zm);
  // `setUTCFullYear`, as `Date.UTC` reads years 0 to 99 as 1900 to 1999.
  const day = new Date(0);
  day.setUTCFullYear(n(y), n(mo) - 1, n(d));
  // February 30 rolls over to March: refuse it.
  if (day.getUTCDate() !== n(d)) return undefined;
  day.setUTCHours(n(h), n(mi), n(se), n(frac.padEnd(3, "0").slice(0, 3)));
  const out = new Date(day.getTime() - offset * 60_000).toISOString();
  return /^\d{4}-/.test(out) ? out : undefined;
};

/** Every check run and workflow run on `sha`, older attempts included. */
export const checkListing = (
  api: Api_,
  repo: RepoName,
  sha: string,
): Effect.Effect<CheckListing, GitHubError> =>
  Effect.gen(function* () {
    const checkRunList = yield* api.allPages(
      `/repos/${repo.toString()}/commits/${sha}/check-runs?filter=all`,
      "check_runs",
    );
    const workflowRuns = yield* workflowRunsOf(api, repo, sha);
    const text = (v: Json) => str(v) ?? "";
    const time = (field: string) => (v: Json) => {
      const s = str(v);
      if (s === undefined) return Option.none<string>();
      const t = utcMillis(s);
      if (t === undefined)
        throw new WireError(`\`${field}\` is no ISO timestamp: ${JSON.stringify(s)}`);
      return Option.some(t);
    };
    return yield* parsing("check listing", () => ({
      checkRuns: checkRunList.map((r) => ({
        id: u64(at(r, "id")) ?? 0,
        name: text(at(r, "name")),
        status: text(at(r, "status")),
        conclusion: Option.fromUndefinedOr(str(at(r, "conclusion"))),
        suite: Option.fromUndefinedOr(u64(at(r, "check_suite", "id"))),
        completedAt: time("completed_at")(at(r, "completed_at")),
      })),
      workflowRuns: workflowRuns.map((w) => ({
        id: u64(at(w, "id")) ?? 0,
        workflowId: u64(at(w, "workflow_id")) ?? 0,
        event: text(at(w, "event")),
        status: text(at(w, "status")),
        conclusion: Option.fromUndefinedOr(str(at(w, "conclusion"))),
        createdAt: text(at(w, "created_at")),
        suite: Option.fromUndefinedOr(u64(at(w, "check_suite_id"))),
        runStartedAt: time("run_started_at")(at(w, "run_started_at")),
      })),
    }));
  });

/**
 * A check run's conclusion, output and annotations, and for a GitHub Actions job, the end of its
 * log, streamed: only the tail is kept.
 */
const checkRunDetails = (
  api: Api_,
  repo: RepoName,
  run: Json,
): Effect.Effect<string, GitHubError> =>
  Effect.gen(function* () {
    let details = `Check run: ${str(at(run, "conclusion")) ?? "failed"}`;
    const output = at(run, "output");
    for (const field of ["title", "summary", "text"]) {
      const v = str(at(output, field));
      if (v !== undefined && Str.trim(v) !== "") details += `\n\n${Str.trim(v)}`;
    }
    const id = u64(at(run, "id")) ?? 0;
    if ((u64(at(output, "annotations_count")) ?? 0) > 0) {
      const annotations = yield* api.rest(
        "GET",
        `/repos/${repo.toString()}/check-runs/${id}/annotations?per_page=${ANNOTATIONS}`,
      );
      const lines = (arr(annotations) ?? []).map(
        (a) =>
          `- ${str(at(a, "path")) ?? "?"}:${u64(at(a, "start_line")) ?? 0} [${str(at(a, "annotation_level")) ?? "?"}] ${Str.trim(str(at(a, "message")) ?? "")}`,
      );
      if (lines.length > 0) details += `\n\nAnnotations:\n${lines.join("\n")}`;
    }
    // A GitHub Actions check run is a workflow job, with the same ID. Its log needs the App's
    // `actions: read` permission, which an App created before it lacks.
    if (at(run, "app", "slug") === "github-actions") {
      const res = yield* api.stream(`/repos/${repo.toString()}/actions/jobs/${id}/logs`, (body) =>
        Effect.suspend(() => {
          const tail = new LogTail();
          return Effect.as(
            Stream.runForEach(body, (chunk) => Effect.sync(() => tail.push(chunk))),
            tail,
          );
        }),
      );
      if ("ok" in res.body) {
        // An empty log shows nothing, as the Rust reads an empty body as no log.
        if (res.body.ok.length > 0) {
          details += `\n\nThe end of the log:\n\`\`\`\n${res.body.ok.finish()}\n\`\`\``;
        }
      } else if (res.status === 403) {
        details += "\n\n(No log: the GitHub App lacks the `actions: read` permission.)";
      }
    }
    const url = str(at(run, "details_url"));
    if (url !== undefined) details += `\n\nDetails: ${url}`;
    return details;
  });

/**
 * What GitHub shows of why the checks `names` failed on `sha`: one failure per name, in order,
 * then up to 5 other failed GitHub Actions jobs of the same check suites.
 */
export const checkFailures = (
  api: Api_,
  repo: RepoName,
  sha: string,
  names: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<CheckFailure>, GitHubError> =>
  Effect.gen(function* () {
    const found = new Map<string, string>();
    const [runs, workflowRuns] = yield* checkRuns(api, repo, sha);
    const latest = latestByName(runs, workflowRuns ?? []);
    for (const run of latest) {
      const name = str(at(run, "name"));
      if (name === undefined || !names.includes(name)) continue;
      found.set(name, yield* checkRunDetails(api, repo, run));
    }
    // A required check is often a gate job that only reports that the jobs it needs failed.
    // Those jobs ran in the same workflow run, which is one check suite.
    const suites = latest
      .filter((r) => {
        const name = str(at(r, "name"));
        return (
          at(r, "app", "slug") === "github-actions" &&
          failed(r) &&
          name !== undefined &&
          found.has(name)
        );
      })
      .map((r) => at(r, "check_suite", "id"))
      .filter((id) => !isNull(id));
    const upstream: Array<CheckFailure> = [];
    const others = runs
      .filter((r) => {
        const name = str(at(r, "name"));
        return (
          failed(r) &&
          suites.some((s) => eq(s, at(r, "check_suite", "id"))) &&
          name !== undefined &&
          !names.includes(name)
        );
      })
      .slice(0, UPSTREAM_JOBS);
    for (const run of others) {
      upstream.push({
        name: str(at(run, "name")) ?? "",
        details: yield* checkRunDetails(api, repo, run),
      });
    }
    for (const s of yield* statuses(api, repo, sha)) {
      const name = str(at(s, "context"));
      if (name === undefined || !names.includes(name)) continue;
      let details = `Commit status: ${str(at(s, "state")) ?? "?"}`;
      for (const [label, field] of [
        ["Description", "description"],
        ["Details", "target_url"],
      ] as const) {
        const v = str(at(s, field));
        if (v !== undefined && v !== "") details += `\n${label}: ${v}`;
      }
      if (!found.has(name)) found.set(name, details);
    }
    // `BTreeMap::remove`: a name asked twice gets its details once, then nothing shown.
    return [
      ...names.map((name) => {
        const details = found.get(name);
        found.delete(name);
        return { name, details: details ?? "GitHub shows nothing about this check." };
      }),
      ...upstream,
    ];
  });

/** The jobs of workflow run `runId` named in `names` that failed on its latest attempt. */
export const failedJobs = (
  api: Api_,
  repo: RepoName,
  runId: number,
  names: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<FailedJob>, GitHubError> =>
  Effect.map(
    api.allPages(`/repos/${repo.toString()}/actions/runs/${runId}/jobs?filter=latest`, "jobs"),
    (jobs) =>
      jobs
        .filter((job) => names.some((n) => at(job, "name") === n))
        .flatMap((job) => {
          const f = failedJobOf(job);
          return f === undefined ? [] : [f];
        }),
  );
