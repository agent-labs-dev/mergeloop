// What the review's pass for one repository (`reviewRun` of `@mergeloop/review`) is made from, as
// a repository's object builds it in an alarm: the App's clients, the object's own stores, the
// run's start, and what the server knows of the repo and its workspace. Built for one alarm from
// the repository that alarm read live, never kept from one alarm to the next. Each read reads
// when it is called, never before and never kept, and answers its failure as it failed: a vault
// or store that cannot be read is a failure, never a "no". Nothing calls it yet.
//
// - Privacy: the workspace's row of the repository, as discovery last read it from GitHub's
//   listing. No GitHub read: the review reads it with every read of a PR.
// - The defaults and the review settings: the workspace's, as the queue's gate reads them.
// - In a lane: any lane of the repo's queue, alone or as a stack's layer, as the Rust's `in_lane`.
// - The model key and the plan: the vault's, as the queue's jobs ask it (`onPlanOf`).
import type { PrNumber } from "@mergeloop/core";
import { Lane } from "@mergeloop/core";
import { InstanceDefaults } from "@mergeloop/handlers";
import type { RunOf } from "@mergeloop/review";
import type { Heard, RepoStore, ReviewStore } from "@mergeloop/store";
import { Scope, Vault } from "@mergeloop/vault";
import { Settings, Workspaces } from "@mergeloop/workspace";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type appClients, type Held, onPlanOf } from "./QueueEnv.ts";

/** Why the repository's privacy cannot be told: no workspace has it, or none read it yet. */
export class PrivacyUnknown extends Data.TaggedError("PrivacyUnknown")<{
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

/** What one alarm hands the review's inputs. */
export interface ReviewInputsOf {
  /** The repository as this alarm read it live. */
  readonly held: Held;
  readonly publicUrl: string;
  readonly clients: Effect.Success<ReturnType<typeof appClients>>;
  /** The runs' starts: the runners' port's (`review.startFor`, `review.answerFor`). */
  readonly starts: Pick<RunOf, "start" | "answer">;
  readonly store: ReviewStore["Service"];
  readonly repoStore: RepoStore["Service"];
  /** What the object heard of people's replies: the review takes them, and the object clears them. */
  readonly heard: Heard["Service"];
}

/** Whether a lane of the repo's queue holds a place for `pr`: alone, or as a stack's layer. */
export const inAnyLane = (repoStore: Pick<RepoStore["Service"], "lanes">, pr: PrNumber) =>
  Effect.map(repoStore.lanes, (saved) =>
    saved.some((s) => s.lane.entries.some((e) => Lane.prs(e).includes(pr))),
  );

/** Whether repository `held` is private, as its workspace's row says now. */
export const privacyOf = (workspaces: Workspaces["Service"], held: Held) =>
  Effect.flatMap(workspaces.liveRepo(held.repoId), (row) =>
    Option.isNone(row)
      ? Effect.fail(new PrivacyUnknown({ reason: "no workspace has the repository" }))
      : Option.match(row.value.private, {
          onNone: () =>
            Effect.fail(
              new PrivacyUnknown({ reason: "the repository's visibility is not read yet" }),
            ),
          onSome: Effect.succeed,
        }),
  );

/** The review's pass's inputs for the repository `i.held` names, for this alarm. */
export const reviewInputs = (i: ReviewInputsOf) =>
  Effect.gen(function* () {
    const workspaces = yield* Workspaces;
    const settings = yield* Settings;
    const vault = yield* Vault;
    const instance = yield* InstanceDefaults;
    const { installationId, repoId } = i.held;
    return {
      repo: i.held.repo,
      github: i.clients.github,
      reviewing: i.clients.reviewing,
      botLogin: i.clients.botLogin,
      place: { installationId, repoId, publicUrl: i.publicUrl },
      store: i.store,
      repoStore: i.repoStore,
      heard: {
        replied: i.heard.replied,
        replies: i.heard.replies,
        clear: i.heard.clear,
        expire: i.heard.expireReplies,
        stillReplied: i.heard.stillReplied,
        pace: i.heard.pace,
        setPace: i.heard.setPace,
      },
      ...i.starts,
      isPrivate: privacyOf(workspaces, i.held),
      defaults: settings.inherited(installationId, instance),
      workspaceReview: settings.get(installationId, "review"),
      inLane: (pr: PrNumber) => inAnyLane(i.repoStore, pr),
      hasKey: (provider) => vault.hasModelKey(Scope.installation(installationId), provider),
      onPlan: onPlanOf(vault, installationId),
    } satisfies RunOf;
  });
