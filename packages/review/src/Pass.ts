// The Rust's `pass_review` (`crates/mergepatrol/src/queue.rs`), where the review ran and let a
// unit's PRs go on: GitHub shows it. MergeLoop dismisses the changes its review asked for, and
// approves each layer at the head it reviewed, unless its approval still stands. Where the review
// did not run, the gate writes nothing on GitHub: the Rust dismissed there too.
import type { PrNumber, RepoName } from "@mergeloop/core";
import { GitHub, type GitHubError, type GitHubRateLimited, PullRequest } from "@mergeloop/github";
import * as Effect from "effect/Effect";

/** End the body of each of MergeLoop's reviews: its request for changes is dismissed by them. */
export const REVIEW_MARKS = ["<!-- mergeloop-review -->", "<!-- mergepatrol-review -->"] as const;

/**
 * Passes `layers` at `heads`, as (PR, head, unresolved threads). Never a PR the App opened, which
 * GitHub won't let it approve. One GitHub refuses stays: GitHub turns the merge down, and says why.
 */
export const passReview = (
  repo: RepoName,
  layers: ReadonlyArray<PullRequest.PullRequest>,
  heads: ReadonlyArray<readonly [PrNumber, string, number]>,
): Effect.Effect<void, GitHubRateLimited, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    for (const pr of layers.filter(PullRequest.changesRequestedByViewer)) {
      yield* gh
        .dismissReviewsMarked(
          repo,
          pr.number,
          REVIEW_MARKS,
          "MergeLoop's review no longer holds this PR.",
        )
        .pipe(warned(pr.number, "could not dismiss the review's request for changes"));
    }
    const unapproved = layers.filter(
      (pr) => !pr.viewerDidAuthor && !PullRequest.approvedByViewer(pr),
    );
    for (const pr of unapproved) {
      const head = heads.find(([n]) => n === pr.number)?.[1];
      if (head === undefined) continue;
      const body = `MergeLoop's review approves \`${head.slice(0, 7)}\`: nothing it found holds this PR.`;
      yield* gh
        .approve(repo, pr.number, head, body)
        .pipe(warned(pr.number, "could not approve the PR"));
    }
  });

/** A refusal of GitHub's stays, and is logged; its rate limit is the loop's. */
const warned =
  (pr: PrNumber, what: string) =>
  <A, R>(effect: Effect.Effect<A, GitHubError, R>): Effect.Effect<void, GitHubRateLimited, R> =>
    effect.pipe(
      Effect.asVoid,
      Effect.catch((e) =>
        e._tag === "GitHubRateLimited"
          ? Effect.fail(e)
          : Effect.logWarning(what).pipe(Effect.annotateLogs({ pr, error: String(e) })),
      ),
    );
