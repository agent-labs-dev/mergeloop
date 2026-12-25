// The queue of one (repo, trunk). Ported from `crates/core/src/lane.rs`.
//
// A `Lane` is stored as JSON and read back on every queue pass, so every schema here encodes
// byte for byte what serde writes and decodes all serde reads, legacy forms included. TypeScript
// fields are camelCase; `encodeKeys` maps them to serde's snake_case names. A Rust `Option` is an
// `Option` here: `null` in JSON, and a missing key reads as `None`, as serde allows.
//
// The Rust methods take `&mut self`; these functions take a `Lane` and return the next one, with
// whatever the Rust method returned beside it. No argument is mutated.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as Hold from "./hold.ts";
import { PrNumber } from "./pr.ts";
import * as ReviewStatus from "./reviewStatus.ts";
import { defaultArray, defaultFalse, defaultZero, nullishOr, skipNone, U64 } from "./serde.ts";

export const Person = Schema.Struct({
  login: Schema.String,
  avatarUrl: Schema.String,
  /** A GitHub App, such as MergeLoop itself, rather than a user. */
  bot: defaultFalse,
}).pipe(Schema.encodeKeys({ avatarUrl: "avatar_url" }));
export type Person = typeof Person.Type;

export const Review = Schema.Struct({
  reviewer: Person,
  /** `APPROVED` or `CHANGES_REQUESTED`. */
  state: Schema.String,
});
export type Review = typeof Review.Type;

/** What the dashboard shows of each PR of a stack, as of the last tick. */
export const LayerSummary = Schema.Struct({
  number: PrNumber,
  title: Schema.String,
  url: Schema.String,
  headRef: Schema.String,
  /** `None` for a deleted account. */
  author: nullishOr(Person),
  additions: U64,
  deletions: U64,
  /** As `PrSummary.checks`. */
  checks: nullishOr(Schema.String),
}).pipe(Schema.encodeKeys({ headRef: "head_ref" }));
export type LayerSummary = typeof LayerSummary.Type;

/** `#[serde(default, skip_serializing_if = "Vec::is_empty")]` on a stack's layers. */
const stackField = Schema.optionalKey(Schema.Array(LayerSummary)).pipe(
  Schema.decodeTo(Schema.Array(Schema.toType(LayerSummary)), {
    decode: SchemaGetter.transformOptional((o) => Option.some(Option.getOrElse(o, () => []))),
    encode: SchemaGetter.transformOptional((o) => Option.filter(o, (layers) => layers.length > 0)),
  }),
);

/** What the dashboard shows of a PR, as of the last tick. The queue never reads it. */
export const PrSummary = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  /** `None` for a deleted account. */
  author: nullishOr(Person),
  createdAt: Schema.String,
  headRef: Schema.String,
  /** From a fork. */
  fork: defaultFalse,
  additions: U64,
  deletions: U64,
  changedFiles: U64,
  /** `APPROVED`, `REVIEW_REQUIRED`, `CHANGES_REQUESTED`, or `None` when no review is required. */
  reviewDecision: nullishOr(Schema.String),
  /** Each reviewer's latest approval or change request. */
  reviews: Schema.Array(Review),
  /** Users asked to review who have not yet. */
  requested: Schema.Array(Person),
  /**
   * The head commit's combined checks: `SUCCESS`, `FAILURE`, `ERROR`, `PENDING` or `EXPECTED`.
   * `None` without checks.
   */
  checks: nullishOr(Schema.String),
  /** The fixes the PR has used, for its checks. */
  fixes: defaultZero,
  /** The fixes it gets. */
  fixBudget: defaultZero,
  /** A stack's PRs, bottom to top. Empty for a PR, and then left out of the JSON. */
  stack: stackField,
}).pipe(
  Schema.encodeKeys({
    createdAt: "created_at",
    headRef: "head_ref",
    changedFiles: "changed_files",
    reviewDecision: "review_decision",
    fixBudget: "fix_budget",
  }),
);
export type PrSummary = typeof PrSummary.Type;

/** Rust's `PrSummary::default()`. */
export const emptyPrSummary: PrSummary = {
  title: "",
  url: "",
  author: Option.none(),
  createdAt: "",
  headRef: "",
  fork: false,
  additions: 0,
  deletions: 0,
  changedFiles: 0,
  reviewDecision: Option.none(),
  reviews: [],
  requested: [],
  checks: Option.none(),
  fixes: 0,
  fixBudget: 0,
  stack: [],
};

/** Rust's `From<(PrNumber, PrSummary)> for LayerSummary`. */
export const layerSummary = (number: PrNumber, pr: PrSummary): LayerSummary => ({
  number,
  title: pr.title,
  url: pr.url,
  headRef: pr.headRef,
  author: pr.author,
  additions: pr.additions,
  deletions: pr.deletions,
  checks: pr.checks,
});

/** A labeled pull request, or a stack with a labeled layer, as GitHub shows it now. */
export interface Candidate {
  /**
   * The PR's number, or the stack's. MergeLoop assumes no PR has a stack's number, as GitHub has
   * numbered every stack seen so far among the repo's PRs and issues, which it does not promise. The
   * queue's read checks it against every number it holds (`readRepo`), and fails when it does not.
   */
  readonly number: PrNumber;
  readonly priority: boolean;
  /** `Some(hold)` when the queue may not merge the PR yet: a draft, or missing approvals. */
  readonly hold: Option.Option<Hold.Hold>;
  readonly summary: PrSummary;
  /** A stack's PRs, bottom to top. Empty for a PR. */
  readonly layers: ReadonlyArray<PrNumber>;
  /** A fork PR's head as it was when the label went on: the code a maintainer queued. */
  readonly pin: Option.Option<string>;
  /** A stack's PRs that have the trigger label. Empty for a PR. */
  readonly labeled: ReadonlyArray<PrNumber>;
}

/** Where a queued PR is on its way to the trunk: Rust's `Rebase`, `Checks`, `Review`, `Lane`. */
export type Stage = "rebase" | "checks" | "review" | "lane";

export type EntryState =
  | { readonly kind: "waiting" }
  | { readonly kind: "held"; readonly hold: Hold.Hold }
  | { readonly kind: "active" };

const waitingState: EntryState = { kind: "waiting" };
const activeState: EntryState = { kind: "active" };

/**
 * serde's externally tagged form as `SavedState` reads it: `"Waiting"` or `"Active"`, or an
 * object of one key, `Waiting` or `Active` with `null`, or `Held` with anything.
 */
const savedVariant = Schema.makeFilter((o: { readonly [key: string]: unknown }) => {
  const keys = Object.keys(o);
  const [key] = keys;
  if (key === undefined || keys.length !== 1) return "expected an object of one key, the variant";
  switch (key) {
    case "Waiting":
    case "Active":
      return o[key] === null ? undefined : "invalid type: expected unit variant";
    case "Held":
      return undefined;
    default:
      return `unknown variant \`${key}\`, expected one of \`Waiting\`, \`Held\`, \`Active\``;
  }
});

const decodeHold = Schema.decodeUnknownOption(Hold.Hold);
const encodeHold = Schema.encodeSync(Hold.Hold);

/**
 * Written as serde writes the enum: `"Waiting"`, `{"Held":<hold>}` or `"Active"`. Read as
 * `SavedState` reads it, also before holds had types: a `Held` whose value is no `Hold`, as the
 * text lanes once saved, reads as waiting, and the next sync holds it again, with a type.
 */
export const EntryState = Schema.Union([
  Schema.Literals(["Waiting", "Active"]),
  Schema.Record(Schema.String, Schema.Unknown).check(savedVariant),
]).pipe(
  Schema.decodeTo(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("waiting") }),
      Schema.Struct({ kind: Schema.Literal("held"), hold: Schema.toType(Hold.Hold) }),
      Schema.Struct({ kind: Schema.Literal("active") }),
    ]),
    {
      decode: SchemaGetter.transform((saved): EntryState => {
        if (typeof saved === "string") return saved === "Waiting" ? waitingState : activeState;
        if ("Held" in saved) {
          return Option.match(decodeHold(saved.Held), {
            onNone: () => waitingState,
            onSome: (hold) => ({ kind: "held", hold }),
          });
        }
        return "Waiting" in saved ? waitingState : activeState;
      }),
      encode: SchemaGetter.transform(
        (state: EntryState): "Waiting" | "Active" | { readonly [key: string]: unknown } => {
          switch (state.kind) {
            case "waiting":
              return "Waiting";
            case "held":
              return { Held: encodeHold(state.hold) };
            case "active":
              return "Active";
          }
        },
      ),
    },
  ),
);

/** Rust's derived `PartialEq` on `EntryState`. */
export const statesEqual = (a: EntryState, b: EntryState): boolean => {
  switch (a.kind) {
    case "waiting":
    case "active":
      return a.kind === b.kind;
    case "held":
      return b.kind === "held" && Hold.equals(a.hold, b.hold);
  }
};

/** The stage the state is at; `None` for a PR on hold for what is no stage, as a draft. */
export const stage = (state: EntryState): Option.Option<Stage> => {
  switch (state.kind) {
    case "waiting":
    case "active":
      return Option.some("lane");
    case "held": {
      const inner = Hold.innermost(state.hold);
      switch (inner.kind) {
        case "prep_rebasing":
          return Option.some("rebase");
        case "prep_checks":
        case "prep_fixing":
          return Option.some("checks");
        case "draft":
        case "review_required":
        case "changes_requested":
        case "workflow_approval":
        case "fork_edits_off":
        case "no_queue":
        case "no_subscription":
        case "fair_use_limit":
        case "agent_unavailable":
        case "reviewing":
        case "review_asks":
        case "review_failed":
        case "review_unposted":
        case "review_retargeted":
        case "review_changes":
        case "unresolved_threads":
        case "other_queue":
        case "layer":
          return Hold.ofReview(inner) ? Option.some("review") : Option.none();
      }
    }
  }
};

export const Entry = Schema.Struct({
  number: PrNumber,
  priority: Schema.Boolean,
  state: EntryState,
  /** Empty in a lane saved before the queue kept it, until the next tick. */
  summary: PrSummary.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(Schema.encodeSync(PrSummary)(emptyPrSummary))),
  ),
  /** A stack's PRs, bottom to top. Empty for a PR. */
  layers: defaultArray(PrNumber),
  /**
   * A fork PR's heads that the queue may merge: the one it was queued at, and each the queue
   * published since. Empty for a PR from the repo itself.
   */
  heads: defaultArray(Schema.String),
  /**
   * The head a recheck pushed, with the checks that must really pass on it: it holds across a
   * restart, and no other head answers for it. A two-element array in JSON.
   */
  recheck: nullishOr(Schema.Tuple([Schema.String, Schema.Array(Schema.String)])),
  /**
   * The agent gave up on a fix of layer `layer`, its layers' heads then `heads`, for checks
   * `failed`: the re-check it earned holds across a run that failed before the re-check was
   * recorded, so no second fix is asked on those heads. Cleared by the re-check's record; a head
   * that moved, or a PR that left the queue, leaves it answering for nothing.
   */
  gaveUp: skipNone(
    Schema.Struct({
      heads: Schema.Array(Schema.String),
      layer: Schema.Number,
      failed: Schema.Array(Schema.String),
    }),
  ),
  /**
   * A stack's PRs that had the trigger label when the entry was saved: one without it now had it
   * taken off. Empty for a PR, and in a lane saved before the queue kept it.
   */
  labeled: defaultArray(PrNumber),
});
export type Entry = typeof Entry.Type;

/** The PRs this entry merges: a stack's layers, or the PR itself. */
export const prs = (entry: Entry): Array<PrNumber> =>
  entry.layers.length === 0 ? [entry.number] : [...entry.layers];

/**
 * The entry, in the lane into `trunk`, as its PRs' newest reviews (`review`: each one's status and
 * the branch it was made for) hold it now. A review that holds the entry now shows at once, one
 * made for another branch as that (`ReviewStatus.onBranch`), as the gate holds it. One that no
 * longer holds it leaves the saved hold for the tick to clear, so the view matches what the queue
 * acts on.
 */
export const withReview = (
  entry: Entry,
  trunk: string,
  review: (number: PrNumber) => Option.Option<{
    readonly status: ReviewStatus.ReviewStatus;
    readonly trunk: Option.Option<string>;
  }>,
): Entry => {
  if (entry.state.kind !== "held" || !Hold.ofReview(entry.state.hold)) return entry;
  // A post given up, or a review made for another branch, is the gate's to hold and to let go:
  // never a view's, whose status is of that review.
  const own = Hold.innermost(entry.state.hold).kind;
  if (own === "review_unposted" || own === "review_retargeted") return entry;
  // Lazy, as the Rust iterator: `review` runs only up to the first layer that holds.
  // A layer without a review gets one at the next tick.
  function* layers(): Generator<readonly [PrNumber, ReviewStatus.Standing]> {
    for (const n of prs(entry))
      yield [
        n,
        Option.match(review(n), {
          onNone: () => ReviewStatus.standing("pending"),
          onSome: (r) => ReviewStatus.onBranch(r, trunk),
        }),
      ];
  }
  return Option.match(Hold.ofReviews(entry.layers.length > 0, layers()), {
    onSome: (hold) => ({ ...entry, state: { kind: "held", hold } }),
    // Cleared: the next tick clears the saved hold.
    onNone: () => entry,
  });
};

export type LaneChange =
  | { readonly kind: "enqueued"; readonly number: PrNumber }
  /** The label is gone, or the PR closed. `wasActive` means a running job must stop. */
  | { readonly kind: "dequeued"; readonly number: PrNumber; readonly wasActive: boolean }
  /** A waiting PR went on hold, or its reason changed. */
  | { readonly kind: "held"; readonly number: PrNumber; readonly reason: Hold.Hold }
  /** A held PR can merge again, and waits in its place. */
  | { readonly kind: "released"; readonly number: PrNumber };

/** A merge of an entry: GitHub merges its top PR at `head`, and every layer below with it. */
export const PendingMerge = Schema.Struct({
  number: PrNumber,
  /** The entry's PRs: a stack's layers, or the PR itself. */
  prs: Schema.Array(PrNumber),
  top: PrNumber,
  head: Schema.String,
  /**
   * A stack's: every layer's head as tested, bottom to top, each of which its branch must still
   * show as the merge is asked. None for one PR, whose `head` is its only one, or for an intent
   * stored before a stack's kept them.
   */
  heads: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The heads the merge waits at for the review's rows to commit: kept by the intent, so a merge
   * that leaves it forgets them. None outside such a wait.
   */
  waited: Schema.optionalKey(Schema.String),
});
export type PendingMerge = typeof PendingMerge.Type;

export const LayerHead = Schema.Struct({
  number: PrNumber,
  headSha: Schema.String,
}).pipe(Schema.encodeKeys({ headSha: "head_sha" }));
export type LayerHead = typeof LayerHead.Type;

/**
 * One PR or stack of a batch: the head it merged (a stack's top), and the merge commit it made on
 * the branch.
 */
export const BatchStep = Schema.Struct({
  number: PrNumber,
  headSha: Schema.String,
  sha: Schema.String,
  tree: Schema.String,
  /** A stack's layers as tested, bottom to top. Empty for a PR. */
  layers: defaultArray(LayerHead),
}).pipe(Schema.encodeKeys({ headSha: "head_sha" }));
export type BatchStep = typeof BatchStep.Type;

/** A batch's branch: the trunk commit it starts from, then each PR merged onto it in order. */
export const BuiltBatch = Schema.Struct({
  trunkSha: Schema.String,
  steps: Schema.Array(BatchStep),
  /** The labels its draft PR carries from its PRs, sorted. */
  labels: defaultArray(Schema.String),
}).pipe(Schema.encodeKeys({ trunkSha: "trunk_sha" }));
export type BuiltBatch = typeof BuiltBatch.Type;

/**
 * The search for the PR that broke a batch: the next batches take only suspects, and at most half
 * as many as the batch that failed.
 */
export const Bisect = Schema.Struct({
  suspects: Schema.Array(PrNumber),
  limit: U64,
});
export type Bisect = typeof Bisect.Type;

/**
 * The queue of one (repo, trunk). One job at a time: a single PR, or a batch of PRs tested
 * together, whose entries are all active.
 */
export const Lane = Schema.Struct({
  entries: Schema.Array(Entry),
  /** Set after a batch failed: the PR that broke it is among `suspects`. */
  bisect: nullishOr(Bisect),
  /**
   * The branch of the batch being tested. Still set at startup means a restart cut the batch
   * short.
   */
  batchBranch: nullishOr(Schema.String),
  /** The draft PR that tests the batch, once it is open. */
  batchPr: nullishOr(PrNumber),
  /** What the batch's branch holds, once built: what a restart needs to pick the batch up. */
  batchBuilt: nullishOr(BuiltBatch),
  /**
   * The merge GitHub was asked for, until the queue sees it through. Still set at startup means a
   * restart cut the wait for it short.
   */
  merging: nullishOr(PendingMerge),
}).pipe(
  Schema.encodeKeys({
    batchBranch: "batch_branch",
    batchPr: "batch_pr",
    batchBuilt: "batch_built",
  }),
);
export type Lane = typeof Lane.Type;

/** Rust's `Lane::default()`. */
export const emptyLane: Lane = {
  entries: [],
  bisect: Option.none(),
  batchBranch: Option.none(),
  batchPr: Option.none(),
  batchBuilt: Option.none(),
  merging: Option.none(),
};

/** Where a PR that is not active belongs: on hold, or waiting. */
const holdState = (c: Candidate): EntryState =>
  Option.match(c.hold, {
    onNone: () => waitingState,
    onSome: (hold): EntryState => ({ kind: "held", hold }),
  });

/** The bisect without `number` among its suspects; none once no suspect is left. */
const clearSuspect = (bisect: Option.Option<Bisect>, number: PrNumber): Option.Option<Bisect> =>
  Option.flatMap(bisect, (b) => {
    const suspects = b.suspects.filter((n) => n !== number);
    return suspects.length === 0 ? Option.none() : Option.some({ ...b, suspects });
  });

/** The lane with the first entry numbered `number` changed by `f`, as Rust's `iter_mut().find`. */
const updateFirst = (lane: Lane, number: PrNumber, f: (e: Entry) => Entry): Lane => {
  const i = lane.entries.findIndex((e) => e.number === number);
  if (i < 0) return lane;
  return { ...lane, entries: lane.entries.map((e, j) => (j === i ? f(e) : e)) };
};

/**
 * Makes the lane match the labeled PRs on GitHub. New PRs go to the back. Returns the lane and
 * what changed, dequeues first.
 */
export const sync = (
  lane: Lane,
  candidates: ReadonlyArray<Candidate>,
): readonly [Lane, ReadonlyArray<LaneChange>] => {
  const changes: Array<LaneChange> = [];

  const entries: Array<Entry> = [];
  for (const e of lane.entries) {
    if (candidates.some((c) => c.number === e.number)) {
      entries.push(e);
    } else {
      changes.push({ kind: "dequeued", number: e.number, wasActive: e.state.kind === "active" });
    }
  }
  let bisect = lane.bisect;
  for (const change of changes) {
    if (change.kind === "dequeued") bisect = clearSuspect(bisect, change.number);
  }

  for (const c of candidates) {
    const i = entries.findIndex((e) => e.number === c.number);
    const e = entries[i];
    if (e !== undefined) {
      const updated: Entry = {
        ...e,
        priority: c.priority,
        summary: c.summary,
        layers: c.layers,
        labeled: c.labeled,
      };
      const target = holdState(c);
      if (e.state.kind === "active" || statesEqual(e.state, target)) {
        entries[i] = updated;
        continue;
      }
      entries[i] = { ...updated, state: target };
      changes.push(
        Option.match(c.hold, {
          onSome: (reason): LaneChange => ({ kind: "held", number: c.number, reason }),
          onNone: (): LaneChange => ({ kind: "released", number: c.number }),
        }),
      );
    } else {
      entries.push({
        number: c.number,
        priority: c.priority,
        state: holdState(c),
        summary: c.summary,
        layers: c.layers,
        heads: Option.toArray(c.pin),
        recheck: Option.none(),
        gaveUp: Option.none(),
        labeled: c.labeled,
      });
      changes.push({ kind: "enqueued", number: c.number });
      if (Option.isSome(c.hold)) {
        changes.push({ kind: "held", number: c.number, reason: c.hold.value });
      }
    }
  }

  return [{ ...lane, entries, bisect }, changes];
};

export const isActive = (lane: Lane, number: PrNumber): boolean =>
  lane.entries.some((e) => e.number === number && e.state.kind === "active");

export const active = (lane: Lane): Array<PrNumber> =>
  lane.entries.filter((e) => e.state.kind === "active").map((e) => e.number);

/**
 * The next PRs to start, at most `max`, in the order to merge them: waiting priority PRs, then
 * waiting PRs, each by place. While bisecting, only suspects, at most the bisect's limit. Empty
 * while a job is active.
 */
export const next = (lane: Lane, max: number): Array<PrNumber> => {
  if (active(lane).length > 0) return [];
  const waitingEntries = lane.entries.filter((e) => e.state.kind === "waiting");
  const order = [
    ...waitingEntries.filter((e) => e.priority),
    ...waitingEntries.filter((e) => !e.priority),
  ].map((e) => e.number);
  if (Option.isSome(lane.bisect)) {
    const b = lane.bisect.value;
    // Never more than `max`, whatever the bisect's limit. (The Rust took the limit alone, so a
    // batch size lowered while bisecting was passed over.)
    const suspects = order.filter((n) => b.suspects.includes(n)).slice(0, Math.min(b.limit, max));
    // Suspects that are all on hold must not stall the PRs behind them.
    if (suspects.length > 0) return suspects;
  }
  return order.slice(0, max);
};

/**
 * A batch failed its checks: one of its PRs, or a mix of them, broke it. Test half of them next;
 * a single PR runs alone, where a failure is its own.
 */
export const batchFailed = (lane: Lane, members: ReadonlyArray<PrNumber>): Lane => ({
  ...lane,
  // No members, no search. (The Rust kept an empty bisect, which `next` then had to step over.)
  bisect:
    members.length === 0
      ? Option.none()
      : Option.some({
          suspects: [...members],
          limit: Math.max(Math.floor(members.length / 2), 1),
        }),
});

export const activate = (lane: Lane, number: PrNumber): Lane =>
  updateFirst(lane, number, (e) => ({ ...e, state: activeState }));

/** Ends the active job but keeps the PR in its place, for example to wait for an approval. */
export const hold = (lane: Lane, number: PrNumber, reason: Hold.Hold): Lane =>
  updateFirst(lane, number, (e) => ({ ...e, state: { kind: "held", hold: reason } }));

/** Ends the active job, and puts its PRs that are still active back in their places. */
export const stop = (lane: Lane): Lane => ({
  ...lane,
  batchBranch: Option.none(),
  batchPr: Option.none(),
  batchBuilt: Option.none(),
  entries: lane.entries.map((e) => (e.state.kind === "active" ? { ...e, state: waitingState } : e)),
});

/** The checks that must really pass on the head a recheck pushed. */
export const recheck = (
  lane: Lane,
  number: PrNumber,
): Option.Option<readonly [string, ReadonlyArray<string>]> =>
  Option.flatMap(
    Option.fromNullishOr(lane.entries.find((e) => e.number === number)),
    (e) => e.recheck,
  );

export const setRecheck = (
  lane: Lane,
  number: PrNumber,
  head: string,
  checks: ReadonlyArray<string>,
): Lane =>
  updateFirst(lane, number, (e) => ({
    ...e,
    recheck: Option.some([head, checks]),
    // The re-check is recorded: the give-up it was earned by is spent.
    gaveUp: Option.none(),
  }));

/** The agent's give-up on the PR's heads, if it still stands. */
export const gaveUp = (
  lane: Lane,
  number: PrNumber,
): Option.Option<{
  readonly heads: ReadonlyArray<string>;
  readonly layer: number;
  readonly failed: ReadonlyArray<string>;
}> =>
  Option.flatMap(
    Option.fromNullishOr(lane.entries.find((e) => e.number === number)),
    (e) => e.gaveUp,
  );

/** The agent gave up on a fix of layer `layer` of the PR, at `heads`, for checks `failed`. */
export const setGaveUp = (
  lane: Lane,
  number: PrNumber,
  heads: ReadonlyArray<string>,
  layer: number,
  failed: ReadonlyArray<string>,
): Lane =>
  updateFirst(lane, number, (e) => ({ ...e, gaveUp: Option.some({ heads, layer, failed }) }));

/** The queue published `head` to a fork PR: it may merge it too. */
export const accept = (lane: Lane, number: PrNumber, head: string): Lane =>
  updateFirst(lane, number, (e) => ({ ...e, heads: [...e.heads, head] }));

export const remove = (lane: Lane, number: PrNumber): Lane => ({
  ...lane,
  entries: lane.entries.filter((e) => e.number !== number),
  bisect: clearSuspect(lane.bisect, number),
});

/** The PR was ejected. A suspect ejected is the one that broke the batch: the search is over. */
export const eject = (lane: Lane, number: PrNumber): Lane => ({
  ...lane,
  entries: lane.entries.filter((e) => e.number !== number),
  bisect: Option.filter(lane.bisect, (b) => !b.suspects.includes(number)),
});
