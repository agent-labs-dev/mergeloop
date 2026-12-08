// The GitHub writes a step decided on, made in order once it commits. A write may be made twice,
// when an eviction cuts the delivery short between the write and its row's deletion: each is
// idempotent on GitHub, as the `GitHub` contract says of labels and the sticky comment.
import type { PrNumber, RepoName } from "@mergeloop/core";
import { GitHub, type GitHubError } from "@mergeloop/github";
import { QueueStore, type StoreError } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { Sandbox, type SandboxError, type SandboxJob } from "./Sandbox.ts";

/**
 * What a failed write does to the rest: `fail` stops the delivery and fails the step, as an
 * error from the Rust's `?` ends a tick; `retry` stops it too, quietly, for the next delivery,
 * as the Rust's sync while a job runs only warns; `drop` gives the write up, as the Rust's
 * `comment_left` does.
 */
export type OnFailure = "fail" | "retry" | "drop";

export type Op =
  | {
      readonly op: "comment";
      readonly pr: PrNumber;
      readonly body: string;
      readonly onFailure: OnFailure;
    }
  | { readonly op: "addLabel"; readonly pr: PrNumber; readonly label: string }
  | { readonly op: "removeLabel"; readonly pr: PrNumber; readonly label: string }
  | { readonly op: "setBody"; readonly pr: PrNumber; readonly body: string }
  | { readonly op: "startJob"; readonly job: SandboxJob };

const onFailure = (op: Op): OnFailure => {
  switch (op.op) {
    case "comment":
      return op.onFailure;
    case "setBody":
      // A body that names the issues a merge closes never holds up the merge.
      return "drop";
    case "addLabel":
    case "removeLabel":
    case "startJob":
      return "fail";
  }
};

const make = (
  repo: RepoName,
  op: Op,
): Effect.Effect<void, GitHubError | SandboxError, GitHub | Sandbox> =>
  Effect.gen(function* () {
    switch (op.op) {
      case "comment":
        return yield* (yield* GitHub).stickyComment(repo, op.pr, op.body);
      case "addLabel":
        return yield* (yield* GitHub).addLabel(repo, op.pr, op.label);
      case "removeLabel":
        return yield* (yield* GitHub).removeLabel(repo, op.pr, op.label);
      case "setBody":
        return yield* (yield* GitHub).setBody(repo, op.pr, op.body);
      case "startJob":
        return yield* (yield* Sandbox).start(op.job);
    }
  });

/**
 * Makes the writes left, in order. A write that fails as `fail` fails the delivery; as `retry`
 * it ends it quietly, `false`, for the next. `true` once none is left.
 */
export const deliver = (
  repo: RepoName,
): Effect.Effect<boolean, GitHubError | SandboxError | StoreError, GitHub | Sandbox | QueueStore> =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    for (const { seq, op } of yield* q.outbox) {
      const write = op as Op;
      const failed = yield* make(repo, write).pipe(
        Effect.as(false),
        Effect.catch((e) => {
          switch (onFailure(write)) {
            case "fail":
              return Effect.fail(e);
            case "retry":
              return Effect.succeed(true);
            case "drop":
              return Effect.logWarning("a GitHub write was given up", e).pipe(Effect.as(false));
          }
        }),
      );
      if (failed) return false;
      yield* q.done(seq);
    }
    return true;
  });
