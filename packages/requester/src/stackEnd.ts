// How a stack's run ends, told to the queue: the end of the Rust's `rebase_and_publish` for a
// stack (`crates/mergepatrol/src/queue.rs`). It is the run's `ended`, called under the run's lock,
// at least once for an outcome, so it may be called twice.
//
// - Created, no layer moved: `Rebased` at the top's head, nothing written, as the Rust's.
// - Created, a layer moved: one update moves every layer's branch, all or none, each leased on its
//   head as the run found it, forced only for a replay; a merged or kept layer is in it unforced,
//   so it also fails if an author pushed to one. Refused, the branches are read: all at the run's
//   commits is done (a replay of this, or an answer lost); a layer's branch at a third commit was
//   pushed to (`HeadMoved`, the layer named on its PR); else, a branch gone among them, the update
//   failed, which the queue runs again.
// - Failed: what the failing layer's delivery means, as one PR's (`nextOf`), the layer named in
//   a failure's reason (`layerFailure`) and the stack's heads as the run found them.
//
// Approvals are not carried here, unlike the Rust's `settle_reviews`: the review gate carries a
// review to a head whose changes are those it approved (`carryReview`), so a layer replayed clean
// keeps it and a layer whose agent resolved a conflict is reviewed again. The outcome keeps which
// layers moved and which were resolved, for the record.
import type { Job as Events, RepoName } from "@mergeloop/core";
import type { BranchMove, GitData, GitHub } from "@mergeloop/github";
import type { JobResult, SandboxJob } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import type { History } from "./adapter.ts";
import { FIRST, fromRequesterId } from "./request.ts";
import { nextOf } from "./result.ts";
import { layerFailure } from "./stack.ts";
import type { StackOutcome } from "./stackMachine.ts";

type Created = Extract<StackOutcome, { readonly kind: "created" }>;
type Failed = Extract<StackOutcome, { readonly kind: "failed" }>;

const event = (e: Events.Event): JobResult => ({ kind: "event", event: e });

/** Every layer's move, leased on its head as the run found it: forced only for a replay. */
export const movesOf = (job: SandboxJob, o: Created): ReadonlyArray<BranchMove> =>
  job.layers.map((l, i) => ({
    branch: l.headRefName,
    before: o.heads[i] as string,
    after: o.progress.rebased[i] as string,
    force: o.progress.moved.includes(i) && !o.progress.merged.includes(i),
  }));

/** A created run's result, its branches at its commits: the top's head, on the trunk's. */
export const rebasedOf = (o: Created): JobResult =>
  event({ kind: "Rebased", head: o.progress.rebased.at(-1) as string, base: o.trunkSha });

/** A refused update, by the layers' branches as they are `now`. */
export type AfterRefused =
  | { readonly kind: "done" }
  | { readonly kind: "pushed"; readonly index: number }
  | { readonly kind: "unmoved" };

export const afterRefused = (o: Created, now: ReadonlyArray<string>): AfterRefused => {
  const index = now.findIndex((sha, i) => sha !== o.heads[i] && sha !== o.progress.rebased[i]);
  if (index >= 0) return { kind: "pushed", index };
  return now.every((sha, i) => sha === o.progress.rebased[i])
    ? { kind: "done" }
    : { kind: "unmoved" };
};

/** A failed run's result: the failing layer's delivery, as one PR's, the layer named. */
export const failedOf = (job: SandboxJob, o: Failed): JobResult => {
  const pr = job.layers[o.index]?.number as number;
  // The runner held another request under the layer's name: not the PR's, run again.
  if (o.delivery === null)
    return { kind: "error", reason: layerFailure(pr, o.reason), agentUnavailable: null };
  const variant = fromRequesterId(o.delivery.who.requesterId)?.variant ?? FIRST;
  const next = nextOf(o.delivery, variant, job.trunk);
  switch (next.kind) {
    case "result": {
      const r = next.result;
      return r.kind === "event" && r.event.kind === "RebaseFailed"
        ? event({ kind: "RebaseFailed", reason: layerFailure(pr, r.event.reason), heads: o.heads })
        : r;
    }
    // Asked again as a merge of its base: the run's own rule, which the next step brings in.
    case "again":
      return { kind: "error", reason: layerFailure(pr, next.why), agentUnavailable: null };
    case "retitle":
      return { kind: "error", reason: "a rebase proposed a title", agentUnavailable: null };
  }
};

export interface EndDeps {
  readonly repo: RepoName;
  readonly repoNodeId: Effect.Effect<string, unknown>;
  readonly github: Pick<GitHub["Service"], "branchSha">;
  readonly git: Pick<GitData["Service"], "updateBranches">;
  readonly history: History;
  /** The queue's `jobFinished`. */
  readonly finished: (id: string, result: JobResult) => Effect.Effect<void, unknown>;
}

/** The run's `ended`: moves a created run's branches, then tells the queue its result. */
export const ending =
  (deps: EndDeps) =>
  (id: string, outcome: StackOutcome, job: SandboxJob): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      if (outcome.kind === "failed") return yield* deps.finished(id, failedOf(job, outcome));
      if (outcome.progress.moved.length === 0) return yield* deps.finished(id, rebasedOf(outcome));
      const moved = yield* Effect.result(
        deps.git.updateBranches(yield* deps.repoNodeId, movesOf(job, outcome)),
      );
      if (moved._tag === "Success") return yield* deps.finished(id, rebasedOf(outcome));
      // Rate limited: told nothing, the telling stays owed for the run's next step.
      if (moved.failure._tag === "GitHubRateLimited") return yield* Effect.fail(moved.failure);
      const read = yield* Effect.forEach(job.layers, (l) =>
        deps.github.branchSha(deps.repo, l.headRefName),
      ).pipe(
        Effect.map((now) => afterRefused(outcome, now)),
        // A layer's branch is gone: the update failed, as the Rust's, and the queue is told.
        Effect.catchTag("GitHubNotFound", () => Effect.succeed({ kind: "unmoved" } as const)),
      );
      switch (read.kind) {
        case "done":
          return yield* deps.finished(id, rebasedOf(outcome));
        case "pushed": {
          const pr = job.layers[read.index]?.number as number;
          const message = `#${pr} was pushed to while its stack was rebased`;
          yield* deps.history.record(pr, [{ kind: "head-moved", message }], `${id}:head-moved`);
          return yield* deps.finished(id, event({ kind: "HeadMoved" }));
        }
        case "unmoved": {
          const why = moved.failure._tag === "GitHubFailed" ? moved.failure.reason : "not found";
          return yield* deps.finished(id, {
            kind: "error",
            reason: `publishing failed: ${why}`,
            agentUnavailable: null,
          });
        }
      }
    });
