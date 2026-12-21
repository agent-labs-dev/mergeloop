// The agent's review of `crates/web/src/review.rs`: a PR's review, its retry, and the
// workspace's review settings, in two groups for `ROUTES`' order.
import { CallerMiddleware } from "@mergeloop/auth";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Schema from "effect/Schema";
import { group, tool } from "../Agent.ts";
import { Body } from "../Errors.ts";
import { U32, WorkspaceParams, WorkspacePullParams } from "../Wire.ts";
import { AgentReviewStatusView, Bar, BarView, Depth, KindView, optional } from "./Views.ts";

/** What a repo's config file sets of the review, over the workspace's settings. */
export interface RepoReviewView {
  /** `None` follows the workspace. */
  readonly enabled: boolean | null;
  readonly bars: ReadonlyArray<BarView>;
  /** Left out, not `null`, when unset (`skip_serializing_if`). */
  readonly require_resolved?: boolean;
  readonly depth?: Depth;
}
export const RepoReviewView: Schema.Codec<RepoReviewView> = Schema.Struct({
  enabled: Schema.NullOr(Schema.Boolean),
  bars: Schema.Array(BarView),
  require_resolved: Schema.optionalKey(Schema.Boolean),
  depth: Schema.optionalKey(Depth),
});

/** `RepoReviewView` as a request reads it: serde reads each `Option` from an absent key or `null`. */
export const RepoReviewIn = Schema.Struct({
  enabled: optional(Schema.Boolean),
  bars: Schema.Array(BarView),
  require_resolved: optional(Schema.Boolean),
  depth: optional(Depth),
});

export interface BandView {
  readonly from: number;
  readonly findings: number;
  readonly changes: number;
  readonly answered: number;
  readonly overruled: number;
}
export const BandView: Schema.Codec<BandView> = Schema.Struct({
  from: U32,
  findings: U32,
  changes: U32,
  answered: U32,
  overruled: U32,
});

export interface KindHistoryView {
  readonly kind: KindView;
  readonly bands: ReadonlyArray<BandView>;
}
export const KindHistoryView: Schema.Codec<KindHistoryView> = Schema.Struct({
  kind: KindView,
  bands: Schema.Array(BandView),
});

export interface ReviewSettingsView {
  readonly enabled: boolean;
  readonly bars: ReadonlyArray<BarView>;
  readonly require_resolved: boolean;
  readonly depth: Depth;
  readonly defaults: ReadonlyArray<BarView>;
  readonly history: ReadonlyArray<KindHistoryView>;
  readonly days: number;
}
export const ReviewSettingsView: Schema.Codec<ReviewSettingsView> = Schema.Struct({
  enabled: Schema.Boolean,
  bars: Schema.Array(BarView),
  require_resolved: Schema.Boolean,
  depth: Depth,
  defaults: Schema.Array(BarView),
  history: Schema.Array(KindHistoryView),
  days: U32,
});

/** `SetReviewSettings`: what `set_review_settings` reads. */
export const SetReviewSettings = Schema.Struct({
  enabled: Schema.Boolean,
  bars: Schema.Array(BarView),
  require_resolved: optional(Schema.Boolean),
  depth: optional(Depth),
});

export type LimitView = "time" | "turns";
export const LimitView: Schema.Codec<LimitView> = Schema.Literals(["time", "turns"]);

export type LeanView = "fine" | "change" | "pre_existing";
export const LeanView: Schema.Codec<LeanView> = Schema.Literals(["fine", "change", "pre_existing"]);

export type CallView = "fine" | "change";
export const CallView: Schema.Codec<CallView> = Schema.Literals(["fine", "change"]);

export interface EvidenceView {
  readonly command: string;
  readonly files: ReadonlyArray<string>;
  readonly patch: string;
  readonly output: string;
  readonly failed: boolean;
}
export const EvidenceView: Schema.Codec<EvidenceView> = Schema.Struct({
  command: Schema.String,
  files: Schema.Array(Schema.String),
  patch: Schema.String,
  output: Schema.String,
  failed: Schema.Boolean,
});

export type Verdict = "holds" | "does_not_hold" | "abstained";

export interface VoteView {
  readonly verdict: Verdict;
  readonly why: string;
}
export const VoteView: Schema.Codec<VoteView> = Schema.Struct({
  verdict: Schema.Literals(["holds", "does_not_hold", "abstained"]),
  why: Schema.String,
});

export interface VerificationView {
  readonly needed: number;
  readonly upheld: boolean;
  readonly votes: ReadonlyArray<VoteView>;
}
export const VerificationView: Schema.Codec<VerificationView> = Schema.Struct({
  needed: U32,
  upheld: Schema.Boolean,
  votes: Schema.Array(VoteView),
});

export interface CodeLineView {
  readonly number: number | null;
  readonly kind: string;
  readonly text: string;
  readonly hot: boolean;
}
export const CodeLineView: Schema.Codec<CodeLineView> = Schema.Struct({
  number: Schema.NullOr(U32),
  kind: Schema.String,
  text: Schema.String,
  hot: Schema.Boolean,
});

export interface PlaceView {
  readonly file: string;
  readonly line: number | null;
  readonly code: ReadonlyArray<CodeLineView>;
}
export const PlaceView: Schema.Codec<PlaceView> = Schema.Struct({
  file: Schema.String,
  line: Schema.NullOr(U32),
  code: Schema.Array(CodeLineView),
});

export interface RelatedView {
  readonly file: string;
  readonly line: number | null;
  readonly why: string;
  readonly code: ReadonlyArray<CodeLineView>;
}
export const RelatedView: Schema.Codec<RelatedView> = Schema.Struct({
  file: Schema.String,
  line: Schema.NullOr(U32),
  why: Schema.String,
  code: Schema.Array(CodeLineView),
});

export type FindingOutcome = "fixed" | "wrong" | "intended" | "dismissed";

export interface FindingView {
  readonly id: string;
  readonly kind: KindView;
  readonly title: string;
  readonly file: string | null;
  readonly line: number | null;
  readonly confidence: number;
  readonly lean: LeanView;
  readonly finding: string;
  readonly unsure: string;
  readonly checked: ReadonlyArray<string>;
  readonly would_clear: string;
  readonly suggestion: string;
  readonly evidence: EvidenceView | null;
  readonly verified: VerificationView | null;
  readonly code: ReadonlyArray<CodeLineView>;
  readonly related: ReadonlyArray<RelatedView>;
  readonly also_at: ReadonlyArray<PlaceView>;
  readonly asked: boolean;
  readonly sent_back: boolean;
  readonly withdrawn: boolean;
  readonly issue: string | null;
  readonly needs_human: boolean;
  readonly threaded: boolean;
  readonly bar: number | "always_ask";
  readonly outcome: FindingOutcome | null;
}
export const FindingView: Schema.Codec<FindingView> = Schema.Struct({
  id: Schema.String,
  kind: KindView,
  title: Schema.String,
  file: Schema.NullOr(Schema.String),
  line: Schema.NullOr(U32),
  confidence: U32,
  lean: LeanView,
  finding: Schema.String,
  unsure: Schema.String,
  checked: Schema.Array(Schema.String),
  would_clear: Schema.String,
  suggestion: Schema.String,
  evidence: Schema.NullOr(EvidenceView),
  verified: Schema.NullOr(VerificationView),
  code: Schema.Array(CodeLineView),
  related: Schema.Array(RelatedView),
  also_at: Schema.Array(PlaceView),
  asked: Schema.Boolean,
  sent_back: Schema.Boolean,
  withdrawn: Schema.Boolean,
  issue: Schema.NullOr(Schema.String),
  needs_human: Schema.Boolean,
  threaded: Schema.Boolean,
  bar: Bar,
  outcome: Schema.NullOr(Schema.Literals(["fixed", "wrong", "intended", "dismissed"])),
});

export interface AnswerView {
  readonly finding: string;
  readonly call: CallView;
  readonly note: string;
}
export const AnswerView: Schema.Codec<AnswerView> = Schema.Struct({
  finding: Schema.String,
  call: CallView,
  note: Schema.String,
});

export interface QuestionView {
  readonly id: string;
  readonly finding: string;
  readonly question: string;
  readonly by: string;
  readonly answer: string | null;
  readonly error: string | null;
}
export const QuestionView: Schema.Codec<QuestionView> = Schema.Struct({
  id: Schema.String,
  finding: Schema.String,
  question: Schema.String,
  by: Schema.String,
  answer: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});

/**
 * People's replies to the review kept and not yet read, and until when: `held` while the replies
 * step holds (the minute's share spent, or the installation's allowance low), `backed_off` while
 * this PR backs off. The TypeScript's alone.
 */
export interface RepliesHeldView {
  readonly until: string;
  readonly reason: "held" | "backed_off";
}
export const RepliesHeldView: Schema.Codec<RepliesHeldView> = Schema.Struct({
  until: Schema.String,
  reason: Schema.Literals(["held", "backed_off"]),
});

export interface AgentReviewView {
  readonly status: AgentReviewStatusView;
  readonly head_sha: string;
  readonly error: string | null;
  readonly refused: boolean;
  readonly ran_out: LimitView | null;
  readonly summary: string;
  readonly findings: ReadonlyArray<FindingView>;
  readonly asked: ReadonlyArray<string>;
  readonly answers: ReadonlyArray<AnswerView>;
  readonly answered_by: string | null;
  readonly note: string;
  readonly questions: ReadonlyArray<QuestionView>;
  readonly created_at: string;
  readonly updated_at: string;
  /** Absent where no reply to it is kept, or those kept are read at the next wake. */
  readonly replies_held?: RepliesHeldView;
}
export const AgentReviewView: Schema.Codec<AgentReviewView> = Schema.Struct({
  status: AgentReviewStatusView,
  head_sha: Schema.String,
  error: Schema.NullOr(Schema.String),
  refused: Schema.Boolean,
  ran_out: Schema.NullOr(LimitView),
  summary: Schema.String,
  findings: Schema.Array(FindingView),
  asked: Schema.Array(Schema.String),
  answers: Schema.Array(AnswerView),
  answered_by: Schema.NullOr(Schema.String),
  note: Schema.String,
  questions: Schema.Array(QuestionView),
  created_at: Schema.String,
  updated_at: Schema.String,
  replies_held: Schema.optionalKey(RepliesHeldView),
});

/** A PR's review, and its retry. */
export class AgentReviewGroup extends group(
  "agentReview",
  tool(
    HttpApiEndpoint.get("agentReview", "/api/w/:id/repos/:owner/:name/pulls/:number/agent-review", {
      params: WorkspacePullParams,
      success: Schema.NullOr(AgentReviewView),
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_agent_review",
      effect: "reads",
      description:
        "The agent's review of a queued PR, the queue's first gate: its newest review of the exact GitHub head currently published for the PR, or null before its first. Each finding says what the agent saw, how sure it was, and where it went: back to the PR's author (`sent_back`), to a human (`asked`, for a call the author cannot make from the PR, `needs_human`), withdrawn on the author's reply (`withdrawn`), or cleared. A change it asked for carries its `outcome` once known: `fixed`, `wrong`, `intended` or `dismissed`, as `get_review_stats` counts them. A finding that holds the PR has a review thread on its line (`threaded`): the author fixes it or replies why not, then resolves the thread. A bug that recurs is one finding: `also_at` lists each other place it is, with its code, and a fix settles every one. A finding's `evidence` is the command MergeLoop ran on the PR's head, what it printed, and the whole test the agent wrote for it as a patch, also when GitHub's comment had no room for it: `failed` says MergeLoop saw it fail, the only evidence that sends a change back. `status` is `changes` while it waits for the author, `asks` while it waits for a human's answers, `failed` when the agent could not review or its review could not be kept (`error` says why: its author may retry it with `retry_agent_review`, or a human reviews the PR on GitHub; a review with `ran_out` reached its time (`time`) or turns (`turns`), which a run on the same budget reaches again, so it is not run again, and a later head on the same budget fails the same way without running; `refused` says the agent does not review this PR at all, as one from a fork or too large, so it is not run again: it is split, or a human reviews it), and `approved` once the author resolved every thread, or nothing held the PR. A review the agent cannot run again whose post MergeLoop gave up holds the PR until its author posts it again with `retry_agent_review`, which runs nothing, or pushes to have it reviewed again. `replies_held`, present only while people's replies to the review are kept and not yet read, says until when (`until`) and why: `held` while MergeLoop paces the reading of replies (its share of this minute spent, or the installation's GitHub allowance low), `backed_off` while this PR's replies cost more than one PR's share and wait their turn.",
    },
  ),
  tool(
    HttpApiEndpoint.post(
      "retryAgentReview",
      "/api/w/:id/repos/:owner/:name/pulls/:number/agent-review/retry",
      { params: WorkspacePullParams, success: Schema.NullOr(AgentReviewView) },
    )
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "retry_agent_review",
      effect: "writes",
      description:
        "Retry a failed automatic review of the current pull request head, or, for a review it cannot run again whose post MergeLoop gave up, post that review again without running it, while the pull request is open and queued. Neither is done for a review made for another branch than the pull request merges into now: a review is of a pull request on the branch it merges into, and a push has it reviewed for this one. Only the pull request author may call this, with their own sign-in or token: an App's installation token names no user and is refused. Retries are bounded. A review the agent refused (a fork, or too large) or one that ran out of its time or turns is not run again, as a run gives the same answer, which says why: only its post, where MergeLoop gave it up, is posted again. It never answers findings or bypasses human decisions.",
    },
  ),
) {}

/** The workspace's settings for the review. */
export class ReviewSettingsGroup extends group(
  "reviewSettings",
  tool(
    HttpApiEndpoint.get("reviewSettings", "/api/w/:id/settings/review", {
      params: WorkspaceParams,
      success: ReviewSettingsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_review_settings",
      effect: "reads",
      description:
        "The workspace's settings for the agent's review, the queue's first gate: whether it is on (by default it is, once the workspace has a model key), whether the gate waits for every review thread on a PR to be resolved (`require_resolved`, on by default), how hard the review looks (`depth`: `quick`, one reviewer that reports only what could be wrong; `standard`, the default, one that also says what it checked and found sound; or `deep`, three fresh reviewers at once whose findings merge, and a panel of three that votes on every change no failing command shows, so it spends several times what `standard` does), and how sure the agent must be to send each kind of change back to the PR's author to fix; `always_ask` asks a human about the kind instead. With the defaults, and each kind's findings of the last 90 days by confidence, with how often a human overruled the agent. Needs a MergeLoop sign-in.",
    },
  ),
  tool(
    HttpApiEndpoint.put("setReviewSettings", "/api/w/:id/settings/review", {
      params: WorkspaceParams,
      payload: SetReviewSettings,
      success: ReviewSettingsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "set_review_settings",
      effect: "writes",
      description:
        "Sets the workspace's settings for the agent's review. A repo's config file can set its own, in `review`. Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.",
      body: {
        name: "settings",
        description:
          "`{ enabled, bars, require_resolved, depth }`: whether the repos' queues review queued PRs first; each kind's bar, `[{ kind, bar }]`, with kind `security`, `migrations`, `dependencies`, `public_api` or `other`, and bar a percent from 50 to 100: how sure the agent must be to send a change back to the author, lower sending more; or `\"always_ask\"`, to ask a human about the kind. A kind left out keeps its default; optionally whether the gate waits for every review thread to be resolved; and optionally `depth`, `quick`, `standard` or `deep`, how hard the review looks. Each optional one left out keeps what is saved.",
      },
    },
  ),
) {}
