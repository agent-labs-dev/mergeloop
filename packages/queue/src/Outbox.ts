// The GitHub writes no step reads back, made once their step commits: the status comment, the
// queue's label writes, and the billing count of an enqueue. A PR's body is never here: the step
// that decides it writes it before it commits, as the Rust writes it before it saves.
//
// The rules:
// - A flat FIFO per PR. Each PR's writes go out in the order its steps decided them; one waiting
//   for its retry holds back the PR's later ones, and no other PR's. A billing count has an order
//   of its own: one waiting for billing holds back no GitHub write.
// - A comment is best-effort: dropped, with an event, on a permanent failure (not found) or after
//   `ATTEMPTS`, retried meanwhile with a growing backoff. A label write is tried through an outage
//   (`LABEL_ATTEMPTS`), then kept as refused (`Labels.ts`). Nothing waits on the outbox and
//   nothing reads whether it is empty.
// - Due. A write goes once it is due and first of its PR's, chosen in SQL by `next_at`, however
//   many others wait.
// - Limits. Nothing goes during GitHub's rate limit, which a write that hits it records in its own
//   transaction; and one alarm makes at most its write budget.
//
// Delivery is at least once: a write cut short after GitHub took it, before its row went, is made
// again, which is safe on GitHub itself: the status comment is edited by the id kept from its first
// write, and found by its marker when no id is kept yet; a label put on or taken off again is as
// it was. The clock here only spaces retries; no delivery's outcome depends on a time.
import type { PrNumber, RepoName } from "@mergeloop/core";
import {
  GitHub,
  type GitHubError,
  GitHubFailed,
  isBudgetExceeded,
  LABEL_HISTORY_MOST,
} from "@mergeloop/github";
import { type LabelEffect, QueueStore, RepoStore, type StoreError } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { fresh, opposed } from "./Labels.ts";
import { limitUntil, META, metaNumber } from "./Meta.ts";
import { Billing, type QueuedKey } from "./Seams.ts";

export type Op =
  | { readonly op: "comment"; readonly pr: PrNumber; readonly body: string }
  /** A label put on, or taken off: written only if no later change of it on GitHub opposes it. */
  | {
      readonly op: "label";
      readonly pr: PrNumber;
      readonly change: "add" | "remove";
      readonly label: string;
    }
  /** An enqueue told to billing, once its commit made it. */
  | {
      readonly op: "billing";
      readonly pr: PrNumber;
      readonly isPrivate: boolean;
      readonly authors: ReadonlyArray<string>;
      readonly key: QueuedKey;
    };

export const ATTEMPTS = 5;

/** A label write's tries: about two and a half hours of backoff, through an outage of GitHub's. */
export const LABEL_ATTEMPTS = 20;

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

/** What a delivery did: the comment's id, when it is a new one; or a label write retired. */
type Made =
  | { readonly kind: "comment"; readonly id: Option.Option<number> }
  | { readonly kind: "label"; readonly retired: boolean }
  | { readonly kind: "billing" };

/**
 * Whether label write `self` is opposed, and whether its PR is open, from reads of its PR each
 * `fresh` against everything the queue saw of it before: its baseline, the count the queue stored,
 * and each count read before in this delivery. A read that cannot say fails the try, which is
 * made again later: one behind any of those, or not adding up; or a history whose window starts
 * past the baseline, read again as far back as the baseline, up to `LABEL_HISTORY_MOST` events,
 * that still cannot.
 */
type Verdict = { readonly against: boolean; readonly open: boolean };

/** A read that cannot decide the write: the try fails, and is made again later. */
const cannot = (why: string) => new GitHubFailed({ reason: why });

const decide = (
  repo: RepoName,
  self: LabelEffect,
): Effect.Effect<Verdict, GitHubError | StoreError, GitHub | QueueStore> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const q = yield* QueueStore;
    const pr = yield* gh.pullRequest(repo, self.pr as PrNumber);
    let floor = Math.max(self.after, (yield* q.labelReads([self.pr])).get(self.pr) ?? 0);
    const first = fresh(pr, floor);
    if (first === undefined) return yield* cannot("its read is behind one the queue made");
    let against = opposed(self, first);
    if (against === undefined) {
      floor = Math.max(floor, first.count);
      const back = Math.min(first.count - self.after, LABEL_HISTORY_MOST);
      const history = yield* gh.labelHistory(repo, self.pr as PrNumber, back);
      const longer = fresh(history, floor, back);
      if (longer === undefined) {
        return yield* cannot("its longer read is behind one the queue made");
      }
      against = opposed(self, longer);
    }
    if (against === undefined) {
      return yield* cannot("its label history does not reach back to where it was decided");
    }
    return { against, open: pr.state === "OPEN" };
  });

/**
 * Makes `op`, of PR `op.pr`: a failure of it names the PR. A label write is made only if the PR's
 * history shows no change of its label by another actor, later than the write's baseline, that
 * opposes it (`Labels.opposed`): whoever put the trigger back after the queue decided to take it
 * off decided later, and that stands (`retired`). Nor is a label put on a PR closed or merged
 * since. A read that cannot decide it fails the try (`decide`).
 */
const make = (
  repo: RepoName,
  seq: number,
  op: Op,
): Effect.Effect<Made, GitHubError | StoreError, GitHub | QueueStore | Billing> => {
  const made: Effect.Effect<Made, GitHubError | StoreError, GitHub | QueueStore | Billing> =
    Effect.gen(function* () {
      const gh = yield* GitHub;
      switch (op.op) {
        case "comment": {
          const known = yield* (yield* QueueStore).stickyComment(op.pr);
          const id = yield* gh.stickyComment(repo, op.pr, op.body, known);
          return {
            kind: "comment",
            id: Option.contains(known, id) ? Option.none() : Option.some(id),
          };
        }
        case "label": {
          const q = yield* QueueStore;
          const found = yield* q.labelEffect(seq);
          if (Option.isNone(found)) return { kind: "label", retired: true };
          const self = found.value;
          // A read that failed, or could not decide it, fails this try: requests were made for
          // it. What says to stop (GitHub's limit, a spent budget) stops the delivery with no try
          // counted, and GitHub's answer that the PR is not there settles its writes (`deliver`).
          const read = yield* decide(repo, self);
          // A merged PR carries none of the queue's labels, as the Rust's: nothing is put on one, nor
          // on one closed, which no step queues.
          if (read.against || (op.change === "add" && !read.open)) {
            return { kind: "label", retired: true };
          }
          yield* op.change === "add"
            ? gh.addLabel(repo, op.pr, op.label)
            : gh.removeLabel(repo, op.pr, op.label);
          return { kind: "label", retired: false };
        }
        case "billing":
          // The plan's store down is a try that failed: made again later, as any.
          yield* (yield* Billing)
            .queued(op.isPrivate, op.authors, op.key)
            .pipe(Effect.mapError((e) => new GitHubFailed({ reason: e.message })));
          return { kind: "billing" };
      }
    });
  return made.pipe(
    Effect.mapError((e) =>
      e._tag === "GitHubFailed" && e.of === undefined && !isBudgetExceeded(e)
        ? new GitHubFailed({ reason: e.reason, of: op.pr })
        : e,
    ),
  );
};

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
): Effect.Effect<void, StoreError, GitHub | QueueStore | RepoStore | Billing> =>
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
      const made = yield* Effect.result(make(repo, entry.seq, op));
      if (made._tag === "Success") {
        const done = made.success;
        yield* store.transaction(
          Effect.gen(function* () {
            // A label write made stays until a read shows it (`Labels.ts`); one retired goes.
            if (done.kind === "label" && !done.retired) yield* q.delivered(entry.seq, now);
            else yield* q.done(entry.seq);
            if (done.kind === "comment" && Option.isSome(done.id)) {
              yield* q.setStickyComment(op.pr, done.id.value);
            }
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
      // A label write is the queue's decision, tried through an outage of GitHub's
      // (`LABEL_ATTEMPTS`); refused for good, it stays as decided for every read, until a person's
      // change of its label settles it (`Labels.ts`).
      const bound = op.op === "label" ? LABEL_ATTEMPTS : ATTEMPTS;
      // A PR GitHub no longer has (deleted, or moved to another repo) has no label to write: its
      // label writes still to settle are settled, and go in time. Only GitHub's answer that the
      // repo has no such PR says so: a repo or an installation not found waits, as any failure.
      const prGone = e._tag === "GitHubNotFound" && e.pr === entry.pr;
      if (op.op === "label" && prGone) {
        yield* store.transaction(
          Effect.gen(function* () {
            const pending = (yield* q.labelEffects)
              .filter((l) => l.pr === entry.pr && Option.isNone(l.settled))
              .map((l) => l.seq);
            yield* q.settle(pending, now);
            yield* store.record(entry.pr, "write-dropped", `label writes: ${describe(e)}`, now);
          }),
        );
        continue;
      }
      const permanent = e._tag === "GitHubNotFound" && op.op !== "label";
      if (!permanent && attempts < bound) {
        yield* store.transaction(q.retry(entry.seq, now + backoff(attempts)));
        continue;
      }
      yield* store.transaction(
        Effect.gen(function* () {
          if (op.op === "label") yield* q.refused(entry.seq);
          else yield* q.done(entry.seq);
          const why = `${op.op} dropped after ${attempts} attempts: ${describe(e)}`;
          yield* store.record(entry.pr, "write-dropped", why, now);
        }),
      );
    }
  });
