// The Rust's `still_queued` before a publish beside the lane (`crates/mergepatrol/src/queue.rs`,
// its `Runs::BesideLane`): what the requester moves itself, a stack's branches or a PR's title, it
// moves only while the PR is still queued as its job was asked: each layer open, the bottom on the
// job's trunk, and the queue's label on a layer. A job of the lane's own is the lane's to judge.
import { RepoConfig, type RepoName } from "@mergeloop/core";
import type { GitHub, GitHubError } from "@mergeloop/github";
import type { SandboxJob } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const decodeSettings = Schema.decodeUnknownSync(RepoConfig.RepoSettings);

/** Whether `job` runs beside the lane: getting ready's, which keeps what it was asked for. */
export const besideTheLane = (job: SandboxJob): boolean => "asked" in job;

/**
 * Whether `job`'s PRs are still queued as it was asked, read now. A job of the lane's own: yes,
 * as the Rust's lane asked no more. A PR GitHub no longer has: no.
 */
export const stillQueued = (
  github: Pick<GitHub["Service"], "pullRequest">,
  repo: RepoName,
  job: SandboxJob,
): Effect.Effect<boolean, GitHubError> =>
  Effect.gen(function* () {
    if (!besideTheLane(job)) return true;
    const trigger = RepoConfig.labels(decodeSettings(job.settings)).trigger;
    let labeled = false;
    for (const [i, layer] of job.layers.entries()) {
      const pr = yield* github
        .pullRequest(repo, layer.number)
        .pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(undefined)));
      if (pr === undefined || pr.state !== "OPEN") return false;
      if (i === 0 && pr.baseRefName !== job.trunk) return false;
      if (pr.labels.includes(trigger)) labeled = true;
    }
    return labeled;
  });
