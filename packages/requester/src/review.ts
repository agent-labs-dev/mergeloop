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
// Of earlier heads, the request carries what the job program reads of each finding, and nothing
// else: its title and places, and for one sent back the change it asked for, the command seen to
// fail on it and the author's reply; for a question, what the finding found, and the change it
// asked for when it was sent back or what the agent could not tell when it was not. Unlike the Rust, on purpose: the Rust's spec carried every finding whole. Each
// text is held once to the runner's bound for a text, a cut one ending in `CUT`; a title, a path
// and a human's answer are never cut. The replies in sent-back threads, free text from people,
// share what room the request leaves (`reviewRequest`). A request the runner would not take is
// not made: the review or the answer fails, saying why (`Built`); that is so on every try alike,
// so the worker takes it as a refusal and never tries again.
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
  /**
   * The workspace's credential for the review's provider is a ChatGPT login: as the queue's
   * adapter asks it (`Deps.onPlan`), of the review's own provider, as the review starts.
   */
  readonly onPlan: boolean;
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

/** What a text cut to its bound ends in, so the agent reads it as cut. */
export const CUT = "\n\n(Cut here: it was longer than the job is told.)";

/** `text` within the runner's bound for a text, cut once, and ending in `CUT` if it was. */
export const held = (text: string): string => heldIn(text, Job.TEXT_MAX, Number.POSITIVE_INFINITY);

/**
 * Of an earlier finding, what the job reads of every one: its title and its places, by which it
 * names the finding and says where it is, and its kind, confidence and lean, which a finding must
 * have. Nothing else is copied: its code, related code, checks, panel, evidence and texts stay
 * home. A title and a path are never cut.
 */
const named = (f: Review.Finding): Review.Finding => ({
  id: f.id,
  kind: f.kind,
  title: f.title,
  file: f.file,
  line: f.line,
  confidence: f.confidence,
  lean: f.lean,
  finding: "",
  unsure: "",
  checked: [],
  would_clear: "",
  suggestion: "",
  evidence: Option.none(),
  needs_human: false,
  verified: Option.none(),
  settled: Option.none(),
  code: [],
  related: [],
  also_at: f.also_at.map((p) => ({ file: p.file, line: p.line, code: [] })),
});

/**
 * A finding sent back, as the review's prompt reads it: its title and places, the change it
 * asked for, the command MergeLoop saw fail on it, and the author's reply and whether they
 * resolved its thread.
 */
const sentBackOf = (s: Review.SentBack, reply: string): Review.SentBack => ({
  finding: {
    ...named(s.finding),
    suggestion: held(s.finding.suggestion),
    // The prompt names the command only when it failed: a passing one is not carried.
    evidence: Option.flatMap(s.finding.evidence, (e) =>
      e.failed
        ? Option.some({
            command: held(e.command),
            files: [],
            patch: "",
            output: "",
            failed: true,
            truncated: Option.none(),
          })
        : Option.none(),
    ),
  },
  reply,
  resolved: s.resolved,
});

/** The bytes `text` takes in a request's JSON: escapes count. */
const encodedBytes = (text: string): number => Job.bytesOf(JSON.stringify(text)) - 2;

/**
 * `text` held to `raw` bytes, and to `encoded` bytes as the request's JSON writes it, cut once
 * where either is reached and ending in `CUT`; none at all when not even `CUT` fits.
 */
export const heldIn = (text: string, raw: number, encoded: number): string => {
  const whole = text.toWellFormed().replaceAll("\0", "\uFFFD");
  if (Job.bytesOf(whole) <= raw && encodedBytes(whole) <= encoded) return whole;
  const rawRoom = raw - Job.bytesOf(CUT);
  const encodedRoom = encoded - encodedBytes(CUT);
  if (rawRoom < 0 || encodedRoom < 0) return "";
  let rawUsed = 0;
  let encodedUsed = 0;
  let end = 0;
  for (const ch of whole) {
    const r = Job.bytesOf(ch);
    const e = encodedBytes(ch);
    if (rawUsed + r > rawRoom || encodedUsed + e > encodedRoom) break;
    rawUsed += r;
    encodedUsed += e;
    end += ch.length;
  }
  return whole.slice(0, end) + CUT;
};

/** A human's answer, as the review's prompt reads it: whole, and its finding's title and places. */
const answeredOf = (a: Review.Answered): Review.Answered => ({
  finding: named(a.finding),
  answer: a.answer,
  by: a.by,
});

/** A request, or why none the runner takes can be made: then the review fails, saying so. */
export type Built =
  | { readonly _tag: "Request"; readonly request: Job.Request }
  | { readonly _tag: "Unbuildable"; readonly why: string };

const built = (request: Job.Request, what: string): Built => {
  const taken = Job.decodeRequest(JSON.parse(JSON.stringify(request)));
  if (taken._tag === "Request") return { _tag: "Request", request };
  return {
    _tag: "Unbuildable",
    why: SIZE.has(taken.reason)
      ? `${what} is more than the job runner takes (${taken.reason})`
      : `${what} is not what the job runner takes (${taken.reason})`,
  };
};

/** The runner's refusals that are about size alone: of the request, and of its parameters. */
const SIZE: ReadonlySet<string> = new Set(["too large", "params.size"]);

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
      onPlan: a.onPlan,
    },
  };
};

/**
 * The review of `a.head`, with what the job reads of earlier heads' findings and answers. The
 * replies in the threads of findings sent back are free text from people, so they take what room
 * is left: the request is measured with every reply empty, and each reply is then held to the
 * smaller of a text's bound and an equal share of the room left, as the request's JSON writes it.
 * Then the request fits whatever the replies are; without them, if it does not, none is made.
 */
export const reviewRequest = (a: ReviewAsk): Built => {
  const build = (replies: ReadonlyArray<string>) =>
    ({
      ...asked(a, reviewIdOf({ kind: "review", pr: a.pr, review: a.review, attempt: a.attempt })),
      task: "review",
      params: {
        answered: a.answered.map((x) => encodeAnswered(answeredOf(x))),
        sent_back: a.sentBack.map((x, i) => encodeSentBack(sentBackOf(x, replies[i] ?? ""))),
        since: a.since,
        reviewed: a.reviewed,
        depth: a.depth,
        max_turns: REVIEW_BASE_TURNS + a.files,
      },
    }) as Job.Request;
  const what = "what the review is told of earlier heads";
  const bare = built(build([]), what);
  const replying = a.sentBack.filter((x) => x.reply !== "").length;
  if (bare._tag === "Unbuildable" || replying === 0) return bare;
  const room = Job.REQUEST_MAX_BYTES - Job.bytesOf(JSON.stringify(bare.request));
  const share = Math.floor(room / replying);
  return built(
    build(a.sentBack.map((x) => (x.reply === "" ? "" : heldIn(x.reply, Job.TEXT_MAX, share)))),
    what,
  );
};

/**
 * The agent's answer to question `a.question` about `a.finding`: of the finding, what the
 * answer's prompt reads (its title and places, what it found, the change it asks for, what the
 * agent could not tell), and the question, held to its bound.
 */
export const answerRequest = (a: AnswerAsk): Built =>
  built(
    {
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
        finding: encodeFinding({
          ...named(a.finding),
          finding: held(a.finding.finding),
          // The prompt reads the change asked for of a finding sent back, else what was unsure.
          suggestion: a.sentBack ? held(a.finding.suggestion) : "",
          unsure: a.sentBack ? "" : held(a.finding.unsure),
        }),
        question: held(a.text),
        sent_back: a.sentBack,
      },
    } as Job.Request,
    "the question and its finding",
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
  /** The model's provider would not run the agent: its spend is taken back. */
  | { readonly kind: "unavailable"; readonly why: string }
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
  // The runner's own ceiling, not the agent's time: tried again, as the Rust's executor's time-out.
  if (e.failure === "DeadlineExceeded")
    return { kind: "failed", why: `the job did not finish in the job runner's time: ${e.reason}` };
  if (PLATFORM.has(e.failure)) return { kind: "failed", why: `the job did not run: ${e.reason}` };
  return { kind: "failed", why: e.reason };
};

/** What a delivered answer attempt comes to: the agent's answer, or why it gave none. */
export const answerEnded = (d: Delivered): AnswerEnded => {
  const answer = d.answer ?? null;
  const outcome = d.ran?.outcome;
  if (outcome !== undefined && outcome.type !== "done")
    return outcome.type === "unavailable"
      ? { kind: "unavailable", why: outcome.reason }
      : { kind: "failed", why: outcome.reason };
  const e = d.ending;
  if (e._tag === "Failure" && e.agentUnavailable !== undefined)
    return { kind: "unavailable", why: e.reason };
  if (e._tag === "Output")
    return answer === null
      ? { kind: "failed", why: "the job wrote no answer" }
      : { kind: "answered", text: answer };
  if (e.failure === "HeadMoved")
    return {
      kind: "failed",
      why: "The PR moved on since the review: its new head gets a review of its own.",
    };
  if (e.failure === "DeadlineExceeded")
    return { kind: "failed", why: `the job did not finish in the job runner's time: ${e.reason}` };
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
