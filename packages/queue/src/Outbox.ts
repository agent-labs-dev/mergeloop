// The GitHub writes no step reads back, made once their step commits: the status comment. Labels
// and a PR's body are never here: the step that decides them writes them before it commits, as
// the Rust writes them before it saves.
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
// again, which is safe on GitHub itself: the status comment is edited by the id kept from its first
// write, and found by its marker when no id is kept yet.
import type { PrNumber, RepoName } from "@mergeloop/core";
import { GitHub, type GitHubError, isBudgetExceeded } from "@mergeloop/github";
import { QueueStore, RepoStore, type StoreError } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { limitUntil, META, metaNumber } from "./Meta.ts";

export type Op = { readonly op: "comment"; readonly pr: PrNumber; readonly body: string };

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

/** Makes `op`: the status comment's id, when it is a new one. */
const make = (
  repo: RepoName,
  op: Op,
): Effect.Effect<Option.Option<number>, GitHubError | StoreError, GitHub | QueueStore> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const known = yield* (yield* QueueStore).stickyComment(op.pr);
    const id = yield* gh.stickyComment(repo, op.pr, op.body, known);
    return Option.contains(known, id) ? Option.none() : Option.some(id);
  });

/** What an alarm may still make: one budget, shared by every delivery of the alarm. */
export interface Budget {
  left: number;
}

/**
 * Makes the writes that can be made, one at a time, within `budget`. Each outcome commits in its
 * own transaction: the row gone, and the comment's id kept; its retry; its drop, with its event;
 * or GitHub's rate limit, after which nothing more goes. A write the alarm had no request left
 * to send is none of these: it stays as it was.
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
      // The alarm's own allowance of requests is spent: nothing was sent, so nothing was refused.
      // The write keeps its attempts and goes at the next alarm; nothing more goes in this one.
      if (isBudgetExceeded(e)) return;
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
