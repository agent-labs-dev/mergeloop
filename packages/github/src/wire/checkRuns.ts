// Check runs, workflow runs and jobs as GitHub's REST lists them, read as
// `crates/github/src/checks.rs` reads them.
import { Str } from "@mergeloop/core";
import type { FailedJob, JobFailure } from "../checks.ts";
import { arr, at, eq, isNull, type Json, str, u64 } from "./json.ts";

/** Whether a workflow run's status says it has yet to finish. */
export const unfinishedStatus = (status: string): boolean =>
  status === "queued" ||
  status === "pending" ||
  status === "waiting" ||
  status === "requested" ||
  status === "in_progress";

/** Whether a workflow run has yet to finish: queued, waiting, or running. */
export const unfinished = (workflowRun: Json): boolean => {
  const status = str(at(workflowRun, "status"));
  return status !== undefined && unfinishedStatus(status);
};

/** The workflow run whose check suite `run` is in. */
export const workflowRunOf = (run: Json, workflowRuns: ReadonlyArray<Json>): Json | undefined =>
  workflowRuns.find(
    (w) =>
      !isNull(at(w, "check_suite_id")) && eq(at(w, "check_suite_id"), at(run, "check_suite", "id")),
  );

/** Whether a check run failed: `failure` or `timed_out`. */
export const failed = (run: Json): boolean => {
  const c = str(at(run, "conclusion"));
  return c === "failure" || c === "timed_out";
};

/** Rust's derived order of `(bool, String, Option<u64>)`. */
const compareAge = (
  a: readonly [boolean, string, number | undefined],
  b: readonly [boolean, string, number | undefined],
): number => {
  if (a[0] !== b[0]) return a[0] ? 1 : -1;
  const byText = Str.compareCodePoints(a[1], b[1]);
  if (byText !== 0) return byText;
  if (a[2] === b[2]) return 0;
  if (a[2] === undefined) return -1;
  if (b[2] === undefined) return 1;
  return a[2] - b[2];
};

/**
 * The check run that decides each name, as GitHub's required status checks read them, in name
 * order. Of the runs of one workflow, the latest run that reports the name decides it: a later run
 * that does not report it, as when it skips the job and a skipped job reports under its `name:`
 * expression's text, leaves the earlier run's check standing. Across workflows and apps, the
 * check that finished last decides, one still running being newer than any that finished.
 */
export const latestByName = (
  runs: ReadonlyArray<Json>,
  workflowRuns: ReadonlyArray<Json>,
): Array<Json> => {
  const workflow = (r: Json): readonly [number, number] | undefined => {
    const w = workflowRunOf(r, workflowRuns);
    const id = u64(at(w, "workflow_id"));
    const runId = u64(at(w, "id"));
    return id === undefined || runId === undefined ? undefined : [id, runId];
  };
  const byName = new Map<string, Array<Json>>();
  for (const run of runs) {
    const name = str(at(run, "name"));
    if (name === undefined) continue;
    const list = byName.get(name);
    if (list === undefined) byName.set(name, [run]);
    else list.push(run);
  }
  const names = [...byName.keys()].sort(Str.compareCodePoints);
  return names.flatMap((name) => {
    const candidates = byName.get(name) ?? [];
    const newestRun = new Map<number, number>();
    for (const r of candidates) {
      const w = workflow(r);
      if (w !== undefined) newestRun.set(w[0], Math.max(newestRun.get(w[0]) ?? w[1], w[1]));
    }
    const age = (r: Json) => {
      const done = str(at(r, "completed_at"));
      return [done === undefined, done ?? "", u64(at(r, "id"))] as const;
    };
    // `max_by_key` keeps the last of equal keys.
    let best: Json | undefined;
    for (const r of candidates) {
      const w = workflow(r);
      if (w !== undefined && newestRun.get(w[0]) !== w[1]) continue;
      if (best === undefined || compareAge(age(r), age(best)) >= 0) best = r;
    }
    return best === undefined ? [] : [best];
  });
};

/** `job` as the jobs API lists it, if it failed or timed out: `FailedJob::of`. */
export const failedJobOf = (job: Json): FailedJob | undefined => {
  const conclusion = str(at(job, "conclusion"));
  if (conclusion !== "failure" && conclusion !== "timed_out") return undefined;
  const steps = arr(at(job, "steps")) ?? [];
  const step = steps.find((s) => at(s, "conclusion") === "failure");
  const stepName = str(at(step, "name"));
  const cause: JobFailure =
    stepName !== undefined
      ? { kind: "step", step: stepName }
      : { kind: "infrastructure", conclusion };
  const name = str(at(job, "name"));
  const url = str(at(job, "html_url"));
  return name === undefined || url === undefined ? undefined : { name, url, cause };
};
