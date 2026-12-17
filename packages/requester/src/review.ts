// What the job runner is asked for the agent's review of a PR, and for its answer to a question
// in a finding's thread, and what a delivered attempt of either comes to: the Rust's `job_spec`
// as `Reviewing::run` and `question` fill it (`crates/mergepatrol/src/review.rs`), as a runner's
// request. The requester is the review's own (`REVIEW_TAG`), never the queue's: each refuses the
// other's deliveries as not its own.
//
// Its ids name the review row and the attempt the worker is on: `r/<pr>/<review>/<attempt>` and
// `a/<pr>/<review>/<question>/<attempt>`, at most 66 bytes, so a replayed start asks for the same
// job and a new attempt for a new one.
//
// Unlike the Rust, on purpose: what the review is told of earlier heads (the findings humans
// answered and that went back, the author's replies, the question) is held to the runner's bounds
// on a request, each text cut to one length, halved until the request fits. The Rust's spec
// carried them whole.
import { RepoConfig, Review, type ReviewSettings } from "@mergeloop/core";
import type { ReviewOutput } from "@mergeloop/protocol";
import { Job, Spec } from "@mergeloop/sandbox";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Delivered } from "./contract.ts";
import type { Place } from "./request.ts";

/** Who asks: the agent's review. */
export const REVIEW_TAG = "review";

/**
 * How long a review's run may take, in seconds: the Rust's `RESOLVER_TIMEOUT`, as the runner gives
 * the job (`Spec.RESOLVER_TIMEOUT_SECS`). The owner's to set; the worker joins it with the review's
 * own `REVIEW_TIME_SECS` when both are on `main`.
 */
export const REVIEW_TIME_SECS = Spec.RESOLVER_TIMEOUT_SECS;

/** The turns a review gets besides one per file it reads: the Rust's `RESOLVER_MAX_TURNS`. */
export const REVIEW_BASE_TURNS = Spec.RESOLVER_MAX_TURNS;

/** What a request names: a review's attempt, or an answer's to one of its questions. */
export type Named =
  | {
      readonly kind: "review";
      readonly pr: number;
      readonly review: number;
      readonly attempt: number;
    }
  | {
      readonly kind: "answer";
      readonly pr: number;
      readonly review: number;
      readonly question: string;
      readonly attempt: number;
    };

const N = "(0|[1-9]\\d{0,14})";
const REVIEW_ID = new RegExp(`^r/${N}/${N}/${N}$`);
const ANSWER_ID = new RegExp(`^a/${N}/${N}/(q${N})/${N}$`);

/** The requester id of `named`. A question's id is the store's: `q` and its number. */
export const reviewIdOf = (named: Named): string => {
  const id =
    named.kind === "review"
      ? `r/${named.pr}/${named.review}/${named.attempt}`
      : `a/${named.pr}/${named.review}/${named.question}/${named.attempt}`;
  if (fromReviewId(id) === undefined) throw new Error(`a review's id of another shape: ${id}`);
  return id;
};

/** What a requester id names, or none for one this requester never made. */
export const fromReviewId = (id: string): Named | undefined => {
  const r = REVIEW_ID.exec(id);
  if (r !== null)
    return { kind: "review", pr: Number(r[1]), review: Number(r[2]), attempt: Number(r[3]) };
  const a = ANSWER_ID.exec(id);
  if (a === null) return undefined;
  return {
    kind: "answer",
    pr: Number(a[1]),
    review: Number(a[2]),
    question: a[3] as string,
    attempt: Number(a[5]),
  };
};

/** The facts of a claimed review the runner is asked from. */
export interface Asked {
  readonly place: Place;
  /** The repo, `owner/name`. */
  readonly repo: string;
  readonly pr: number;
  readonly review: number;
  /** The worker's attempt at it, from 1. */
  readonly attempt: number;
  /** The head under review. */
  readonly head: string;
  /** The branch the PR merges into, as its lane is named. */
  readonly trunk: string;
  /** The head of the PR's base branch now: the trunk, or the stack layer below. */
  readonly onto: string;
  /** The stack layer below's branch, whose changes are reviewed on their own; none for a PR. */
  readonly below: string | null;
  readonly fork: boolean;
  /** `RepoSettings`, encoded, as the queue's job carries them. */
  readonly settings: unknown;
}

/** A review's own: what it goes on from. */
export interface ReviewAsk extends Asked {
  readonly depth: ReviewSettings.Depth;
  /** The approved head, when only the commits after it need reading. */
  readonly since: string | null;
  /** The head the last review's findings went back on. */
  readonly reviewed: string | null;
  readonly answered: ReadonlyArray<Review.Answered>;
  readonly sentBack: ReadonlyArray<Review.SentBack>;
  /** The files it reads: one turn each. */
  readonly files: number;
}

/** A question's own. */
export interface AnswerAsk extends Asked {
  readonly question: string;
  readonly finding: Review.Finding;
  readonly text: string;
  /** The finding went back to the author, and this is their reply. */
  readonly sentBack: boolean;
}

const decodeSettings = Schema.decodeUnknownSync(RepoConfig.RepoSettings);
const encodeAnswered = Schema.encodeSync(Review.Answered);
const encodeSentBack = Schema.encodeSync(Review.SentBack);
const encodeFinding = Schema.encodeSync(Review.Finding);

/** Each list's bound in a request, by its key, as the runner holds them. */
const LISTS: Readonly<Record<string, number>> = {
  answered: Job.EARLIER_MAX,
  sent_back: Job.EARLIER_MAX,
  also_at: Job.PLACES_MAX,
  related: Job.PLACES_MAX,
  checked: Job.PLACES_MAX,
  files: Job.PLACES_MAX,
  votes: Job.VOTES_MAX,
};

/** `u` within the runner's bounds: each list cut to its own, each text to `text` bytes at most. */
const bounded = (u: unknown, key: string, text: number): unknown => {
  if (typeof u === "string") return Job.cut(u, key === "by" ? Math.min(text, Job.BY_MAX) : text);
  if (Array.isArray(u))
    return u.slice(0, LISTS[key] ?? Job.LIST_MAX).map((x) => bounded(x, key, text));
  if (u !== null && typeof u === "object")
    return Object.fromEntries(Object.entries(u).map(([k, v]) => [k, bounded(v, k, text)]));
  return u;
};

/** The request, its texts halved from the runner's bound until it is one the runner takes. */
const fitted = (build: (text: number) => Job.Request): Job.Request => {
  for (let text = Job.TEXT_MAX; ; text = Math.floor(text / 2)) {
    const request = build(text);
    if (Job.decodeRequest(JSON.parse(JSON.stringify(request)))._tag === "Request" || text === 0)
      return request;
  }
};

const asked = (a: Asked, requesterId: string) => {
  const settings = decodeSettings(a.settings);
  const [provider, model] = RepoConfig.agentModel(settings.agent, "review");
  const owner = a.repo.split("/")[0] ?? "";
  return {
    requesterTag: REVIEW_TAG,
    installationId: a.place.installationId,
    repoId: a.place.repoId,
    requesterId,
    prNumber: a.pr,
    expectedHead: a.head,
    agent: true,
    publishMode: "move" as const,
    trunk: a.trunk,
    trunkSha: a.onto,
    base: a.below,
    upstream: null,
    update: "rebase" as const,
    settings: {
      provider,
      model,
      effort: settings.agent.effort,
      verify: settings.verify,
      settingsUrl: a.fork ? null : `${a.place.publicUrl.replace(/\/+$/, "")}/${owner}/settings`,
    },
  };
};

/** The review of `a.head`, its earlier heads' findings and replies as the runner takes them. */
export const reviewRequest = (a: ReviewAsk): Job.Request =>
  fitted(
    (text) =>
      ({
        ...asked(a, reviewIdOf({ kind: "review", pr: a.pr, review: a.review, attempt: a.attempt })),
        task: "review",
        params: {
          answered: bounded(
            a.answered.map((x) => encodeAnswered(x)),
            "answered",
            text,
          ),
          sent_back: bounded(
            a.sentBack.map((x) => encodeSentBack(x)),
            "sent_back",
            text,
          ),
          since: a.since,
          reviewed: a.reviewed,
          depth: a.depth,
          max_turns: REVIEW_BASE_TURNS + a.files,
        },
      }) as Job.Request,
  );

/** The agent's answer to question `a.question` about `a.finding`. */
export const answerRequest = (a: AnswerAsk): Job.Request =>
  fitted(
    (text) =>
      ({
        ...asked(
          a,
          reviewIdOf({
            kind: "answer",
            pr: a.pr,
            review: a.review,
            question: a.question,
            attempt: a.attempt,
          }),
        ),
        task: "answer",
        params: {
          finding: bounded(encodeFinding(a.finding), "finding", text),
          question: Job.cut(a.text, text),
          sent_back: a.sentBack,
        },
      }) as Job.Request,
  );

/** What a delivered review attempt comes to, as the review's conclusion takes it. */
export type ReviewEnded =
  | { readonly kind: "reviewed"; readonly output: ReviewOutput }
  /** It reached its time or turns: a run on the same budget reaches them again. */
  | { readonly kind: "ranOut"; readonly ranOut: Review.RanOut; readonly why: string }
  /** The PR's head moved before the runner read it: the review is out of date. */
  | { readonly kind: "outdated" }
  /** The model's provider would not run the agent. */
  | { readonly kind: "unavailable"; readonly why: string }
  /** Anything else: why, as the worker tells it, and tries again. */
  | { readonly kind: "failed"; readonly why: string };

/** What a delivered answer attempt comes to. */
export type AnswerEnded =
  | { readonly kind: "answered"; readonly text: string }
  | { readonly kind: "failed"; readonly why: string };

/** The runner ended it before or around its program: it never ran as asked. */
const PLATFORM: ReadonlySet<string> = new Set([
  "NotStarted",
  "BootFailed",
  "Lost",
  "Cancelled",
  "MoveFailed",
  "MoveUnknown",
  "Refused",
]);

/** The budget a review's request ran on, as `RanOut` keeps it. */
const budgetOf = (request: Job.Request): Review.Budget => ({
  provider: request.settings.provider,
  model: request.settings.model,
  effort: request.settings.effort,
  depth: request.task === "review" ? request.params.depth : "standard",
  timeout_secs: REVIEW_TIME_SECS,
  max_turns: request.task === "review" ? request.params.max_turns : REVIEW_BASE_TURNS,
});

const ranOut = (d: Delivered, limit: Review.Limit, reason: string): ReviewEnded => {
  const r: Review.RanOut = { limit, budget: budgetOf(d.request) };
  return { kind: "ranOut", ranOut: r, why: `${Review.displayRanOut(r)}: ${reason}` };
};

/**
 * What a delivered review attempt comes to, as the Rust's `run_job` read the job's end: done with
 * its findings; out of its time or turns; the PR moved on; the provider would not run the agent;
 * or failed, saying why.
 */
export const reviewEnded = (d: Delivered): ReviewEnded => {
  const review = d.review ?? null;
  const outcome = d.ran?.outcome;
  if (outcome !== undefined && outcome.type !== "done")
    switch (outcome.type) {
      case "timed_out":
        return ranOut(d, "time", outcome.reason);
      case "over_turns":
        return ranOut(d, "turns", outcome.reason);
      case "unavailable":
        return { kind: "unavailable", why: outcome.reason };
      case "failed":
        return { kind: "failed", why: outcome.reason };
    }
  const e = d.ending;
  if (e._tag === "Output")
    return review === null
      ? { kind: "failed", why: "the job wrote no review" }
      : { kind: "reviewed", output: review };
  if (e.agentUnavailable !== undefined) return { kind: "unavailable", why: e.reason };
  if (e.failure === "HeadMoved") return { kind: "outdated" };
  // The runner's own deadline: the review ran out of its time.
  if (e.failure === "DeadlineExceeded") return ranOut(d, "time", e.reason);
  if (PLATFORM.has(e.failure)) return { kind: "failed", why: `the job did not run: ${e.reason}` };
  return { kind: "failed", why: e.reason };
};

/** What a delivered answer attempt comes to: the agent's answer, or why it gave none. */
export const answerEnded = (d: Delivered): AnswerEnded => {
  const answer = d.answer ?? null;
  const outcome = d.ran?.outcome;
  if (outcome !== undefined && outcome.type !== "done")
    return { kind: "failed", why: outcome.reason };
  const e = d.ending;
  if (e._tag === "Output")
    return answer === null
      ? { kind: "failed", why: "the job wrote no answer" }
      : { kind: "answered", text: answer };
  if (e.failure === "HeadMoved")
    return {
      kind: "failed",
      why: "The PR moved on since the review: its new head gets a review of its own.",
    };
  if (PLATFORM.has(e.failure)) return { kind: "failed", why: `the job did not run: ${e.reason}` };
  return { kind: "failed", why: e.reason };
};

/**
 * What a delivery is of this requester's, or none for one not its own (another requester's,
 * another installation's or repository's), which it leaves to its own requester.
 */
export const reviewDeliveryOf = (place: Place, d: Delivered): Option.Option<Named> => {
  const named = fromReviewId(d.who.requesterId);
  return named !== undefined &&
    d.who.requesterTag === REVIEW_TAG &&
    d.who.installationId === place.installationId &&
    d.who.repoId === place.repoId &&
    d.request.task === named.kind
    ? Option.some(named)
    : Option.none();
};
