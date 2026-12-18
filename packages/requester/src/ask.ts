// What the queue's requests share, one PR's or a stack layer's: how the runner's answer to a start
// is read, and whether a rebase may merge its base in.
import type { RepoName } from "@mergeloop/core";
import { Checks, type GitHub } from "@mergeloop/github";
import {
  type BillingUnavailable,
  SandboxError,
  type SandboxJob,
  SandboxNotYet,
} from "@mergeloop/queue";
import type { Front } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import type { RunnerPort } from "./contract.ts";

/** Why the runner refused a start for now, as a person reads it. */
export const REFUSED = {
  AtCapacity: "the sandbox is at capacity",
  GitHubUnavailable: "the sandbox could not read the PR from GitHub",
  Accepting: "the sandbox is still taking the job",
} as const;

/** The job's fair-use count, the queue's: run just before a run of the job is asked of the runner. */
export type Counted = Effect.Effect<void, BillingUnavailable>;

export const notYet = () => new SandboxNotYet({ reason: REFUSED.Accepting });

/** The runner refused the request itself, for good: asked again, it refuses it again. */
export class RequestRefused extends SandboxError {}

/**
 * Starts `request` through the front: taken, or attached to (`IdReused`: a replayed start another
 * reached first, the job this one's); still being taken, "not yet"; refused for now, transient.
 */
export const ask = (runner: RunnerPort, request: Front.Asked) =>
  Effect.flatMap(
    Effect.catchTag(runner.start(request), "InvalidRequest", (e) =>
      Effect.fail(
        new RequestRefused({ reason: `the job runner refused the request: ${e.reason}` }),
      ),
    ),
    (reply) => {
      switch (reply._tag) {
        case "Accepted":
        case "IdReused":
          return Effect.succeed(undefined);
        case "Refused":
          return Effect.fail(
            reply.reason === "Accepting"
              ? notYet()
              : new SandboxError({ reason: REFUSED[reply.reason] }),
          );
      }
    },
  );

/** Whether a rebase onto the trunk may merge it in instead: the Rust's `merge_method`. */
export const mayMergeOf = (
  github: Pick<GitHub["Service"], "branchRules">,
  repo: RepoName,
  job: SandboxJob,
) =>
  Effect.map(github.branchRules(repo, job.trunk), (rules) => {
    const allowed = job.mergeMethods ?? [];
    const method = Checks.mergeMethod(
      { ...rules, mergeMethods: rules.mergeMethods.filter((m) => allowed.includes(m)) },
      job.mergeMethod ?? "rebase",
    );
    return method !== "rebase";
  });
