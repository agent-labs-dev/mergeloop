// The spec a JobBox run fetches, written from the runner's record as the Rust's `job_spec` builds
// it (`queue.rs:4149-4214`): the repo and the PR's head from GitHub's record (the derived job), what
// it goes onto, its settings and its task from the request, and the Rust's own constants for the
// agent's time and turns.
//
// Not yet: the agent's API token and its URL (`resolver.api`), the proxy's per-job token, which the
// runner does not mint yet. Until it does, `api` is none, and a job whose agent is needed fails
// saying there is no key.
import { JobSpec, type Task as SpecTask } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";
import type * as J from "./job.ts";
import type * as R from "./runner.ts";

/** The agent's time and turns, the Rust's `RESOLVER_TIMEOUT` and `RESOLVER_MAX_TURNS`. */
export const RESOLVER_TIMEOUT_SECS = 15 * 60;
export const RESOLVER_MAX_TURNS = 100;

/** The job spec's task: each task's own, as its request carries it. */
const taskOf = (r: J.Request): unknown => {
  switch (r.task) {
    case "rebase":
      return { type: "rebase" };
    case "fix":
      return { type: "fix_checks", ...r.params };
    case "review":
      return { type: "review", ...r.params };
    case "answer":
      return { type: "question", ...r.params };
  }
};

const encode = Schema.encodeSync(JobSpec);
const decode = Schema.decodeUnknownSync(JobSpec);

/**
 * The JobBox's spec for `job`, as JSON text. Throws for a record with no derived job: no JobBox
 * starts before its PR is read.
 */
export const jobSpecOf = (job: R.Job): string => {
  const d = job.derived;
  if (d === undefined) throw new Error("no spec before the PR is read");
  const r = job.request;
  const s = r.settings;
  const spec = decode({
    repo: d.repo,
    clone_url: d.cloneUrl,
    // The gate adds the fetch's credential: a job holds none.
    token: "",
    head_ref: d.headRef,
    head_sha: r.expectedHead,
    trunk: r.trunk,
    trunk_sha: r.trunkSha,
    base_ref: r.base,
    upstream: r.upstream,
    pr_title: d.title,
    pr_body: d.body,
    verify: s.verify,
    leave_conflicts: false,
    resolver: {
      provider: s.provider,
      model: s.model,
      effort: s.effort,
      timeout_secs: RESOLVER_TIMEOUT_SECS,
      max_turns: RESOLVER_MAX_TURNS,
      api: null,
      settings_url: s.settingsUrl,
    },
    task: taskOf(r) as typeof SpecTask.Encoded,
    update: r.update,
  });
  return JSON.stringify(encode(spec));
};
