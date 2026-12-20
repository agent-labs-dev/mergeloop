// What the queue's requests share, one PR's or a stack layer's: how the runner's answer to a start
// is read, and whether a rebase may merge its base in.
import type { RepoName } from "@mergeloop/core";
import { Checks, type GitHub } from "@mergeloop/github";
import { SandboxError, type SandboxJob, SandboxNotYet } from "@mergeloop/queue";
import type { Front } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import { ACCEPTING, type RunnerPort, RunnerUnavailable } from "./contract.ts";
import type { RunCounts } from "./queueJob.ts";
import { runKeyOf } from "./request.ts";

/**
 * Whether the runner holds one of `jobs`, which a replayed start attaches to rather than asking
 * anything again: the one-PR job's runs, or a review's attempt. One it is still accepting may yet
 * go through or roll back, which the runner knows within its stale window: not yet. A runner that
 * cannot say, where one of them was asked before (`asked`: a start sent, its answer maybe lost),
 * may hold it: not yet, never a second run beside it. One never asked is the runner not reached,
 * as any start's.
 */
export const heldOf = (
  runner: Pick<RunnerPort, "status">,
  jobs: ReadonlyArray<Front.JobOf>,
  asked: boolean,
) => Effect.flatMap(statusesOf(runner, jobs, asked), heldIn);

/** What the runner says of each of `jobs`, as `heldOf` reads it: not yet where it cannot say. */
export const statusesOf = (
  runner: Pick<RunnerPort, "status">,
  jobs: ReadonlyArray<Front.JobOf>,
  asked: boolean,
) =>
  Effect.forEach(jobs, (job) => runner.status(job)).pipe(
    Effect.catchIf(
      (e) => e instanceof RunnerUnavailable && asked,
      () => Effect.fail(notYet(UNANSWERED)),
    ),
  );

/** Of the runner's answers, whether one is held, as `heldOf` decides it. */
export const heldIn = (
  all: ReadonlyArray<Front.Status | undefined>,
): Effect.Effect<boolean, SandboxNotYet> =>
  all.some((s) => s !== undefined && ACCEPTING.has(s.state))
    ? Effect.fail(notYet())
    : Effect.succeed(all.some((s) => s !== undefined));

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
  /**
   * Run where the start certainly never began: the runner refused it, for now or as a request it
   * will never take, or could not be found to be asked at all.
   */
  notStarted: Effect.Effect<void, never, never> = Effect.void,
) =>
  Effect.flatMap(
    Effect.catchTags(runner.start(request), {
      InvalidRequest: (e) =>
        Effect.andThen(
          notStarted,
          Effect.fail(
            new RequestRefused({ reason: `the job runner refused the request: ${e.reason}` }),
          ),
        ),
      RunnerUnavailable: (e) => Effect.andThen(notStarted, Effect.fail(e)),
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
            : Effect.flatMap(notStarted, () =>
                Effect.fail(new SandboxError({ reason: REFUSED[reply.reason] })),
              );
      }
    },
  );

/**
 * Asks `request` of the runner as a run of queue job `queueJobId`, counted first: the Rust's
 * `counted` around a sandbox call. A count that fails asks nothing. Unlike the Rust, which kept the
 * count of a job its executor did not start: a start that certainly never began (refused, or the
 * runner not found) has its count taken back, and fails the start as before. One whose answer was
 * lost, or that the runner is still taking, keeps it: it may run.
 *
 * `asked`, where given, records the request before it is counted, and so before it is sent: a
 * record that cannot be written counts nothing and sends nothing, and a count that fails forgets
 * the record. So no count stands without its record, whatever is cut between them; a record with
 * no count takes back nothing, as a take-back is of the count's own key. It records none again
 * where the start certainly never began and its count was taken back.
 */
export const askCounted = (
  runner: RunnerPort,
  runs: RunCounts,
  queueJobId: string,
  isPrivate: boolean,
  request: Front.Asked,
  asked: (requesterId: string | undefined) => Effect.Effect<void, unknown> = () => Effect.void,
) => {
  const run = runKeyOf(queueJobId, request.requesterId);
  // A take-back that fails leaves the count standing: the refusal is the start's answer.
  const takeBack = runs.takenBack(run, isPrivate, "refused");
  return Effect.andThen(
    Effect.andThen(
      asked(request.requesterId),
      Effect.tapError(runs.counted(run, isPrivate), () => Effect.ignore(asked(undefined))),
    ),
    // Its record stays while its count does, for a later start to take back.
    ask(runner, request, Effect.ignore(Effect.andThen(takeBack, Effect.ignore(asked(undefined))))),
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
