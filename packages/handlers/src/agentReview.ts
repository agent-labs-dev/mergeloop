// The agent's review of a PR, as the dashboard and MCP read it: `agent_review` and
// `retry_agent_review` of `crates/web/src/review.rs`. A review lives in its repo's object
// (`ReviewStore` of `@mergeloop/store`), which the requester writes; these routes read it there
// (`QueueLanes.review`) and ask it to run a failed one again (`QueueLanes.retryForAuthor`).
//
// Who may read it: one `caller.repo` lets at the repo, as the Rust's: a signed-in user GitHub
// lists the repo to, or a GitHub token that reads it, a fork's PR and a private repo's alike. The
// repo is the one GitHub names to the caller, by its id (`repoIdIn`).
//
// `agent_review`: `caller.repo`; the repo's id; whether its queue runs (no object is asked of a
// repo whose queue does not, and it reads as no review: differs from the Rust on purpose, which
// reads its one store for any repo); the PR's newest review, and none without one, GitHub not
// asked; then the head GitHub serves now (as the App), and the review of that head, so a
// force-push back to an older head shows the review that holds the queue.
//
// `retry_agent_review`, the Rust's order: `caller.repo`; the PR (as the App), its head; the review
// of that exact head, else 400; refused, 400 saying why; ran out of its time or turns, 400; not a
// failed review the agent can run again, 400; the caller's login, which an App's installation
// token has none of, 403; the PR's author only, 403; then at most `AUTHOR_REVIEW_RETRIES` runs,
// 409 past them. It never answers a finding: it only runs the review again.
//
// A review the agent cannot run again (one that sent findings back, asks, approved, or failed
// refused or out of its time or turns), answered by no one, is retried by its post instead:
// owed already, 400; dropped as its PR left the queue, 400; given up, owed again, never run: the
// PR closed, 400; then the author, 403; then, with the update in the queue's object, the PR in no
// lane, 400, no retry spent, and the same `AUTHOR_REVIEW_RETRIES`, 409 past them. What needs only
// the review and the PR comes before the author; whether the PR is in a lane is read with the
// update, after it. Differs from the Rust on purpose, which has no post to owe again.

import { BadRequest, Conflict, Forbidden, NotFound } from "@mergeloop/api/errors";
import { AgentReviewHandlers } from "@mergeloop/api/handlers";
import type { ReviewViews } from "@mergeloop/api/routes";
import { CurrentCaller } from "@mergeloop/auth";
import { type PrNumber, RepoName, Review } from "@mergeloop/core";
import { PullRequest } from "@mergeloop/github";
import { type RepliesPace, type ReviewRecord, repliesDueAt } from "@mergeloop/store";
import { isOn, Workspaces } from "@mergeloop/workspace";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { authError, internal, repo } from "./common.ts";
import { onOneClock } from "./OneClock.ts";
import { QueueLanes } from "./queue.ts";
import { GitHubAccess, type GitHubAccessShape, onGitHub } from "./repoGitHub.ts";
import { prNumberOf } from "./v1Routes.ts";

/** How many times a PR's author may run a failed review of one head again: the Rust's. */
export const AUTHOR_REVIEW_RETRIES = 3;

type View = ReviewViews.AgentReviewView;

const lines = (code: ReadonlyArray<Review.CodeLine>): Array<ReviewViews.CodeLineView> =>
  code.map((l) => ({ number: Option.getOrNull(l.number), kind: l.kind, text: l.text, hot: l.hot }));

/** `FindingView::new`: a finding of the review of `repo`'s PR `number`. */
const findingView = (
  j: Review.Judged,
  repo: RepoName,
  number: PrNumber,
): ReviewViews.FindingView => {
  const f = j.finding;
  return {
    id: f.id,
    kind: f.kind,
    title: f.title,
    file: Option.getOrNull(f.file),
    line: Option.getOrNull(f.line),
    confidence: f.confidence,
    lean: f.lean,
    finding: f.finding,
    unsure: f.unsure,
    checked: f.checked,
    would_clear: f.would_clear,
    suggestion: f.suggestion,
    evidence: Option.match(f.evidence, {
      onNone: () => null,
      onSome: (e) => ({
        command: e.command,
        files: e.files,
        patch: e.patch,
        output: e.output,
        failed: e.failed,
      }),
    }),
    verified: Option.match(f.verified, {
      onNone: () => null,
      onSome: (v) => ({ needed: v.needed, upheld: Review.upheld(v), votes: v.votes }),
    }),
    code: lines(f.code),
    related: f.related.map((r) => ({
      file: r.file,
      line: Option.getOrNull(r.line),
      why: r.why,
      code: lines(r.code),
    })),
    also_at: f.also_at.map((p) => ({
      file: p.file,
      line: Option.getOrNull(p.line),
      code: lines(p.code),
    })),
    asked: j.asked,
    sent_back: j.sent_back,
    withdrawn: j.withdrawn,
    issue: Option.getOrNull(Review.issueUrl(f, repo, number)),
    needs_human: f.needs_human,
    threaded: j.threaded,
    bar: j.bar.kind === "always" ? "always_ask" : j.bar.percent,
    outcome: Option.getOrNull(j.outcome),
  };
};

/**
 * `From<ReviewRecord> for AgentReviewView`, of `repo` as the caller named it. Its findings in the
 * Rust's order (`sort_by_key(|f| (!f.asked, !f.sent_back))`): asked and sent back, then asked only,
 * then sent back only, then the rest, each group as reported.
 */
export const reviewView = (r: ReviewRecord, repo: RepoName): View => {
  const rank = (j: Review.Judged) => (j.asked ? 0 : 2) + (j.sent_back ? 0 : 1);
  const findings = [...r.findings].sort((a, b) => rank(a) - rank(b));
  return {
    status: r.status,
    head_sha: r.headSha,
    error: Option.getOrNull(r.error),
    refused: r.refused,
    ran_out: Option.getOrNull(Option.map(r.ranOut, (o) => o.limit)),
    summary: r.summary,
    findings: findings.map((j) => findingView(j, repo, r.number)),
    asked: r.asked,
    answers: [...r.answers].map(([finding, a]) => ({
      finding,
      call: a.call,
      note: a.call === "change" ? a.note : "",
    })),
    answered_by: Option.getOrNull(r.answeredBy),
    note: r.note,
    questions: r.questions.map((q) => ({
      id: q.id,
      finding: q.finding,
      question: q.question,
      by: q.by,
      answer: Option.getOrNull(q.answer),
      error: Option.getOrNull(q.error),
    })),
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
};

/** A review as its object answers it: its view, and the run's limit said as the Rust says it. */
export interface ReviewRead {
  readonly view: View;
  readonly ranOut: string | null;
  /** Its post: owed, dropped as its PR left the queue, given up, or none of these. */
  readonly postState: "owed" | "dropped" | "given_up" | null;
  /** The branch it was made for: null for one made before it was kept, which is for any. */
  readonly trunk: string | null;
}

/**
 * People's replies to PR `pr`'s review, kept and not read until a time past `now`, by the pace
 * kept (`repliesDueAt`; none, where none is kept or it does not read as one): `backed_off` where
 * the PR's own back-off is what holds them, else `held`. None where they are read at the next wake.
 */
export const repliesHeld = (
  pace: RepliesPace | undefined,
  pr: PrNumber,
  now: number,
): ReviewViews.RepliesHeldView | undefined => {
  const due = repliesDueAt(pace, [pr], now) ?? 0;
  if (due <= now) return undefined;
  const own = pace?.backoff.find((b) => b.pr === pr)?.until ?? 0;
  return { until: new Date(due).toISOString(), reason: own >= due ? "backed_off" : "held" };
};

export const reviewRead = (r: ReviewRecord, repo: RepoName): ReviewRead => ({
  view: reviewView(r, repo),
  ranOut: Option.getOrNull(Option.map(r.ranOut, Review.displayRanOut)),
  postState: r.postDue === true ? "owed" : (r.postEnded ?? null),
  trunk: Option.getOrNull(r.trunk),
});

export interface AgentReviewDeps {
  readonly access: GitHubAccessShape;
  readonly workspaces: Context.Service.Shape<typeof Workspaces>;
  readonly queues: Context.Service.Shape<typeof QueueLanes>;
}

/** The path's repo and PR, once `caller.repo` let the caller at it, and its id as GitHub names it. */
const asked = (params: {
  readonly id: Parameters<typeof repo>[0];
  readonly owner: string;
  readonly name: string;
  readonly number: Parameters<typeof prNumberOf>[0];
}) =>
  Effect.gen(function* () {
    const id = yield* repo(params.id, params.owner, params.name);
    const number = (yield* prNumberOf(params.number)) as PrNumber;
    const name = Option.getOrThrow(RepoName.parse(`${params.owner}/${params.name}`));
    const repoId = yield* Effect.flatMap(CurrentCaller, (c) =>
      Effect.catch(c.repoIdIn(id, name), authError),
    );
    return { id, number, name, repoId };
  });

export const make = (d: AgentReviewDeps) => {
  const failed = internal("a PR's review");
  /** The review of `head`, or the newest without one: none for a repo whose queue does not run. */
  const reviewOf = (
    a: {
      readonly id: number;
      readonly repoId: number;
      readonly name: RepoName;
      readonly number: PrNumber;
    },
    head: Option.Option<string>,
  ) =>
    Effect.gen(function* () {
      if (!(yield* runs(a))) return Option.none<ReviewRead>();
      return yield* d.queues.review(a.repoId, a.name, a.number, head).pipe(Effect.mapError(failed));
    });
  /** Whether the repo's queue runs, by our row of the id judged: no object is asked otherwise. */
  const runs = (a: { readonly id: number; readonly repoId: number }) =>
    Effect.map(
      d.workspaces.repoState(a.id, a.repoId).pipe(Effect.mapError(failed)),
      Option.exists(isOn),
    );
  const noFailedReview = new BadRequest({
    message: "There is no failed review for the current head.",
  });

  return onOneClock(
    AgentReviewHandlers.of({
      agentReview: ({ params }) =>
        Effect.gen(function* () {
          const a = yield* asked(params);
          if (Option.isNone(yield* reviewOf(a, Option.none()))) return null;
          // The newest can be of an intervening head: the review of the head GitHub serves now.
          const head = yield* d.access.withInstallation(a.id, (i) =>
            onGitHub(i.github.pullHead(a.name, a.number)),
          );
          return Option.getOrNull(Option.map(yield* reviewOf(a, Option.some(head)), (r) => r.view));
        }),

      retryAgentReview: ({ params }) =>
        Effect.gen(function* () {
          const a = yield* asked(params);
          // Our row first, as the read: GitHub is asked nothing of a repo whose queue does not run.
          if (!(yield* runs(a))) return yield* noFailedReview;
          const pull = yield* d.access.withInstallation(a.id, (i) =>
            onGitHub(
              i.github.pullRequest(a.name, a.number).pipe(
                // A PR GitHub does not know is the caller's mistake: 404, where the Rust's is a 500.
                Effect.mapError((e) =>
                  e._tag === "GitHubNotFound" && e.pr !== undefined
                    ? new NotFound({ message: `No PR #${a.number} in ${a.name.toString()}.` })
                    : e,
                ),
              ),
            ),
          );
          const head = pull.headRefOid;
          const at = yield* reviewOf(a, Option.some(head));
          if (Option.isNone(at)) return yield* noFailedReview;
          const review = at.value.view;
          // A review is of the PR on the branch it merges into: one for another answers nothing.
          const trunk = PullRequest.mergesInto(pull);
          const madeFor = at.value.trunk;
          if (madeFor !== null && madeFor !== trunk)
            return yield* new BadRequest({
              message: `Its review was made for \`${madeFor}\`, not \`${trunk}\`, the branch the PR merges into now: push a new commit to have it reviewed for \`${trunk}\`.`,
            });
          // The author is a person: a bot's PR has no author to retry it, whatever a person's login.
          // The Rust compares the login alone: differs on purpose.
          const byTheAuthor = Effect.gen(function* () {
            const login = yield* Effect.flatMap(CurrentCaller, (c) =>
              Effect.catch(c.login, authError),
            );
            const byUser = Option.exists(pull.details.author, (au) => au.typename === "User");
            if (!byUser || !PullRequest.authoredBy(pull, login)) {
              return yield* new Forbidden({
                message: "Only the pull request author may retry its review.",
              });
            }
          });
          // A failed review the agent can run again is run again, whatever its post, as the Rust's.
          // Any other, answered by no one, is retried by its post: one given up is owed again.
          // Differs from the Rust on purpose, which has no post to owe again.
          const runsAgain =
            review.status === "failed" && !review.refused && at.value.ranOut === null;
          if (!runsAgain && review.answered_by === null) {
            const post = at.value.postState;
            // Whether a retry can help comes first: it is the same answer whoever asks.
            if (post === "owed")
              return yield* new BadRequest({
                message: "Its review's post is owed already: MergeLoop posts it on its own.",
              });
            if (post === "dropped")
              return yield* new BadRequest({
                message: "Its review's post goes out once the PR is queued again.",
              });
            if (post === "given_up") {
              if (!PullRequest.isOpen(pull))
                return yield* new BadRequest({
                  message:
                    "The PR is closed: reopen it and queue it, then retry posting its review.",
                });
              yield* byTheAuthor;
              const retried = yield* d.queues
                .retryPostForAuthor(a.repoId, a.number, head, trunk, AUTHOR_REVIEW_RETRIES)
                .pipe(Effect.mapError(failed));
              if (retried === "not queued")
                return yield* new BadRequest({
                  message:
                    "The PR is not in the queue: queue it again, then retry posting its review.",
                });
              if (retried === "limit")
                return yield* new Conflict({ message: "The review retry limit has been reached." });
              if (retried === "changed")
                return yield* new BadRequest({
                  message:
                    "Its review changed meanwhile: read it with `get_agent_review`, then retry if it still needs one.",
                });
              return Option.getOrNull(
                Option.map(yield* reviewOf(a, Option.some(head)), (r) => r.view),
              );
            }
          }
          // Whether a retry can help comes first: it is the same answer whoever asks.
          if (review.status === "failed" && review.refused) {
            const why = (review.error ?? "").replace(/\.+$/, "");
            return yield* new BadRequest({
              message: `The agent does not review this PR, and a retry gives the same answer: ${why}.`,
            });
          }
          if (review.status === "failed" && at.value.ranOut !== null) {
            return yield* new BadRequest({
              message: `${at.value.ranOut}, and a retry on the same budget fails the same way. A human reviews it on GitHub instead.`,
            });
          }
          if (!(review.head_sha === head && review.status === "failed")) {
            return yield* new BadRequest({
              message:
                "The current review is not a failed review the agent can run again: read why with `get_agent_review`.",
            });
          }
          yield* byTheAuthor;
          const ran = yield* d.queues
            .retryForAuthor(a.repoId, a.number, head, trunk, AUTHOR_REVIEW_RETRIES)
            .pipe(Effect.mapError(failed));
          if (!ran)
            return yield* new Conflict({ message: "The review retry limit has been reached." });
          return Option.getOrNull(Option.map(yield* reviewOf(a, Option.some(head)), (r) => r.view));
        }),
    }),
  );
};

export const AgentReviewLive: Layer.Layer<
  AgentReviewHandlers,
  never,
  GitHubAccess | Workspaces | QueueLanes
> = Layer.effect(
  AgentReviewHandlers,
  Effect.gen(function* () {
    return make({
      access: yield* GitHubAccess,
      workspaces: yield* Workspaces,
      queues: yield* QueueLanes,
    });
  }),
);
