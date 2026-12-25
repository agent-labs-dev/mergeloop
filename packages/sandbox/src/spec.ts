// The spec a JobBox run fetches, written from the runner's record as the Rust's `job_spec` builds
// it (`queue.rs:4149-4214`): the repo and the PR's head from GitHub's record (the derived job), what
// it goes onto, its settings and its task from the request, and the Rust's own constants for the
// agent's time and turns. The agent's API (`resolver.api`) is the model proxy's, with the
// attempt's token (`proxyToken.ts`), for a job with an agent; none otherwise, and a job whose agent
// is needed then fails saying there is no key, as the Rust's does without one.
import { JobSpec, type Task as SpecTask } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";
import type * as J from "./job.ts";
import { baseUrl } from "./proxyToken.ts";
import type * as R from "./runner.ts";

/**
 * The two ceilings what a request carries must stay under, whatever the bounds let it hold: a row
 * of the object's SQLite (the platform's 2 MB, taken as 2,000,000 bytes), which the record and the
 * spec are each stored in; and Linux's one argument (`MAX_ARG_STRLEN`, 131,072 bytes), which any
 * text that becomes a process's argument by itself is. Shown at the worst case in `spec.test.ts`.
 */
export const ROW_LIMIT = 2_000_000;
export const ARG_LIMIT = 131_072;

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
 * The JobBox's spec for `job`, as JSON text, its agent calling the model proxy with `token`, the
 * attempt's, if it was given one. Throws for a record with no derived job: no JobBox starts before
 * its PR is read.
 */
export const jobSpecOf = (job: R.Job, token: string | null): string => {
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
    // A rebased layer's onto is at its restack ref, and the layer below's branch pinned at baseSha.
    onto_ref: r.task === "rebase" ? r.ontoRef : null,
    base_sha: r.task === "rebase" ? r.baseSha : null,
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
      // Only an agent's: a token given to a job without one is not written.
      api:
        token === null || !d.agent
          ? null
          : { base_url: baseUrl(s.provider, s.model), token, on_plan: s.onPlan },
      // None for a fork's PR, whatever was asked: the Rust's `job_spec` gives it none.
      settings_url: d.fork ? null : s.settingsUrl,
    },
    task: taskOf(r) as typeof SpecTask.Encoded,
    update: r.update,
  });
  return JSON.stringify(encode(spec));
};
