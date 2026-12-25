// What crosses the sandbox boundary. The orchestrator writes a `JobSpec` to the job's stdin.
// The job writes `result.json`, and on success `result.bundle` (a review, `review.json`; an
// answer, `answer.md`), to its output directory.
//
// Ported from `crates/executor/src/protocol.rs`. Serialized as `serde_json` reads and writes it:
// field order matches Rust declaration order, aliases (`anthropic` on `ResolverSpec.api`,
// `rebased` on `JobOutcome::Done`) are accepted on decode and normalized on encode.
import { CheckFailure, Provider, Review, ReviewSettings, Serde, type Spend } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

export const RESULT_FILE = "result.json";
export const BUNDLE_FILE = "result.bundle";
/** What a review job found, as a `ReviewOutput`. */
export const REVIEW_FILE = "review.json";
/** A follow-up's answer, as text. */
export const ANSWER_FILE = "answer.md";
/** Every file a job may leave in its output directory: all of them cross the sandbox boundary. */
export const OUTPUT_FILES = [BUNDLE_FILE, RESULT_FILE, REVIEW_FILE, ANSWER_FILE] as const;
/** The largest bundle a job may return. */
export const MAX_BUNDLE_BYTES = 200 * 1024 * 1024;
/** The most parts a job's mailbox stores: so the most parts of its bundle a Publisher may read. */
export const PARTS_MAX = 32;

/** How a rebase job brings a branch up to date: replay its commits, or merge its base in. */
export const Update = Schema.Literals(["rebase", "either", "merge"]);
export type Update = typeof Update.Type;

/**
 * Rust's `Default` for `Update`: replay the branch's commits onto the base, for an orchestrator
 * from before merges, which publishes only replayed commits.
 */
export const UPDATE_DEFAULT: Update = "rebase";

/** What the job runs: rebase, fix failed checks, review a PR, or answer a question about one. */
export type Task =
  /** Rebase `head_sha` onto `trunk_sha`, and resolve the conflicts. */
  | { readonly type: "rebase" }
  /** Commit a fix for `failures` on top of `head_sha`, which already sits on `trunk_sha`. */
  | { readonly type: "fix_checks"; readonly failures: ReadonlyArray<CheckFailure> }
  /**
   * Review what the PR changes since it left `trunk_sha`, and write `REVIEW_FILE`. Changes
   * nothing. `answered` are what humans said about an earlier head; `sent_back` what the
   * agent sent back to the author on the last one, to check the fix of.
   */
  | {
      readonly type: "review";
      readonly answered: ReadonlyArray<Review.Answered>;
      readonly sent_back: ReadonlyArray<Review.SentBack>;
      /**
       * The approved commit it goes on from, the approved head or one a rebase made of it:
       * only the commits after it need reading, the queue's agent's or the author's.
       */
      readonly since: Option.Option<string>;
      /**
       * The head `sent_back` went back on: once the PR's head descends from it, only what
       * changed since needs reviewing.
       */
      readonly reviewed: Option.Option<string>;
      /** How hard it looks: how many reviewers, and which changes a panel checks. */
      readonly depth: ReviewSettings.Depth;
      /**
       * The effective turn limit chosen by the orchestrator for this review.
       * Older orchestrators leave it out and the runner adds the local file allowance.
       */
      readonly max_turns: Option.Option<number>;
    }
  /**
   * Answer a question about a finding of the review, and write `ANSWER_FILE`. `sent_back`:
   * the finding went back to the author, and this is their reply, which it may withdraw on.
   */
  | {
      readonly type: "question";
      readonly finding: Review.Finding;
      readonly question: string;
      readonly sent_back: boolean;
    };

/** The JSON form of `Task`, serde's `tag = "type", rename_all = "snake_case"`. */
export type TaskEncoded =
  | { readonly type: "rebase" }
  | { readonly type: "fix_checks"; readonly failures: ReadonlyArray<typeof CheckFailure.Encoded> }
  | {
      readonly type: "review";
      readonly answered?: ReadonlyArray<typeof Review.Answered.Encoded>;
      readonly sent_back?: ReadonlyArray<typeof Review.SentBack.Encoded>;
      readonly since?: string | null;
      readonly reviewed?: string | null;
      readonly depth?: ReviewSettings.Depth;
      readonly max_turns?: number | null;
    }
  | {
      readonly type: "question";
      readonly finding: typeof Review.Finding.Encoded;
      readonly question: string;
      readonly sent_back?: boolean;
    };

export const Task: Schema.Codec<Task, TaskEncoded> = Schema.Union([
  Schema.Struct({ type: Schema.Literal("rebase") }),
  Schema.Struct({
    type: Schema.Literal("fix_checks"),
    failures: Schema.Array(CheckFailure),
  }),
  Schema.Struct({
    type: Schema.Literal("review"),
    answered: Serde.defaultArray(Review.Answered),
    sent_back: Serde.defaultArray(Review.SentBack),
    since: Serde.nullOr(Schema.String),
    reviewed: Serde.nullOr(Schema.String),
    depth: ReviewSettings.Depth.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(ReviewSettings.DEPTH_DEFAULT)),
    ),
    max_turns: Serde.skipNone(Serde.U32),
  }),
  Schema.Struct({
    type: Schema.Literal("question"),
    finding: Review.Finding,
    question: Schema.String,
    sent_back: Serde.defaultFalse,
  }),
]);

/** Rust's `Default` for `Task`. */
export const TASK_DEFAULT: Task = { type: "rebase" };

/** Whether the job returns code: a review or a question returns only what it wrote. */
export const returnsCode = (task: Task): boolean => {
  switch (task.type) {
    case "rebase":
    case "fix_checks":
      return true;
    case "review":
    case "question":
      return false;
  }
};

/** The task the agent runs for: it picks the model, and counts the spend. */
export const spendTask = (task: Task): Spend.SpendTask => {
  switch (task.type) {
    case "rebase":
      return "rebase";
    case "fix_checks":
      return "fix";
    case "review":
    case "question":
      return "review";
  }
};

/** What a review job found: its summary, and each finding with its code. */
export const ReviewOutput = Schema.Struct({
  summary: Schema.String,
  findings: Schema.Array(Review.Finding),
});
export type ReviewOutput = typeof ReviewOutput.Type;
export type ReviewOutputEncoded = typeof ReviewOutput.Encoded;

/**
 * The job calls the provider's API at `base_url` with `token`, which the proxy swaps for the
 * workspace's key. The key itself never reaches the job.
 */
export const ApiAccess = Schema.Struct({
  /** Where the agent's CLI sends its requests, as it expects its base URL. */
  base_url: Schema.String,
  /** Good until the job ends. */
  token: Schema.String,
  /**
   * The proxy calls the model on a ChatGPT plan, which bills no tokens, so the run costs
   * nothing we can price.
   */
  on_plan: Serde.defaultFalse,
});
export type ApiAccess = typeof ApiAccess.Type;
export type ApiAccessEncoded = typeof ApiAccess.Encoded;

const ResolverSpecWire = Schema.Struct({
  provider: Provider.Provider.pipe(Schema.withDecodingDefaultKey(Effect.succeed(Provider.DEFAULT))),
  model: Schema.String,
  effort: Schema.String,
  timeout_secs: Serde.U64,
  max_turns: Serde.U32,
  /**
   * The provider's API, through the orchestrator's proxy. `None` when the workspace has no
   * key for it: then a conflict fails the job. `anthropic` is its alias from before other
   * providers existed.
   */
  api: Schema.optionalKey(Schema.NullOr(ApiAccess)),
  anthropic: Schema.optionalKey(Schema.NullOr(ApiAccess)),
  /**
   * The dashboard's settings, where the workspace adds the provider's key, for the error when
   * `api` is none. `None` for a fork PR's job, which gets no agent, key or not.
   */
  settings_url: Serde.nullOr(Schema.String),
}).check(
  Schema.makeFilter((w) =>
    Object.hasOwn(w, "api") && Object.hasOwn(w, "anthropic") ? "duplicate field `api`" : undefined,
  ),
);

const ResolverSpecTarget = Schema.Struct({
  provider: Provider.Provider,
  model: Schema.String,
  effort: Schema.String,
  timeout_secs: Serde.U64,
  max_turns: Serde.U32,
  api: Schema.Option(Schema.toType(ApiAccess)),
  settings_url: Schema.Option(Schema.String),
});

export interface ResolverSpec {
  readonly provider: Provider.Provider;
  readonly model: string;
  readonly effort: string;
  readonly timeout_secs: number;
  readonly max_turns: number;
  readonly api: Option.Option<ApiAccess>;
  readonly settings_url: Option.Option<string>;
}

export interface ResolverSpecEncoded {
  readonly provider?: Provider.Provider;
  readonly model: string;
  readonly effort: string;
  readonly timeout_secs: number;
  readonly max_turns: number;
  readonly api?: ApiAccessEncoded | null;
  readonly anthropic?: ApiAccessEncoded | null;
  readonly settings_url?: string | null;
}

export const ResolverSpec: Schema.Codec<ResolverSpec, ResolverSpecEncoded> = ResolverSpecWire.pipe(
  Schema.decodeTo(ResolverSpecTarget, {
    decode: SchemaGetter.transform(
      (w): ResolverSpec => ({
        provider: w.provider,
        model: w.model,
        effort: w.effort,
        timeout_secs: w.timeout_secs,
        max_turns: w.max_turns,
        api: Option.fromNullOr(Object.hasOwn(w, "api") ? (w.api ?? null) : (w.anthropic ?? null)),
        settings_url: w.settings_url,
      }),
    ),
    encode: SchemaGetter.transform((s): typeof ResolverSpecWire.Type => ({
      provider: s.provider,
      model: s.model,
      effort: s.effort,
      timeout_secs: s.timeout_secs,
      max_turns: s.max_turns,
      api: Option.getOrNull(s.api),
      settings_url: s.settings_url,
    })),
  }),
);

/** What a job says it achieved. Serialized as serde's `tag = "type", rename_all = "snake_case"`. */
export type JobOutcome =
  /** The rebased or fixed branch is in `result.bundle`, as `refs/heads/result`. */
  | { readonly type: "done" }
  | { readonly type: "failed"; readonly reason: string }
  /**
   * The agent outlasted its time. Not the PR's failure: a fix runs again. A review does not,
   * as one with the same time on the same PR runs out the same way.
   */
  | { readonly type: "timed_out"; readonly reason: string }
  /** The agent went over its turns, which a run with the same turns does again. */
  | { readonly type: "over_turns"; readonly reason: string }
  /**
   * The model provider would not run the agent. Not the PR's failure either, and the job did
   * no work: it does not count toward the workspace's fair use.
   */
  | { readonly type: "unavailable"; readonly reason: string };

/** The JSON form of `JobOutcome`: as `JobOutcome`, plus the `"rebased"` alias for `"done"`. */
export type JobOutcomeEncoded = JobOutcome | { readonly type: "rebased" };

const DoneOutcome = Schema.Struct({
  type: Schema.Literals(["done", "rebased"]),
}).pipe(
  Schema.decodeTo(Schema.Struct({ type: Schema.Literal("done") }), {
    decode: SchemaGetter.transform((): { readonly type: "done" } => ({ type: "done" })),
    encode: SchemaGetter.transform((): { readonly type: "done" } => ({ type: "done" })),
  }),
);

export const JobOutcome: Schema.Codec<JobOutcome, JobOutcomeEncoded> = Schema.Union([
  DoneOutcome,
  Schema.Struct({ type: Schema.Literal("failed"), reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("timed_out"), reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("over_turns"), reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("unavailable"), reason: Schema.String }),
]);

export const JobEvent = Schema.Struct({
  kind: Schema.String,
  message: Schema.String,
});
export type JobEvent = typeof JobEvent.Type;
export type JobEventEncoded = typeof JobEvent.Encoded;

export const JobResult = Schema.Struct({
  outcome: JobOutcome,
  events: Schema.Array(JobEvent),
});
export type JobResult = typeof JobResult.Type;
export type JobResultEncoded = typeof JobResult.Encoded;

/** Everything a job needs to run. Holds secrets (`token`, `resolver.api.token`). */
export const JobSpec = Schema.Struct({
  /** `owner/name`. */
  repo: Schema.String,
  clone_url: Schema.String,
  /** Read-only, and scoped to this repo. Empty fetches without auth. */
  token: Schema.String,
  /** The PR head's full ref: `refs/heads/<branch>`, or a fork PR's `refs/pull/<n>/head`. */
  head_ref: Schema.String,
  head_sha: Schema.String,
  trunk: Schema.String,
  /** What the rebase goes onto: the trunk, or for a layer of a stack, the rebased layer below. */
  trunk_sha: Schema.String,
  /** A stack layer's branch below this one, which holds `trunk_sha`. `None` for the bottom. */
  base_ref: Serde.nullOr(Schema.String),
  /**
   * Where a stack layer's own commits start: the layer below, as it was. The rebase replays
   * `upstream..head_sha`. `None` replays what is not on the trunk.
   */
  upstream: Serde.nullOr(Schema.String),
  /**
   * Not the Rust's: a stack layer's restack ref, which holds `trunk_sha` where the layer below
   * moved: fetched and pinned at it, with `base_ref` pinned at `base_sha` and the head at
   * `head_sha` (`Pins`, the Publisher's rule). `None`, written as no key, reads `trunk_sha` from
   * the trunk or `base_ref`, as the Rust does: so a spec with neither is the Rust's, byte for byte.
   */
  onto_ref: Serde.skipNone(Schema.String),
  /** Not the Rust's: the commit `base_ref` is pinned at, of which `upstream` is an ancestor. */
  base_sha: Serde.skipNone(Schema.String),
  pr_title: Schema.String,
  pr_body: Schema.String,
  /** The repo's verify commands, from its config file. */
  verify: Schema.Array(Schema.String),
  /** A rebase stops at a conflict, with no agent: it is the job's to get ready off the lane. */
  leave_conflicts: Serde.defaultFalse,
  resolver: ResolverSpec,
  task: Task.pipe(Schema.withDecodingDefaultKey(Effect.succeed(TASK_DEFAULT))),
  /** How a `Task::Rebase` brings the branch up to date with `trunk_sha`. */
  update: Update.pipe(Schema.withDecodingDefaultKey(Effect.succeed(UPDATE_DEFAULT))),
});
export type JobSpec = typeof JobSpec.Type;
export type JobSpecEncoded = typeof JobSpec.Encoded;
