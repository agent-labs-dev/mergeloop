// The Rust's `still_queued` before a publish beside the lane (`crates/mergepatrol/src/queue.rs`,
// its `Runs::BesideLane`): what the requester moves itself, a stack's branches or a PR's title, it
// moves only while the PR is still queued as its job was asked, as the queue judges it
// (`GettingReady.stillAsAsked`). A job of the lane's own is the lane's to judge.
import { RepoConfig, type RepoName } from "@mergeloop/core";
import type { GitHub, GitHubError } from "@mergeloop/github";
import { GettingReady, type SandboxJob } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const decodeSettings = Schema.decodeUnknownSync(RepoConfig.RepoSettings);

/** Whether `job` runs beside the lane: getting ready's, which keeps what it was asked for. */
export const besideTheLane = (job: SandboxJob): boolean => "asked" in job;

/**
 * Whether `job`'s PRs are still queued as it was asked, read now. A job of the lane's own: yes,
 * as the Rust's lane asked no more. A PR GitHub no longer has, or a stack it no longer has: no.
 */
export const stillQueued = (
  github: Pick<GitHub["Service"], "pullRequest" | "stackLayers">,
  repo: RepoName,
  job: SandboxJob,
): Effect.Effect<boolean, GitHubError> =>
  Effect.gen(function* () {
    if (!besideTheLane(job)) return true;
    const label = RepoConfig.labels(decodeSettings(job.settings)).trigger;
    const now = yield* Effect.forEach(job.layers, (layer) =>
      github
        .pullRequest(repo, layer.number)
        .pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(undefined))),
    );
    const stackLayers = job.stacked
      ? yield* github
          .stackLayers(repo, job.number)
          .pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(undefined)))
      : undefined;
    return GettingReady.stillAsAsked(job, now, job.trunk, label, stackLayers);
  });
