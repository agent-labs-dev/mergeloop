// How a stack's run ends, told to the queue: the end of the Rust's `rebase_and_publish` for a
// stack, and of `fix` and `recheck` with their `restack` (`crates/mergepatrol/src/queue.rs`). It is
// the run's `ended`, called under the run's lock, at least once for an outcome, so it may be called
// twice.
//
// - Created, no layer moved: `Rebased` at the top's head, nothing written, as the Rust's. After a
//   fix or a re-check, its layer always moved: `Fixed` at the top's head, by the one update.
// - Created, a layer moved: one update moves every layer's branch, all or none, each leased on its
//   head as the run found it, forced only for a replay; a merged, kept or fixed layer is in it
//   unforced, so it also fails if an author pushed to one. Refused, the branches are read: all at the run's commits is done (a
//   replay of this, or an answer lost); a layer's branch at a third commit was pushed to
//   (`HeadMoved`, the layer named on its PR); else, a branch gone among them, the update failed,
//   which the queue runs again.
// - Failed: what the failing layer's delivery means, as one PR's (`nextOf`), the layer named in a
//   failure's reason (`layerFailure`): a restack above a fix fails as the Rust's
//   (`RestackFailed`, "restacking after it"), on the heads as the run found them: unlike the
//   Rust's, the fix never reached its branch, and is dropped with the run. So does a rebase of the
//   whole stack before a fix ("rebasing onto `<trunk>` before the fix"). A fix's own ending is
//   one PR's fix's: `FixFailed`, `FixGaveUp`, `HeadMoved`, or a title it proposes, set on the
//   layer's PR while its branch is where the fix found it (`Retitled`).
// - A result decided before any layer was asked, or of a re-check, is told as it is.
//
// Approvals are not carried here, unlike the Rust's `settle_reviews`: the review gate carries a
// review to a head whose changes are those it approved (`carryReview`), so a layer replayed clean
// keeps it and a layer whose agent resolved a conflict is reviewed again. The outcome keeps which
// layers moved and which were resolved, for the record.
import type { Job as Events, RepoName } from "@mergeloop/core";
import { type BranchMove, type GitData, type GitHub, isBudgetExceeded } from "@mergeloop/github";
import type { JobResult, SandboxJob } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import type { History } from "./queueJob.ts";
import { FIRST, fromRequesterId } from "./request.ts";
import { nextOf, validTitle } from "./result.ts";
import { layerFailure } from "./stack.ts";
import type { StackOutcome } from "./stackMachine.ts";
import { stillQueued } from "./stillQueued.ts";

type Created = Extract<StackOutcome, { readonly kind: "created" }>;
type Failed = Extract<StackOutcome, { readonly kind: "failed" }>;

const event = (e: Events.Event): JobResult => ({ kind: "event", event: e });

/**
 * Every layer's move, leased on its head as the run found it: forced only for a replay. A fixed
 * layer moves to its fix, which only adds to its head, unforced.
 */
export const movesOf = (job: SandboxJob, o: Created): ReadonlyArray<BranchMove> =>
  job.layers.map((l, i) => ({
    branch: l.headRefName,
    before: o.heads[i] as string,
    after: o.progress.rebased[i] as string,
    force: o.progress.moved.includes(i) && !o.progress.merged.includes(i),
  }));

/**
 * A created run's result, its branches at its commits: the top's head, on the trunk's, or after a
 * fix or a re-check, the top's head as the fix and the restack left it. With every layer's head as
 * published, which the queue tests: a branch elsewhere after it was pushed to.
 */
export const rebasedOf = (o: Created): JobResult => {
  const heads = o.progress.rebased;
  const head = heads.at(-1) as string;
  return event(
    o.fixed === null
      ? { kind: "Rebased", head, base: o.trunkSha, heads }
      : { kind: "Fixed", head, heads },
  );
};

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

/** How a rebase before a fix names its failure, as the Rust's `fix_and_publish`. */
const beforeFix = (trunk: string) => `rebasing onto \`${trunk}\` before the fix: `;

/** A failed run's result: the failing layer's delivery, as one PR's, the layer named. */
export const failedOf = (job: SandboxJob, o: Failed): JobResult => {
  const pr = job.layers[o.index]?.number as number;
  // The runner held another request under the layer's name: not the PR's, run again.
  if (o.delivery === null)
    return {
      kind: "error",
      reason: layerFailure(pr, o.reason),
      agentUnavailable: null,
      heads: o.heads,
    };
  const variant = fromRequesterId(o.delivery.who.requesterId)?.variant ?? FIRST;
  const next = nextOf(o.delivery, variant, job.trunk);
  switch (next.kind) {
    case "result": {
      const r = next.result;
      if (r.kind !== "event") return { ...r, heads: o.heads };
      // The stack's conflict is of the heads its run read as it began, not the job's.
      if (r.event.kind === "RebaseConflict")
        return event({ kind: "RebaseConflict", heads: o.heads });
      // So is its fix's failure, or give-up: the heads the run read, not the job's.
      if (r.event.kind === "FixFailed" || r.event.kind === "FixGaveUp")
        return event({ ...r.event, heads: o.heads });
      if (r.event.kind === "RebaseFailed") {
        const why = layerFailure(pr, r.event.reason);
        // After a fix or a re-check, the restack's: nothing moved, the fix dropped with it.
        return o.fixed === null
          ? event({ kind: "RebaseFailed", reason: why, heads: o.heads })
          : event({ kind: "RestackFailed", reason: `restacking after it: ${why}`, heads: o.heads });
      }
      if (r.event.kind === "RestackFailed" && r.event.reason.startsWith(beforeFix(job.trunk))) {
        const why = r.event.reason.slice(beforeFix(job.trunk).length);
        return event({
          kind: "RestackFailed",
          reason: `${beforeFix(job.trunk)}${layerFailure(pr, why)}`,
          heads: o.heads,
        });
      }
      // HeadMoved, which has none: the author's push is read afresh at the queue's next tick.
      return r;
    }
    // Only where no job starts: the run asks such a layer again as a merge otherwise
    // (`stackRun.ts`), so no merge is said to follow.
    case "again":
      return {
        kind: "error",
        reason: layerFailure(pr, next.reason),
        agentUnavailable: null,
        heads: o.heads,
      };
    // Never here: the ending sets a fix's title itself (`ending`).
    case "retitle":
      return {
        kind: "error",
        reason: "a rebase proposed a title",
        agentUnavailable: null,
        heads: o.heads,
      };
  }
};

export interface EndDeps {
  readonly repo: RepoName;
  readonly repoNodeId: Effect.Effect<string, unknown>;
  readonly github: Pick<GitHub["Service"], "branchSha" | "pullRequest" | "stackLayers">;
  readonly git: Pick<GitData["Service"], "updateBranches" | "setTitle">;
  readonly history: History;
  /** The queue's `jobFinished`. */
  readonly finished: (id: string, result: JobResult) => Effect.Effect<void, unknown>;
}

/** The run's `ended`: moves a created run's branches, then tells the queue its result. */
export const ending =
  (deps: EndDeps) =>
  (id: string, outcome: StackOutcome, job: SandboxJob): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      if (outcome.kind === "result") return yield* deps.finished(id, outcome.result);
      if (outcome.kind === "failed") {
        const title = proposedTitle(job, outcome);
        if (title !== undefined)
          return yield* deps.finished(id, yield* retitled(deps, id, job, outcome, title));
        return yield* deps.finished(id, failedOf(job, outcome));
      }
      if (outcome.progress.moved.length === 0) return yield* deps.finished(id, rebasedOf(outcome));
      // Beside the lane, a stack no longer queued as asked has nothing of it moved, as the Rust's.
      if (!(yield* stillQueued(deps.github, deps.repo, job)))
        return yield* deps.finished(id, event({ kind: "HeadMoved" }));
      const moved = yield* Effect.result(
        deps.git.updateBranches(yield* deps.repoNodeId, movesOf(job, outcome)),
      );
      if (moved._tag === "Success") return yield* deps.finished(id, rebasedOf(outcome));
      // Rate limited, or the call's own budget spent: no answer about the branches. Told nothing,
      // the telling stays owed for the run's next step.
      if (moved.failure._tag === "GitHubRateLimited" || isBudgetExceeded(moved.failure))
        return yield* Effect.fail(moved.failure);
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
          // No heads: the author's push is read afresh at the queue's next tick.
          return yield* deps.finished(id, event({ kind: "HeadMoved" }));
        }
        case "unmoved": {
          const why = moved.failure._tag === "GitHubFailed" ? moved.failure.reason : "not found";
          return yield* deps.finished(id, {
            kind: "error",
            reason: `publishing failed: ${why}`,
            agentUnavailable: null,
            heads: outcome.heads,
          });
        }
      }
    });

/** The title a failed fix's delivery proposes, if it is a fix's that proposes one. */
const proposedTitle = (job: SandboxJob, o: Failed): string | undefined => {
  if (o.delivery === null || o.delivery.request.task !== "fix") return undefined;
  const next = nextOf(o.delivery, FIRST, job.trunk);
  return next.kind === "retitle" ? next.title : undefined;
};

/**
 * The Rust's `retitle`: the title a fix proposed, set on its layer's PR while the branch is where
 * the fix found it, and told on the PR. A title GitHub would not take fails the fix.
 */
const retitled = (deps: EndDeps, id: string, job: SandboxJob, o: Failed, title: string) =>
  Effect.gen(function* () {
    const layer = job.layers[o.index];
    const asked = o.delivery?.request.expectedHead;
    if (layer === undefined || asked === undefined) return yield* Effect.die("no fixed layer");
    if (!validTitle(title))
      return event({
        kind: "FixFailed",
        reason: `the agent proposed a title GitHub would not take: ${title}`,
        heads: o.heads,
      });
    // The author pushed while the fix ran, or the branch is gone: their head is to be tested,
    // their title kept.
    const now = yield* deps.github
      .branchSha(deps.repo, layer.headRefName)
      .pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(undefined)));
    // No heads: the author's push is read afresh at the queue's next tick.
    if (now !== asked) return event({ kind: "HeadMoved" });
    // Beside the lane, a stack no longer queued as asked keeps its title.
    if (!(yield* stillQueued(deps.github, deps.repo, job))) return event({ kind: "HeadMoved" });
    yield* deps.git.setTitle(deps.repo, layer.number, title);
    yield* deps.history.record(
      layer.number,
      [{ kind: "retitled", message: title }],
      `${id}:retitled`,
    );
    return event({ kind: "Retitled", heads: o.heads });
  });
