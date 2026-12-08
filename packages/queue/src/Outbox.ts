// The GitHub writes a step decided on, made once it commits. Delivery is at least once: a write
// cut short after GitHub took it, before its row went, is made again. Each kind is safe so on
// GitHub itself:
// - the status comment is edited by the id kept from its first write, and found by its marker
//   when no id is kept yet, so a replay edits it rather than posting a second;
// - the PR body is never written from a snapshot: the write carries the closing references, and
//   adds only those missing from the body as GitHub has it when the write is made, so a human's
//   edit meanwhile stays;
// - labels are a set on GitHub: one added or removed twice is so once. What a replay can still do
//   is undo a person's change made between the two deliveries, a window of one retry.
//
// The rules:
// - Groups. The writes of one decision on one PR are a group, as an ejection's label removal,
//   label added and comment. A group's critical writes go in order; its best-effort writes wait
//   for the critical writes before them, which make true what they say.
// - Order. Of each PR, the writes of each class go in the order decided: one that waits for its
//   retry holds back the PR's later writes of its class. A comment never holds a label back.
// - Due. A write goes once it is due and nothing above holds it, chosen in SQL by `next_at`,
//   however many others wait.
// - Give-up. A best-effort write (the comment, the body) is given up on a permanent failure or
//   after `BEST_EFFORT_ATTEMPTS`; a critical one (the labels that decide whether a PR is queued)
//   after `CRITICAL_ATTEMPTS`, retried meanwhile with a growing backoff. A critical write given up
//   takes its group's later writes with it. In the transaction that deletes it, one event says so,
//   and a removal of a label given up marks the PR's head with it, which the queue then reads as
//   without the label: see `STUCK`.
// - Hold. A lane reads nothing while a critical write of its own is undelivered; the repo's tick,
//   nothing while one of the repo's own is.
// - Limits. Nothing goes during GitHub's rate limit, which a write that hits it records; and one
//   alarm makes at most its write budget.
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
  | { readonly op: "addLabel"; readonly pr: PrNumber; readonly label: string }
  /** `head`: the PR's head the decision saw, which a removal given up marks. */
  | {
      readonly op: "removeLabel";
      readonly pr: PrNumber;
      readonly label: string;
      readonly head?: string;
    };

/**
 * The label head that marks a removal of `label` given up, at the head it was meant for: the queue
 * reads the PR as without `label` at that head. A later delivery of a write of that label clears
 * it; so does a new head, as the mark no longer matches; and a tick that sees the PR without the
 * label lets it go, so a person who takes the label off and puts it back, a tick apart, queues the
 * PR again.
 */
export const STUCK = "stuck-label:";

export const isCritical = (op: Op): boolean => {
  switch (op.op) {
    case "comment":
    case "carryClosing":
      return false;
    case "addLabel":
    case "removeLabel":
      return true;
  }
};

export const BEST_EFFORT_ATTEMPTS = 5;
export const CRITICAL_ATTEMPTS = 8;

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

const make = (
  repo: RepoName,
  op: Op,
): Effect.Effect<void, GitHubError | StoreError, GitHub | QueueStore | RepoStore> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    switch (op.op) {
      case "comment": {
        const q = yield* QueueStore;
        const known = yield* q.stickyComment(op.pr);
        const id = yield* gh.stickyComment(repo, op.pr, op.body, known);
        if (!Option.contains(known, id)) yield* q.setStickyComment(op.pr, id);
        return;
      }
      case "carryClosing": {
        const body = yield* gh.prBody(repo, op.pr);
        const next = Closing.bodyClosingCommitIssues(body, [op.closes], repo.toString());
        if (Option.isSome(next)) yield* gh.setBody(repo, op.pr, next.value);
        return;
      }
      case "addLabel":
        return yield* gh.addLabel(repo, op.pr, op.label);
      case "removeLabel":
        return yield* gh.removeLabel(repo, op.pr, op.label);
    }
  });

/** What an alarm may still make: one budget, shared by every delivery of the alarm. */
export interface Budget {
  left: number;
}

/**
 * Makes the writes that can be made, one at a time, within `budget`. `Some(until)` when GitHub's
 * rate limit stopped it: recorded, and nothing more goes before.
 */
export const deliver = (
  repo: RepoName,
  budget: Budget,
): Effect.Effect<Option.Option<number>, StoreError, GitHub | QueueStore | RepoStore> =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    const store = yield* RepoStore;
    const now = yield* Clock.currentTimeMillis;
    const until = yield* metaNumber(META.rateLimitUntil);
    if (now < until) return Option.some(until);
    while (budget.left > 0) {
      const [entry] = yield* q.due(now, 1);
      if (entry === undefined) break;
      budget.left -= 1;
      const op = entry.op as Op;
      const failed = yield* make(repo, op).pipe(
        Effect.as(Option.none<GitHubError>()),
        Effect.catchTag(["GitHubFailed", "GitHubNotFound", "GitHubRateLimited"], (e) =>
          Effect.succeed(Option.some<GitHubError>(e)),
        ),
      );
      if (Option.isNone(failed)) {
        yield* store.transaction(
          Effect.gen(function* () {
            yield* q.done(entry.seq);
            // A write of the label went through: a removal given up before no longer holds.
            if (op.op === "addLabel" || op.op === "removeLabel") {
              yield* q.clearLabelHead(op.pr, `${STUCK}${op.label}`);
            }
          }),
        );
        continue;
      }
      const e = failed.value;
      if (e._tag === "GitHubRateLimited") {
        const at = DateTime.toEpochMillis(e.until);
        yield* limitUntil(at);
        return Option.some(at);
      }
      const critical = entry.critical;
      const attempts = entry.attempts + 1;
      const permanent = e._tag === "GitHubNotFound";
      if (!permanent && attempts < (critical ? CRITICAL_ATTEMPTS : BEST_EFFORT_ATTEMPTS)) {
        yield* q.retry(entry.seq, now + backoff(attempts));
        continue;
      }
      yield* store.transaction(
        Effect.gen(function* () {
          yield* q.done(entry.seq);
          const abandoned = critical ? yield* q.abandon(entry.group, entry.seq) : 0;
          const rest = abandoned === 0 ? "" : `, and the ${abandoned} writes after it with it`;
          const why = `${op.op} gave up after ${attempts} attempts: ${describe(e)}${rest}`;
          yield* store.record(entry.pr, critical ? "write-failed" : "write-dropped", why, now);
          if (op.op === "removeLabel" && op.head !== undefined) {
            yield* store.setLabelHead(op.pr, `${STUCK}${op.label}`, op.head);
          }
        }),
      );
    }
    return Option.none();
  });
