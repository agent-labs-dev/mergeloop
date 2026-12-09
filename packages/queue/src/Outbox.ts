// The GitHub writes no step reads back, made once their step commits: the status comment, a PR's
// body, and the labels of a PR that has merged. The trigger and failed labels of an open PR are
// membership, read back every tick: they are never here, but written by the step that owns the PR.
//
// The rules:
// - A flat FIFO per PR. Each PR's writes go out in the order its steps decided them; one waiting
//   for its retry holds back the PR's later ones, and no other PR's.
// - Best-effort. A write is dropped, with an event, on a permanent failure (not found) or after
//   `ATTEMPTS`, retried meanwhile with a growing backoff. Nothing waits on the outbox and nothing
//   reads whether it is empty.
// - Due. A write goes once it is due and first of its PR's, chosen in SQL by `next_at`, however
//   many others wait.
// - Limits. Nothing goes during GitHub's rate limit, which a write that hits it records in its own
//   transaction; and one alarm makes at most its write budget.
//
// Delivery is at least once: a write cut short after GitHub took it, before its row went, is made
// again. Each is safe so on GitHub itself: the status comment is edited by the id kept from its
// first write, and found by its marker when no id is kept yet; the PR body is never written from a
// snapshot, as the write carries only the closing references to add; a label is a set.
import { Closing, type PrNumber, type RepoName } from "@mergeloop/core";
import { GitHub, type GitHubError } from "@mergeloop/github";
import { QueueStore, RepoStore, type StoreError } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { limitUntil, META, metaNumber } from "./Meta.ts";

export type Op =
  | { readonly op: "comment"; readonly pr: PrNumber; readonly body: string }
  /** `closes`: a `Closes #n` line for each issue the PR's commits close, to add to its body. */
  | { readonly op: "carryClosing"; readonly pr: PrNumber; readonly closes: string }
  /** Only of a PR that has merged: an open PR's labels are its step's to write. */
  | { readonly op: "removeLabel"; readonly pr: PrNumber; readonly label: string };

export const ATTEMPTS = 5;

/** How long after its `attempts`-th failure a write is tried again: 15 s, doubling, at most 10 min. */
export const backoff = (attempts: number): number =>
  Math.min(15_000 * 2 ** Math.max(0, attempts - 1), 600_000);

const describe = (e: GitHubError): string => {
  switch (e._tag) {
    case "GitHubFailed":
      return e.reason;
    case "GitHubNotFound":
      return `not found: ${e.what}`;
    case "GitHubRateLimited":
      return "rate limited";
  }
};

/** Makes `op`: the status comment's id, when it is one. */
const make = (
  repo: RepoName,
  op: Op,
): Effect.Effect<Option.Option<number>, GitHubError | StoreError, GitHub | QueueStore> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    switch (op.op) {
      case "comment": {
        const known = yield* (yield* QueueStore).stickyComment(op.pr);
        const id = yield* gh.stickyComment(repo, op.pr, op.body, known);
        return Option.contains(known, id) ? Option.none() : Option.some(id);
      }
      case "carryClosing": {
        const body = yield* gh.prBody(repo, op.pr);
        const next = Closing.bodyClosingCommitIssues(body, [op.closes], repo.toString());
        if (Option.isSome(next)) yield* gh.setBody(repo, op.pr, next.value);
        return Option.none();
      }
      case "removeLabel":
        // A label set: one GitHub has not is off already.
        yield* Effect.catchTag(
          gh.removeLabel(repo, op.pr, op.label),
          "GitHubNotFound",
          () => Effect.void,
        );
        return Option.none();
    }
  });

/** What an alarm may still make: one budget, shared by every delivery of the alarm. */
export interface Budget {
  left: number;
}

/**
 * Makes the writes that can be made, one at a time, within `budget`. Each outcome commits in its
 * own transaction: the row gone, and the comment's id kept; its retry; its drop, with its event;
 * or GitHub's rate limit, after which nothing more goes.
 */
export const deliver = (
  repo: RepoName,
  budget: Budget,
): Effect.Effect<void, StoreError, GitHub | QueueStore | RepoStore> =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    const store = yield* RepoStore;
    const now = yield* Clock.currentTimeMillis;
    if (now < (yield* metaNumber(META.rateLimitUntil))) return;
    while (budget.left > 0) {
      const [entry] = yield* q.due(now, 1);
      if (entry === undefined) return;
      budget.left -= 1;
      const op = entry.op as Op;
      const made = yield* Effect.result(make(repo, op));
      if (made._tag === "Success") {
        yield* store.transaction(
          Effect.gen(function* () {
            yield* q.done(entry.seq);
            if (Option.isSome(made.success)) yield* q.setStickyComment(op.pr, made.success.value);
          }),
        );
        continue;
      }
      const e = made.failure;
      if (e._tag === "StoreError") return yield* e;
      if (e._tag === "GitHubRateLimited") {
        yield* store.transaction(limitUntil(DateTime.toEpochMillis(e.until)));
        return;
      }
      const attempts = entry.attempts + 1;
      if (e._tag !== "GitHubNotFound" && attempts < ATTEMPTS) {
        yield* store.transaction(q.retry(entry.seq, now + backoff(attempts)));
        continue;
      }
      yield* store.transaction(
        Effect.gen(function* () {
          yield* q.done(entry.seq);
          const why = `${op.op} dropped after ${attempts} attempts: ${describe(e)}`;
          yield* store.record(entry.pr, "write-dropped", why, now);
        }),
      );
    }
  });
