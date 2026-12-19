// What the queue's requests share, one PR's or a stack layer's: how the runner's answer to a start
// is read, and whether a rebase may merge its base in.
import type { RepoName } from "@mergeloop/core";
import { Checks, type GitHub } from "@mergeloop/github";
import { SandboxError, type SandboxJob, SandboxNotYet } from "@mergeloop/queue";
import type { Front } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import type { RunnerPort } from "./contract.ts";
import type { RunCounts } from "./queueJob.ts";
import { runKeyOf } from "./request.ts";

/** Why the runner refused a start for now, as a person reads it. */
export const REFUSED = {
  AtCapacity: "the sandbox is at capacity",
  GitHubUnavailable: "the sandbox could not read the PR from GitHub",
  Accepting: "the sandbox is still taking the job",
} as const;

export const notYet = (reason: string = REFUSED.Accepting) => new SandboxNotYet({ reason });

/** Why a start whose answer never came is not yet known, as a person reads it. */
export const UNANSWERED = "the sandbox's answer to the start was lost";

/** The runner refused the request itself, for good: asked again, it refuses it again. */
export class RequestRefused extends SandboxError {}

/**
 * Starts `request` through the front: taken, or attached to (`IdReused`: a replayed start another
 * reached first, the job this one's); still being taken, "not yet"; refused for now, transient. A
 * start whose answer never came is "not yet" too: the runner may hold it, so it is asked again
 * under the same job, never ended and started as another.
 */
export const ask = (
  runner: RunnerPort,
  request: Front.Asked,
  /** Run on the runner's own answer that it refused the start for now: the start never began. */
  refusedForNow: Effect.Effect<void, never, never> = Effect.void,
) =>
  Effect.flatMap(
    Effect.catchTags(runner.start(request), {
      InvalidRequest: (e) =>
        Effect.fail(
          new RequestRefused({ reason: `the job runner refused the request: ${e.reason}` }),
        ),
      StartUnanswered: () => Effect.fail(notYet(UNANSWERED)),
    }),
    (reply): Effect.Effect<undefined, SandboxError | SandboxNotYet> => {
      switch (reply._tag) {
        case "Accepted":
        case "IdReused":
          return Effect.succeed(undefined);
        case "Refused":
          return reply.reason === "Accepting"
            ? Effect.fail(notYet())
            : Effect.flatMap(refusedForNow, () =>
                Effect.fail(new SandboxError({ reason: REFUSED[reply.reason] })),
              );
      }
    },
  );

/**
 * Asks `request` of the runner as a run of queue job `queueJobId`, counted first: the Rust's
 * `counted` around a sandbox call. A count that fails asks nothing. Unlike the Rust, which kept the
 * count of a job its executor did not start: a run the runner refused for now, by its own answer,
 * has its count taken back, and the refusal fails the start as before.
 */
export const askCounted = (
  runner: RunnerPort,
  runs: RunCounts,
  queueJobId: string,
  isPrivate: boolean,
  request: Front.Asked,
) => {
  const run = runKeyOf(queueJobId, request.requesterId);
  return Effect.andThen(
    runs.counted(run, isPrivate),
    // A take-back that fails leaves the count standing: the refusal is the start's answer.
    ask(runner, request, Effect.ignore(runs.takenBack(run, isPrivate, "refused"))),
  );
};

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
