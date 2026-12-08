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
// Writes are classed. Best-effort ones (the comment, the body) never hold anything up: given up,
// with an event, on a permanent failure or after `BEST_EFFORT_ATTEMPTS`. Critical ones (the
// labels that decide whether a PR is queued) are retried with a growing backoff up to
// `CRITICAL_ATTEMPTS`, and then given up, which the scheduler takes for a failure of the PR's job.
// A lane reads nothing while a critical write of its own, or of the repo, is undelivered. A PR's
// writes of one class are made in the order decided: one that waits for its retry holds back the
// PR's later ones of its class, and nothing else. A comment that waits never holds a label back.
import { Closing, type PrNumber, type RepoName } from "@mergeloop/core";
import { GitHub, type GitHubError } from "@mergeloop/github";
import { QueueStore, RepoStore, type StoreError } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export type Op =
  | { readonly op: "comment"; readonly pr: PrNumber; readonly body: string }
  /** `closes`: a `Closes #n` line for each issue the PR's commits close, to add to its body. */
  | { readonly op: "carryClosing"; readonly pr: PrNumber; readonly closes: string }
  | { readonly op: "addLabel"; readonly pr: PrNumber; readonly label: string }
  | { readonly op: "removeLabel"; readonly pr: PrNumber; readonly label: string };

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
/** How many writes one delivery makes at most: a Worker invocation's subrequests are few. */
export const DELIVERY_CAP = 50;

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

/** A critical write given up: the scheduler fails the PR's job for it. */
export interface GivenUp {
  readonly trunk: Option.Option<string>;
  readonly pr: PrNumber;
  readonly reason: string;
}

export interface Delivered {
  /** GitHub's rate limit, used up until then: nothing more is asked of it before. */
  readonly rateLimited: Option.Option<number>;
  readonly givenUp: ReadonlyArray<GivenUp>;
}

/** Makes the writes due, in order, at most `DELIVERY_CAP`. */
export const deliver = (
  repo: RepoName,
): Effect.Effect<Delivered, StoreError, GitHub | QueueStore | RepoStore> =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    const store = yield* RepoStore;
    const now = yield* Clock.currentTimeMillis;
    // Each PR's writes held back, by class: `${critical}:${pr}`.
    const held = new Set<string>();
    const givenUp: Array<GivenUp> = [];
    let made = 0;
    for (const entry of yield* q.outbox(DELIVERY_CAP * 4)) {
      if (made >= DELIVERY_CAP) break;
      const op = entry.op as Op;
      const lane = `${entry.critical}:${entry.pr}`;
      if (held.has(lane) || entry.nextAt > now) {
        held.add(lane);
        continue;
      }
      made += 1;
      const failed = yield* make(repo, op).pipe(
        Effect.as(Option.none<GitHubError>()),
        Effect.catchTag(["GitHubFailed", "GitHubNotFound", "GitHubRateLimited"], (e) =>
          Effect.succeed(Option.some<GitHubError>(e)),
        ),
      );
      if (Option.isNone(failed)) {
        yield* q.done(entry.seq);
        continue;
      }
      const e = failed.value;
      if (e._tag === "GitHubRateLimited") {
        return { rateLimited: Option.some(DateTime.toEpochMillis(e.until)), givenUp };
      }
      const critical = entry.critical;
      const attempts = entry.attempts + 1;
      const permanent = e._tag === "GitHubNotFound";
      if (!permanent && attempts < (critical ? CRITICAL_ATTEMPTS : BEST_EFFORT_ATTEMPTS)) {
        yield* q.retry(entry.seq, now + backoff(attempts));
        held.add(lane);
        continue;
      }
      const why = `${op.op} gave up after ${attempts} attempts: ${describe(e)}`;
      yield* store.transaction(
        Effect.andThen(
          store.record(entry.pr, critical ? "write-failed" : "write-dropped", why, now),
          q.done(entry.seq),
        ),
      );
      if (critical) givenUp.push({ trunk: entry.trunk, pr: entry.pr, reason: why });
    }
    return { rateLimited: Option.none(), givenUp };
  });

/**
 * When the earliest write left can be made, if one is left: the first time of each PR's writes
 * of each class, as the later ones wait for the first.
 */
export const nextWrite = (): Effect.Effect<Option.Option<number>, StoreError, QueueStore> =>
  Effect.gen(function* () {
    const first = new Map<string, number>();
    for (const e of yield* (yield* QueueStore).outbox(DELIVERY_CAP * 4)) {
      const lane = `${e.critical}:${e.pr}`;
      if (!first.has(lane)) first.set(lane, e.nextAt);
    }
    return first.size === 0 ? Option.none() : Option.some(Math.min(...first.values()));
  });
