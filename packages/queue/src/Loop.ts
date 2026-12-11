// The queue's loop as steps: `tick`, `read_repo`, `tick_lane`, `sync_lane` and `run_job` of
// `crates/mergepatrol/src/queue.rs`, one pass of `run_job`'s loop a step. Where the Rust sleeps,
// a step saves what it waits for in the lane's run and sets a wakeup. Its writes go through a
// `Pending`, committed at the step's end; its comments go out after the commit, in order.
//
// The lanes are independent: each trunk runs one job of its own, whatever the others do, and in a
// tick each trunk commits apart, so one trunk's failure keeps no other back. The Rust ran one job
// a repo because its lanes shared a git cache on disk, which a Durable Object has not.
//
// Who is in the queue is the Rust's to say: GitHub's labels, read fresh at each read of the repo.
// Every open PR with the trigger label is in, whatever else it carries, but one the queue saw
// merged within `MERGED_FOR`, as a read may lag a merge: nothing reads that PR's labels. The queue
// writes its labels where the Rust does, before the step commits as the Rust's before it saves: an
// ejection's, a merge's clean-up, a cancel's, a re-queue's. A write GitHub refuses fails the step,
// which commits nothing, and its lane tries the step again at its next poll from what the last
// step committed (`LabelsRefused`): what the job found is kept, and the step decides again from
// GitHub as it is then. A re-queue's read or write GitHub fails skips its PR for that tick. A head
// a decision is made on is read as Rust's `pr_head` reads it. GitHub's rate limit is the repo's.
//
// Until rewrite/ts-queue-13-stacks a stack, and until rewrite/ts-queue-15-forks a unit with a PR
// from a fork, is refused wherever the loop would act on it (`handles`): at its join, as a lane's
// entry, in a re-queue, and, as the layers that bring them come, at each step of its job and in a
// merge's resumption, poll and screening. The refusal fails the step loudly (`NotPorted`) before
// any write to GitHub or request of the sandbox, at most its PRs read to tell its kind, so neither
// is queued, written to, nor merged, whatever state put it there.
//
// Where it differs from the Rust otherwise: comments go out after the commit, a merge's after its
// labels; the body names the closed issues before the merge as the Rust's, and a merged PR loses
// its failed label too; an ejection's failed label goes on before any trigger label comes off; an
// ejection decided without a read of the PR reads it first; a cancel writes no label a PR lacks; a
// re-queue judges the branch's head; the re-queue reads `REQUEUE_CHUNK` failed PRs a tick. Differs
// from the Rust on purpose: a merge asked again after a refused method is screened again; a trigger
// named as a retry mark is a config error, and a retry mark's name is refused in any case. And: one
// screening for every ask of a merge; a merge only into the trunk it was queued for, the review
// gate asked again before an ask again; the screening's read of the PRs the last request before the
// merge.
import { Hold, Job, Lane, type PrNumber, RepoConfig, type RepoName } from "@mergeloop/core";
import {
  Checks,
  GitHub,
  type GitHubError,
  type GitHubRateLimited,
  PullRequest,
} from "@mergeloop/github";
import { QueueStore, type RepoStore, type StoreError } from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { META, metaNumber } from "./Meta.ts";
import { encodeJob, encodeSettings, type JobRun, type LaneRun, type UnitRef } from "./Run.ts";
import type { Sandbox, SandboxError } from "./Sandbox.ts";
import {
  type Analytics,
  Billing,
  Builders,
  type Flakes,
  NotPorted,
  Prep,
  QueueConfig,
  RepoStatus,
  ReviewGate,
  Workspace,
} from "./Seams.ts";
import { Pending, sameLane } from "./Step.ts";

export const CHECKS_POLL = Duration.seconds(15);
/** With no required checks, how long after a publish its checks may first count as green. */
export const NO_CHECKS_GRACE = Duration.seconds(120);
/** How long a PR's job may keep failing on errors outside it before the PR is ejected. */
export const JOB_ERRORS_FOR = Duration.minutes(30);
/**
 * What a fork PR may spend of the queue for one labelling: its jobs started and its rebases, one
 * each, however each job ended (a refused push, a draft, edits switched off, a retarget, a close
 * and reopen each run it again). The start or rebase that would pass it ejects the fork instead.
 * A job that fails outside it, on the trunk's clock, gives its spend back. A clean run spends 2.
 */
export const FORK_SPEND = 16;
/** How often to ask GitHub how a pending merge went: the Rust's poll inside `merge`. */
export const MERGE_STATUS_POLL = Duration.seconds(2);
/**
 * How long GitHub's asynchronous merge may stay pending: then the job fails. Differs from the Rust
 * on purpose: the wait is bounded.
 */
export const MERGE_PENDING_FOR = Duration.minutes(30);
/** The least time between two ticks a webhook starts: Rust's `TICK_GAP`. */
export const TICK_GAP = Duration.seconds(10);
/** What a tick keeps of finished jobs and of failures: a day. */
export const KEEP_FOR = Duration.days(1);
/** How long a PR's status comment id is kept after it left the queue: a week. */
export const KEEP_STATUS_FOR = Duration.days(7);
/** How many failed PRs with new heads a tick reads, at most: the rest wait for the next. */
export const REQUEUE_CHUNK = 10;
/**
 * How long the queue remembers a PR it saw merged: a read that still shows it open meanwhile takes
 * it in no lane. GitHub's replicas lag a merge by seconds, longer in an incident; a merged PR
 * never reopens, so a long memory costs nothing.
 */
export const MERGED_FOR = Duration.days(1);
/**
 * How long a fork PR may wait for its pin, the labeled webhook's head, or for its pull ref to show
 * it: Rust's `PIN_WAIT`. The wait's start is stored, so an eviction does not restart it.
 */
export const PIN_WAIT = Duration.minutes(5);
/** How long a fork's pull ref may take to show the queue's push to the fork: Rust's `PULL_REF_WAIT`. */
export const PULL_REF_WAIT = Duration.seconds(30);
/** How many PRs a sync lets leave the queue, at most: each costs reads of GitHub. */
export const DEQUEUE_CHUNK = 10;

const ms = Duration.toMillis;

/** A failure the Rust raises with `context` or `bail!`: it ends the step, as it ends the tick. */
export class QueueFailed extends Schema.TaggedError<QueueFailed>()("QueueFailed", {
  reason: Schema.String,
}) {}

/** A sandbox job failed, as the Rust's `Sandbox` methods fail with an error. */
export class JobFailed extends Schema.TaggedError<JobFailed>()("JobFailed", {
  reason: Schema.String,
  /** The model provider would not run the agent: Rust's `AgentUnavailable`. */
  agentUnavailable: Schema.NullOr(Schema.String),
}) {}

/**
 * GitHub's merge was still pending at `MERGE_PENDING_FOR`, and `mergedAs` answered that it had
 * not landed: the one failure that lets a merge's intent go.
 */
export class MergeTimedOut extends Schema.TaggedError<MergeTimedOut>()("MergeTimedOut", {
  top: Schema.Number,
}) {}

/**
 * GitHub refused a membership label a step writes before it commits. The step commits nothing,
 * and its lane tries it again at its next poll from what the last step committed, as the Rust's
 * tick that failed is tried again at the next: see `laneFailed`.
 */
export class LabelsRefused extends Schema.TaggedError<LabelsRefused>()("LabelsRefused", {
  reason: Schema.String,
}) {}

export type LoopError =
  | GitHubError
  | LabelsRefused
  | StoreError
  | NotPorted
  | QueueFailed
  | MergeTimedOut
  | JobFailed
  | SandboxError;

export type LoopEnv =
  | GitHub
  | RepoStore
  | QueueStore
  | Workspace
  | RepoStatus
  | Billing
  | ReviewGate
  | Prep
  | Flakes
  | Builders
  | QueueConfig
  | Sandbox
  | Analytics;

/** Why a failure ends a job: Rust's `format!("{e:#}")`. */
export const describe = (e: LoopError): string => {
  switch (e._tag) {
    case "GitHubFailed":
      return e.reason;
    case "GitHubNotFound":
      return `not found: ${e.what}`;
    case "GitHubRateLimited":
      return "GitHub's API rate limit is used up";
    case "StoreError":
      return e.message;
    case "NotPorted":
      return e.message;
    case "QueueFailed":
      return e.reason;
    case "LabelsRefused":
      return `GitHub refused a label: ${e.reason}`;
    case "MergeTimedOut":
      return `GitHub's merge of #${e.top} was still pending after ${Duration.toMinutes(MERGE_PENDING_FOR)} minutes`;
    case "JobFailed":
      return e.reason;
    case "SandboxError":
      return e.reason;
  }
};

// Texts the PRs' comments say, as the Rust has them.

export const ENQUEUED = "Added to the queue. Waiting in its place.";
export const GETTING_READY =
  "Getting ready to merge: MergeLoop settles any conflict and sees its checks pass, fixing them if it can. It keeps its place in the queue.";
export const onHold = (reason: Hold.Hold): string =>
  `On hold: ${Hold.display(reason)}. It keeps its place in the queue, and goes on once GitHub would merge it.`;

export const laneKey = (trunk: string): string => `lane:${trunk}`;
export const TICK = "tick";

export { META, metaNumber } from "./Meta.ts";

// The unit: Rust's `Unit`.

export interface Unit {
  readonly number: PrNumber;
  readonly base: string;
  readonly layers: ReadonlyArray<PullRequest.PullRequest>;
  readonly stacked: boolean;
}

const top = (u: Unit): PullRequest.PullRequest => {
  const pr = u.layers[u.layers.length - 1];
  if (pr === undefined) throw new Error("a unit has a PR");
  return pr;
};
const unitPrs = (u: Unit): Array<PrNumber> => u.layers.map((pr) => pr.number);
/** A unit with a PR from a fork. */
const hasFork = (u: Unit): boolean => u.layers.some((pr) => pr.isCrossRepository);

/** What kind of unit a step would act on: a stack, and whether it has a PR from a fork. */
interface Kind {
  readonly stacked: boolean;
  readonly fork: boolean;
}

const kindOf = (u: Unit): Kind => ({ stacked: u.stacked, fork: hasFork(u) });

/** A lane entry's kind, as it saved it: a stack's layers, a fork's heads. */
const entryKind = (e: Lane.Entry): Kind => ({
  stacked: e.layers.length > 0,
  fork: e.heads.length > 0,
});

/**
 * Whether this layer acts on a unit of `kind`, asked before any request a step makes for it.
 * rewrite/ts-queue-13-stacks and rewrite/ts-queue-15-forks replace this: until then a stack, and a
 * unit with a PR from a fork, are refused, never acted on.
 */
const handles = (kind: Kind, where: string): Effect.Effect<void, NotPorted> =>
  kind.fork
    ? Effect.fail(new NotPorted({ feature: "forks", where }))
    : kind.stacked
      ? Effect.fail(new NotPorted({ feature: "stacks", where }))
      : Effect.void;
const unitHold = (u: Unit): Option.Option<Hold.Hold> => {
  for (const pr of u.layers) {
    const reason = PullRequest.holdReason(pr);
    if (Option.isSome(reason)) {
      return u.stacked
        ? Option.some({ kind: "layer", number: pr.number, hold: reason.value })
        : reason;
    }
  }
  return Option.none();
};

const unitRef = (u: Unit): UnitRef => ({
  number: u.number,
  base: u.base,
  stacked: u.stacked,
  layers: u.layers.map((pr) => ({
    number: pr.number,
    head: pr.headRefOid,
    headRefName: pr.headRefName,
    isCrossRepository: pr.isCrossRepository,
  })),
});

/**
 * Rust's `units`: each labeled PR, and each stack with a labeled layer, with all its open layers,
 * bottom to top. In the order of `labeled`, a stack where its first labeled layer is.
 */
const units = (
  repo: RepoName,
  labeled: ReadonlyArray<PullRequest.PullRequest>,
): Effect.Effect<Array<Unit>, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const out: Array<Unit> = [];
    for (const pr of labeled) {
      if (Option.isNone(pr.stack)) {
        out.push({ number: pr.number, base: pr.baseRefName, layers: [pr], stacked: false });
        continue;
      }
      const stack = pr.stack.value;
      if (out.some((u) => u.number === stack.number)) continue;
      const layers: Array<PullRequest.PullRequest> = [];
      for (const n of yield* gh.stackLayers(repo, stack.number)) {
        layers.push(labeled.find((l) => l.number === n) ?? (yield* gh.pullRequest(repo, n)));
      }
      if (layers.length === 0) continue;
      out.push({ number: stack.number, base: stack.baseRefName, layers, stacked: true });
    }
    return out;
  });

/** The people whose PRs the unit has: no App, nor a deleted account. Rust's `Unit::authors`. */
const authors = (u: Unit, summaries: ReadonlyMap<PrNumber, Lane.PrSummary>): Array<string> => {
  const logins = new Set<string>();
  for (const pr of u.layers) {
    const author = Option.flatMap(Option.fromNullishOr(summaries.get(pr.number)), (s) => s.author);
    if (Option.isSome(author) && !author.value.bot) logins.add(author.value.login);
  }
  return [...logins].sort();
};

// The repo as a tick reads it: Rust's `RepoRead`.

export interface RepoRead {
  readonly settings: RepoConfig.RepoSettings;
  readonly snap: PullRequest.RepoSnapshot;
  /** The labeled PRs, as units. */
  readonly units: ReadonlyArray<Unit>;
  /** The stacks whose labels this read left to a tick: each lane keeps their entries as they are. */
  readonly left: ReadonlyArray<PrNumber>;
  lanes: ReadonlyArray<readonly [string, Lane.Lane]>;
  readonly gate: Option.Option<{ readonly reason: Hold.Hold; readonly comment: string }>;
  /** What each PR the read saw looks like: Rust's `ctx.prs`, which exits keep. */
  readonly summaries: Map<PrNumber, Lane.PrSummary>;
  /** Failed PRs with new heads are left to read: the tick runs again soon. */
  readonly moreToRequeue: boolean;
}

const laneOf = (read: RepoRead, base: string): string =>
  RepoConfig.queues(read.settings, base, read.snap.defaultBranch) ? base : read.snap.defaultBranch;

const trunks = (read: RepoRead): Array<string> => {
  const others = new Set<string>();
  for (const u of read.units) others.add(laneOf(read, u.base));
  for (const [trunk] of read.lanes) others.add(trunk);
  others.delete(read.snap.defaultBranch);
  return [read.snap.defaultBranch, ...[...others].sort()];
};

const unitsInto = (read: RepoRead, trunk: string): Array<Unit> => {
  const elsewhere = (n: PrNumber) =>
    read.lanes.some(([t, lane]) => t !== trunk && lane.entries.some((e) => e.number === n));
  return read.units.filter((u) => laneOf(read, u.base) === trunk && !elsewhere(u.number));
};

/**
 * The lane without the entries of the units this read left out (`left`): whatever picks, counts,
 * batches or looks up a lane's entries goes through it, so an entry kept as it was is passed over
 * for this tick, never looked up and found missing.
 */
const setAside = (
  read: RepoRead,
  lane: Lane.Lane,
  aside: ReadonlyArray<PrNumber> = [],
): Lane.Lane => ({
  ...lane,
  entries: lane.entries.filter((e) => !read.left.includes(e.number) && !aside.includes(e.number)),
});

const laneFor = (read: RepoRead, trunk: string): Lane.Lane =>
  read.lanes.find(([t]) => t === trunk)?.[1] ?? Lane.emptyLane;

const noQueue = (
  base: string,
  defaultBranch: string,
  settings: RepoConfig.RepoSettings,
): Hold.Hold => ({
  kind: "no_queue",
  base,
  queues: [defaultBranch, ...settings.branches],
});

const retryKey = (labels: RepoConfig.Labels): string =>
  `${RepoConfig.RETRY_MARK_PREFIX}${labels.failed}`;

/**
 * Rust's `read_repo`. `None` while the config file does not parse: the queue is paused. GitHub's
 * labels, read fresh, say who is in the queue: every open PR with the trigger label, whatever else
 * it carries, but one seen merged within `MERGED_FOR`, which a lagging read may still show open:
 * nothing reads such a PR's labels, here or in the re-queue. As a tick reads it (`tick`), it also
 * queues again the failed PRs whose new head passed its checks, then reads GitHub again, as the
 * Rust does, and creates the labels the repo lacks.
 */
export const readRepo = (
  repo: RepoName,
  p: Pending,
  tick: boolean,
): Effect.Effect<Option.Option<RepoRead>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const file = yield* gh.configFile(repo);
    const inherited = yield* (yield* Workspace).inherited;
    const parsed = RepoConfig.configTextSettings(file, inherited);
    const status = yield* RepoStatus;
    if (Result.isFailure(parsed)) {
      yield* Effect.logWarning("the config file does not parse", parsed.failure);
      yield* status.setConfigError(Option.some(parsed.failure));
      return Option.none();
    }
    // Cleared at once, as the Rust does, so a snapshot that fails after leaves no stale error: see
    // `RepoStatus` for why it is not part of the commit.
    yield* status.setConfigError(Option.none());
    const settings = parsed.success;
    const labels = RepoConfig.labels(settings);
    let snap = yield* gh.snapshot(repo, labels);
    const merged = yield* (yield* QueueStore).mergedRecently(p.now);
    let moreToRequeue = false;
    if (tick) {
      const failed = snap.failed.filter((pr) => !merged.includes(pr.number));
      const pass = yield* requeue(repo, failed, labels, p);
      moreToRequeue = pass.more;
      // So a PR queued again joins on this tick, read with its new labels, and not on the next.
      if (pass.requeued) snap = yield* gh.snapshot(repo, labels);
      // So people find the labels in GitHub's picker, not only in the docs.
      for (const spec of RepoConfig.labelSpecs(labels)) {
        if (snap.missingLabels.includes(spec.name)) yield* gh.createLabel(repo, spec);
      }
      p.forgetMerged(p.now);
    }
    const labeled = snap.labeled.filter((pr) => !merged.includes(pr.number));
    const lanes = yield* p.allLanes;
    const us = yield* units(repo, labeled);
    const left: ReadonlyArray<PrNumber> = [];
    const builders = yield* Builders;
    const summaries = new Map<PrNumber, Lane.PrSummary>();
    for (const [, lane] of lanes) yield* entrySummaries(lane.entries, summaries);
    for (const u of us) {
      for (const pr of u.layers) {
        summaries.set(pr.number, yield* builders.summary(pr.number, PullRequest.summary(pr)));
      }
    }
    const gate = yield* (yield* Billing).gate(snap.private);
    return Option.some({ settings, snap, units: us, left, lanes, gate, summaries, moreToRequeue });
  });

/**
 * The Rust's re-queue in `read_repo`: a failed PR ejected for its checks, whose head moved since,
 * and on whose new head CI finished with no required check failed, gets the trigger label back and
 * loses the failed one. Its head is the git ref's, read now, not the snapshot's, which may lag
 * behind a push: a re-queue on an older head's green checks would queue what was not checked. The
 * Rust reads every failed PR each tick; a Worker's calls are counted, so a tick reads at most
 * `REQUEUE_CHUNK`, in number order from the one after the last read, and goes on at once with the
 * rest. A read or a write GitHub fails skips its PR for this tick, and nothing remembers it: the
 * next tick decides again from what GitHub shows. The Rust fails the tick there. GitHub's rate
 * limit fails it here too.
 */
const requeue = (
  repo: RepoName,
  failed: ReadonlyArray<PullRequest.PullRequest>,
  labels: RepoConfig.Labels,
  p: Pending,
): Effect.Effect<{ readonly requeued: boolean; readonly more: boolean }, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const after = yield* metaNumber(META.requeueAfter);
    let read = 0;
    let last = after;
    let more = false;
    let requeued = false;
    for (const pr of [...failed].sort((a, b) => a.number - b.number)) {
      if (pr.number <= after) continue;
      const trigger = PullRequest.hasLabel(pr, labels.trigger);
      if (trigger || pr.isCrossRepository || Option.isSome(PullRequest.holdReason(pr))) continue;
      const ejected = Option.getOrElse(yield* p.labelHead(pr.number, retryKey(labels)), () => "");
      if (ejected === "" || ejected === pr.headRefOid) continue;
      if (read >= REQUEUE_CHUNK) {
        more = true;
        break;
      }
      read += 1;
      last = pr.number;
      const done = yield* Effect.result(
        Effect.gen(function* () {
          yield* handles({ stacked: Option.isSome(pr.stack), fork: false }, "a re-queue");
          const head = yield* prHead(repo, pr);
          if (head === ejected || !(yield* passed(repo, pr.baseRefName, head))) return false;
          yield* gh.addLabel(repo, pr.number, labels.trigger);
          yield* gh.removeLabel(repo, pr.number, labels.failed);
          return true;
        }),
      );
      if (Result.isFailure(done)) {
        if (done.failure._tag === "GitHubRateLimited" || done.failure._tag === "NotPorted") {
          return yield* done.failure;
        }
        yield* Effect.logWarning("could not queue a failed PR again", pr.number, done.failure);
        continue;
      }
      if (!done.success) continue;
      requeued = true;
      p.record(pr.number, "requeued", "its new head passed its checks");
      p.write({
        op: "comment",
        pr: pr.number,
        body: "CI on the new head finished with no required check failed. Queued again after the check failure.",
      });
    }
    const next = more ? last : 0;
    if (next !== after) p.setMeta(META.requeueAfter, String(next));
    return { requeued, more };
  });

/** Rust's check of a failed PR's new head: whether CI on it finished with no required check failed. */
const passed = (
  repo: RepoName,
  base: string,
  head: string,
): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const rules = yield* gh.branchRules(repo, base);
    const checks = yield* gh.checks(repo, head);
    // An optional status still pending, as a deploy preview, does not hold it.
    const requiredRunning =
      rules.checks.length === 0
        ? [...checks.byName.values()].some((s) => s === "Pending")
        : rules.checks.some((n) => checks.byName.get(n) === "Pending");
    if (checks.byName.size === 0 || requiredRunning) return false;
    if (Checks.verdict(checks, rules.checks)[0] === "Failed") return false;
    const running = Option.isSome(checks.workflowsRunning)
      ? checks.workflowsRunning.value
      : yield* gh.workflowsRunning(repo, head);
    return !running;
  });

/**
 * What may fail without failing its step, as the Rust's warnings do: `fallback`, and a warning.
 * Never a rate limit, which holds every call of the repo: that fails the step, always.
 */
const bestEffort = <A, E extends { readonly _tag: string }, R>(
  self: Effect.Effect<A, E, R>,
  fallback: A,
  what: string,
): Effect.Effect<A, GitHubRateLimited, R> =>
  Effect.catch(self, (e) =>
    e._tag === "GitHubRateLimited"
      ? Effect.fail(e as unknown as GitHubRateLimited)
      : Effect.as(Effect.logWarning(what, e), fallback),
  );

// Records and exits: Rust's `record`, `exit`, `exit_left`, `comment_left`.

/** What the step knows of each PR, for the exits it records. */
type Summaries = ReadonlyMap<PrNumber, Lane.PrSummary>;

const recordAll = (p: Pending, prs: ReadonlyArray<PrNumber>, kind: string, message: string) => {
  for (const n of prs) p.record(n, kind, message);
};

const exit = (
  p: Pending,
  summaries: Summaries,
  trunk: string,
  pr: PrNumber,
  outcome: string,
  detail: string,
  reason: Option.Option<string>,
  head: Option.Option<string>,
) => {
  p.record(pr, outcome, detail);
  p.exit({
    trunk,
    pr,
    outcome,
    detail,
    head,
    summary: summaries.get(pr) ?? Lane.emptyPrSummary,
    reason,
  });
};

/** The status comment of `pr`, after its earlier writes. */
const comment = (p: Pending, pr: PrNumber, body: string) => p.write({ op: "comment", pr, body });

/**
 * Rust's `exit_left`: the PRs that left the queue without MergeLoop merging them. The `has_left`
 * guard is for a lane whose PR left while its entry stayed: the Rust's lanes can hold one, as a
 * tick cut short after an exit and before its lane was saved left it, and a lane carried over from
 * the Rust keeps it. A step here commits an exit with its lane, so it makes none of its own.
 */
const exitLeft = (
  repo: RepoName,
  p: Pending,
  summaries: Summaries,
  trunk: string,
  prs: ReadonlyArray<PrNumber>,
): Effect.Effect<Array<PrNumber>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const fresh: Array<PrNumber> = [];
    for (const n of prs) {
      if (yield* p.hasLeft(n)) continue;
      const pr = yield* gh.pullRequest(repo, n);
      // An entry cannot say its unit is no fork: one carried over from before has no heads.
      yield* handles(
        { stacked: Option.isSome(pr.stack), fork: pr.isCrossRepository },
        "a lane's entry, leaving",
      );
      if (pr.state === "MERGED") {
        p.rememberMerged(n, p.now + ms(MERGED_FOR));
        const sha = yield* gh.mergedAs(repo, n, pr.headRefOid);
        exit(
          p,
          summaries,
          trunk,
          n,
          "merged-outside",
          Option.getOrElse(sha, () => ""),
          Option.none(),
          Option.none(),
        );
      } else {
        exit(p, summaries, trunk, n, "dequeued", "left the queue", Option.none(), Option.none());
      }
      fresh.push(n);
    }
    return fresh;
  });

/**
 * Rust's `comment_left`: what each PR that left says, as GitHub shows it. `unlabeled` are PRs
 * whose label this step takes off: the Rust reads them after it did.
 */
const commentLeft = (
  repo: RepoName,
  p: Pending,
  label: string,
  prs: ReadonlyArray<PrNumber>,
  unlabeled: ReadonlyArray<PrNumber> = [],
): Effect.Effect<void, GitHubRateLimited, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    for (const n of prs) {
      const said = yield* Effect.gen(function* () {
        const pr = yield* gh.pullRequest(repo, n);
        if (pr.state === "MERGED") {
          const sha = yield* gh.mergedAs(repo, n, pr.headRefOid);
          return Option.some(
            Option.match(sha, {
              onSome: (sha) => `Merged outside MergeLoop as ${sha}.`,
              onNone: () => "Merged outside MergeLoop.",
            }),
          );
        }
        if (pr.state === "CLOSED") return Option.some("Left the queue: it was closed.");
        if (unlabeled.includes(n) || !PullRequest.hasLabel(pr, label)) {
          return Option.some(
            `Left the queue: the \`${label}\` label was removed. Add it again to queue it.`,
          );
        }
        return Option.none<string>();
      }).pipe((said) =>
        bestEffort(said, Option.none<string>(), "could not say that the PR left the queue"),
      );
      if (Option.isSome(said)) comment(p, n, said.value);
    }
  });

// The tick: Rust's `tick` and `tick_lane`, up to the start of a job.

/** What a step did, for the scheduler and its tests. */
export type StepResult =
  /** Nothing to do. */
  | "idle"
  /** A job goes on, at its next wakeup. */
  | "continue"
  /** A lane's job ended: Rust's `Ran::Job`. */
  | "finished";

/**
 * Rust's `tick`. The repo's part commits first: what it read, and the failed PRs it queued again.
 * Then each idle trunk syncs and may start its job, and commits on its own, so a trunk that fails
 * takes none of the others' work with it. A trunk that runs a job is its run's to sync. The tick's
 * wakeup is taken only once every trunk had its turn: a tick cut short runs again. GitHub's rate
 * limit ends the tick, and commits with its end. Returns each trunk that failed, with why.
 */
export const tickStep = (
  repo: RepoName,
  due: readonly [string, number],
  seq: number,
  now: number,
): Effect.Effect<ReadonlyArray<readonly [string, LoopError]>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const poll = ms((yield* QueueConfig).poll);
    const key = `${due[0]}@${seq}`;
    const repoPart = new Pending(key, now);
    repoPart.setMeta(META.steps, String(seq + 1));
    repoPart.setMeta(META.ticks, String((yield* metaNumber(META.ticks)) + 1));
    repoPart.setMeta(META.tickAt, String(now));
    repoPart.prune(now - ms(KEEP_FOR));
    repoPart.pruneStickyComments(now - ms(KEEP_STATUS_FOR));
    const found = yield* readRepo(repo, repoPart, true);
    const ticksDone = (yield* metaNumber(META.ticksDone)) + 1;
    const end = new Pending(key, now);
    end.setMeta(META.ticksDone, String(ticksDone));
    if (Option.isNone(found)) {
      repoPart.absorb(end);
      repoPart.arm(TICK, now + poll);
      yield* repoPart.commit(Option.some(due));
      return [];
    }
    yield* repoPart.commit(Option.none());
    const read = found.value;
    const failures: Array<readonly [string, LoopError]> = [];
    // When the tick runs next: a poll on, or at once for the failed PRs it left to read.
    let next = read.moreToRequeue ? now : now + poll;
    const visited = new Set<string>();
    const q = yield* QueueStore;
    for (;;) {
      const trunk = trunks(read).find((t) => !visited.has(t));
      if (trunk === undefined) break;
      visited.add(trunk);
      const p = new Pending(`${key}/${trunk}`, now);
      // A trunk that runs a job syncs its other entries, from the read that wrote their labels,
      // as the Rust's `sync_lane` does: the run's own entries are its run's.
      const running = Option.isSome(yield* q.run(trunk));
      const ran = yield* Effect.result(
        running ? syncRunning(repo, read, trunk, p) : tickLane(repo, read, trunk, p),
      );
      if (Result.isSuccess(ran)) {
        yield* p.commit(Option.none());
        // PRs left to let go: the tick goes on with them at once. Armed by the tick's end, after
        // it takes the wakeup it ran for, which one armed now would be taken with.
        if (ran.success) next = now;
      } else {
        failures.push([trunk, ran.failure]);
        // GitHub's limit holds every trunk: the ones not yet visited go on once it lifts, and
        // the limit commits with the tick's end, so no restart forgets it.
        if (ran.failure._tag === "GitHubRateLimited") {
          const until = DateTime.toEpochMillis(ran.failure.until);
          end.limitUntil(until);
          next = Math.max(now, until);
          break;
        }
      }
      // The lane may have let a retargeted PR go, for the next lane to take.
      read.lanes = yield* new Pending(key, now).allLanes;
    }
    end.arm(TICK, next);
    yield* end.commit(Option.some(due));
    return failures;
  });

/** Rust's `lane_snapshot`: the snapshot with the lane's trunk head. */
const laneTrunkSha = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  us: ReadonlyArray<Unit>,
): Effect.Effect<string, GitHubError, GitHub> =>
  trunk === read.snap.defaultBranch
    ? Effect.succeed(read.snap.trunkSha)
    : us.length === 0
      ? Effect.succeed("")
      : Effect.flatMap(GitHub, (gh) => gh.branchSha(repo, trunk));

/** A running trunk's sync in the tick: its entries but the job's, as the read shows them. */
const syncRunning = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  p: Pending,
): Effect.Effect<boolean, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const lane = laneFor(read, trunk);
    const [, more] = yield* syncLane(
      repo,
      read,
      trunk,
      lane,
      unitsInto(read, trunk),
      Lane.active(lane),
      p,
      true,
    );
    return more;
  });

/** Rust's `tick_lane`, up to the start of a job. Whether PRs are left to let go. */
const tickLane = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  p: Pending,
): Effect.Effect<boolean, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const us = unitsInto(read, trunk);
    const trunkSha = yield* laneTrunkSha(repo, read, trunk, us);
    let lane = laneFor(read, trunk);
    if (Option.isSome(lane.merging)) {
      // rewrite/ts-queue-09-merge replaces this.
      return yield* new NotPorted({ feature: "merges", where: "a merge to resume" });
    }
    const [synced, more, aside] = yield* syncLane(repo, read, trunk, lane, us, [], p, true);
    lane = synced;
    if (Option.isSome(lane.batchBranch)) {
      return yield* new NotPorted({ feature: "batches", where: "a batch a restart cut short" });
    }
    const pickable = setAside(read, lane, aside);
    let next = Lane.active(pickable);
    if (next.length === 0) next = Lane.next(pickable, read.settings.batch_size);
    const number = next[0];
    if (number === undefined) {
      // The default branch's lane stays, empty, on the dashboard. Another goes once drained.
      if (trunk !== read.snap.defaultBranch && sameLane(lane, Lane.emptyLane)) p.deleteLane(trunk);
      return more;
    }
    const unit = us.find((u) => u.number === number);
    if (unit === undefined) {
      return yield* new QueueFailed({ reason: "the lane's next entry is not on GitHub" });
    }
    const gh = yield* GitHub;
    const rules = yield* gh.branchRules(repo, trunk);
    if (next.length > 1 && !rules.strict) {
      return yield* new NotPorted({ feature: "batches", where: `tick_lane: ${next.join(", ")}` });
    }
    if (!Lane.isActive(lane, number)) {
      lane = Lane.activate(lane, number);
      p.saveLane(trunk, lane);
    }

    // `run_job`'s setup: the locals its loop keeps. The fixes used are read by the job's first
    // step, where a failure counts against the job, as in the Rust.
    const fixAttempts = RepoConfig.fixCiAllowed(read.settings.fix_ci);
    const agent = !(yield* (yield* Prep).takesAgentWork(number, top(unit).headRefOid));
    const started = (yield* metaNumber(META.runs)) + 1;
    p.setMeta(META.runs, String(started));
    const run: JobRun = {
      kind: "job",
      id: `${trunk}/${number}/${started}`,
      unit: unitRef(unit),
      settings: encodeSettings(read.settings),
      snap: {
        trunkSha,
        defaultBranch: read.snap.defaultBranch,
        mergeMethod: read.snap.mergeMethod,
        mergeMethods: read.snap.mergeMethods,
      },
      job: encodeJob(Job.start(number, fixAttempts)),
      heads: [],
      failing: 0,
      unreported: [],
      publishedAt: p.now,
      maySkipRebase: true,
      asIs: false,
      agent,
      jobs: 0,
      fixesCounted: fixAttempts === 0,
      syncedAt: p.now,
      waiting: { kind: "none" },
    };
    p.saveRun(trunk, run);
    p.arm(laneKey(trunk), p.now);
    return more;
  });

/**
 * Rust's `sync_lane`: the lane made to match `us`, each PR or stack joining, waiting, held or
 * leaving with an event and a comment, and each layer that joins or leaves a stack that stays. The
 * entries of `running`, and of the stacks the read left to a tick, stay as they are. At most
 * `DEQUEUE_CHUNK` PRs leave in one sync; the rest stay a sync longer. Labels are written by a
 * tick's sync only (`write`): a stack with a PR from a fork, which the Rust's sync ejects, is
 * left as it is while a job runs, for the tick. Returns the lane, saved only if it changed.
 */
const syncLane = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  laneIn: Lane.Lane,
  us0: ReadonlyArray<Unit>,
  running: ReadonlyArray<PrNumber>,
  p: Pending,
  _write: boolean,
): Effect.Effect<readonly [Lane.Lane, boolean, ReadonlyArray<PrNumber>], LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const lane0 = laneIn;
    const settings = read.settings;
    const labels = RepoConfig.labels(settings);
    const gate = read.gate;
    const us = us0.filter((u) => !running.includes(u.number));
    const prep = yield* Prep;
    const review = yield* ReviewGate;
    const builders = yield* Builders;

    const candidates: Array<Lane.Candidate> = [];
    // A running job's entries stay as they are; so do the stacks left to a tick, and the PRs past
    // this sync's share of leavers.
    const stay = (e: Lane.Entry): Lane.Candidate => ({
      number: e.number,
      priority: e.priority,
      hold: e.state.kind === "held" ? Option.some(e.state.hold) : Option.none(),
      summary: e.summary,
      layers: e.layers,
      pin: Option.none(),
      labeled: e.labeled,
    });
    const kept = (n: PrNumber) => {
      const e = lane0.entries.find((e) => e.number === n);
      if (e !== undefined && !candidates.some((c) => c.number === n)) candidates.push(stay(e));
    };
    for (const n of read.left) kept(n);
    // A unit whose label write GitHub refused, or that waits for a tick to write it, keeps its
    // entry and is set aside for this tick, as a stack the read left is: no pick takes it.
    const aside: Array<PrNumber> = [];
    // The PRs this sync took out of the queue with a comment that says why.
    const dropped = new Set<PrNumber>();
    for (const e of lane0.entries) yield* handles(entryKind(e), "a lane's entry");
    for (const unit of us) {
      yield* handles(kindOf(unit), "a unit's join");
      const t = top(unit);
      const draft = Option.filter(unitHold(unit), (h) => Hold.innermost(h).kind === "draft");
      let hold: Option.Option<Hold.Hold>;
      if (Option.isSome(gate)) hold = Option.some(gate.value.reason);
      else if (unit.base !== trunk) {
        hold = Option.some(noQueue(unit.base, read.snap.defaultBranch, settings));
      } else if (Option.isSome(draft)) hold = draft;
      else {
        hold = Lane.isActive(lane0, unit.number)
          ? Option.none()
          : yield* prep.hold(unit.number, t.headRefOid);
        if (Option.isNone(hold)) {
          const heads = unit.layers.map((pr) =>
            pr.number === t.number
              ? ([pr.number, t.headRefOid, t.unresolvedThreads] as const)
              : ([pr.number, pr.headRefOid, pr.unresolvedThreads] as const),
          );
          hold = yield* review.hold(unit.stacked, heads);
        }
        if (Option.isNone(hold)) hold = unitHold(unit);
      }
      const first = unit.layers[0] ?? t;
      const summary = yield* builders.summary(first.number, PullRequest.summary(first));
      const stack: Array<Lane.LayerSummary> = [];
      if (unit.stacked) {
        for (const pr of unit.layers) {
          const layer = yield* builders.summary(pr.number, PullRequest.summary(pr));
          stack.push(Lane.layerSummary(pr.number, layer));
        }
      }
      candidates.push({
        number: unit.number,
        priority: unit.layers.some((pr) => PullRequest.hasLabel(pr, labels.priority)),
        hold,
        summary: {
          ...summary,
          fixes: unit.layers.reduce((n, pr) => n + pr.fixCommits, 0),
          fixBudget: RepoConfig.fixCiAllowed(settings.fix_ci),
          stack,
        },
        layers: unit.stacked ? unitPrs(unit) : [],
        pin: Option.none(),
        labeled: unit.stacked
          ? unit.layers
              .filter((pr) => PullRequest.hasLabel(pr, labels.trigger))
              .map((pr) => pr.number)
          : [],
      });
    }
    for (const e of lane0.entries.filter((e) => running.includes(e.number))) {
      candidates.push({ ...stay(e), hold: Option.none() });
    }
    const leaving = lane0.entries.filter(
      (e) => !running.includes(e.number) && !candidates.some((c) => c.number === e.number),
    );
    // A leaver past this sync's share keeps its entry a sync longer, set aside: no pick takes it.
    for (const e of leaving.slice(DEQUEUE_CHUNK)) {
      candidates.push(stay(e));
      aside.push(e.number);
    }
    const more = leaving.length > DEQUEUE_CHUNK;

    const prsOf0 = new Map<PrNumber, Array<PrNumber>>(
      lane0.entries.map((e) => [e.number, Lane.prs(e)]),
    );
    for (const u of us) prsOf0.set(u.number, unitPrs(u));
    const prsOf = (n: PrNumber): Array<PrNumber> => prsOf0.get(n) ?? [n];
    const queued = new Set(candidates.flatMap((c) => prsOf(c.number)));
    const gettingReady = new Set(
      lane0.entries
        .filter((e) => e.state.kind === "held" && Hold.ofPrep(e.state.hold))
        .map((e) => e.number),
    );
    const billing = yield* Billing;
    const comments: Array<readonly [PrNumber, string]> = [];
    const [lane, changes] = Lane.sync(lane0, candidates);
    for (const change of changes) {
      let number: PrNumber;
      let kind: string;
      let message: string;
      let said: Option.Option<string>;
      switch (change.kind) {
        case "enqueued": {
          const unit = us.find((u) => u.number === change.number);
          const by = unit === undefined ? [] : authors(unit, read.summaries);
          yield* billing.queued(read.snap.private, by);
          number = change.number;
          kind = "enqueued";
          message = "added to the queue";
          said = Option.some(ENQUEUED);
          break;
        }
        case "dequeued": {
          p.clearFailing(trunk, change.number);
          const left = yield* exitLeft(repo, p, read.summaries, trunk, prsOf(change.number));
          yield* commentLeft(
            repo,
            p,
            labels.trigger,
            left.filter((n) => !queued.has(n) && !dropped.has(n)),
          );
          continue;
        }
        case "held": {
          const reason = change.reason;
          number = change.number;
          kind = "held";
          message = Hold.display(reason);
          if (Option.isSome(gate) && Hold.equals(gate.value.reason, reason)) {
            said = Option.some(gate.value.comment);
          } else if (
            Hold.ofReview(reason) &&
            Hold.innermost(reason).kind !== "unresolved_threads" &&
            Hold.innermost(reason).kind !== "review_failed"
          ) {
            said = Option.none();
          } else if (Hold.ofPrep(reason)) {
            said = gettingReady.has(number) ? Option.none() : Option.some(GETTING_READY);
          } else {
            said = Option.some(onHold(reason));
          }
          break;
        }
        case "released": {
          number = change.number;
          kind = "released";
          message = "can merge again";
          said = Option.some("No longer on hold. Waiting in its place in the queue.");
          break;
        }
      }
      recordAll(p, prsOf(number), kind, message);
      if (Option.isSome(said)) {
        const i = comments.findIndex(([n]) => n === number);
        if (i >= 0) comments.splice(i, 1);
        comments.push([number, said.value]);
      }
    }
    // The layers that joined or left a stack that stays, which its own changes do not cover.
    const joinedComments: Array<readonly [ReadonlyArray<PrNumber>, string]> = [];
    for (const e of lane.entries) {
      const before = lane0.entries.find((b) => b.number === e.number);
      if (before === undefined) continue;
      const old = Lane.prs(before);
      const now = Lane.prs(e);
      const gone = old.filter((n) => !now.includes(n));
      const joined = now.filter((n) => !old.includes(n));
      if (gone.length > 0) {
        const left = yield* exitLeft(repo, p, read.summaries, trunk, gone);
        yield* commentLeft(
          repo,
          p,
          labels.trigger,
          left.filter((n) => !queued.has(n) && !dropped.has(n)),
        );
      }
      if (joined.length > 0) {
        recordAll(p, joined, "enqueued", "added to the queue");
        // The stack's own comment covers its layers before; a layer new to it says it joined.
        const said = standing(e.state, gate);
        if (Option.isSome(said)) joinedComments.push([joined, said.value]);
      }
    }
    for (const [number, body] of comments) {
      for (const n of prsOf(number)) comment(p, n, body);
    }
    for (const [prs, body] of joinedComments) for (const n of prs) comment(p, n, body);
    // Saved when it changed, or has no row yet: the default branch's shows, empty, on the dashboard.
    if (!sameLane(laneIn, lane) || !read.lanes.some(([t]) => t === trunk)) p.saveLane(trunk, lane);
    return [lane, more, aside] as const;
  });

/** Rust's `standing`: what an entry's comment says, as it stands. */
const standing = (state: Lane.EntryState, gate: RepoRead["gate"]): Option.Option<string> => {
  switch (state.kind) {
    case "waiting":
      return Option.some(ENQUEUED);
    case "held":
      if (Option.isSome(gate) && Hold.equals(gate.value.reason, state.hold)) {
        return Option.some(gate.value.comment);
      }
      return Option.some(Hold.ofPrep(state.hold) ? GETTING_READY : onHold(state.hold));
    case "active":
      return Option.none();
  }
};

/** Where a PR's head is read: its branch, or a fork's pull ref. */
interface Headed {
  readonly number: PrNumber;
  readonly headRefName: string;
  readonly isCrossRepository: boolean;
}

/**
 * Rust's `pr_head`: a PR's head as its branch has it now. A fork's branch is not in the repo: its
 * pull ref is read, which GitHub updates up to half a minute after a push.
 */
const prHead = (repo: RepoName, pr: Headed): Effect.Effect<string, GitHubError, GitHub> =>
  Effect.flatMap(GitHub, (gh) =>
    pr.isCrossRepository ? gh.pullHead(repo, pr.number) : gh.branchSha(repo, pr.headRefName),
  );

/**
 * What the lane's entries keep of their PRs, into `out`: each entry's, and each stack layer's from
 * the entry's stack, as the tick read them. The Rust's tick kept every layer's from its own read.
 */
const entrySummaries = (
  entries: ReadonlyArray<Lane.Entry>,
  out: Map<PrNumber, Lane.PrSummary>,
): Effect.Effect<void, never, Builders> =>
  Effect.gen(function* () {
    const builders = yield* Builders;
    for (const e of entries) {
      out.set(e.number, yield* builders.summary(e.number, e.summary));
      for (const { number, ...layer } of e.summary.stack) {
        const kept: Lane.PrSummary = { ...Lane.emptyPrSummary, ...layer };
        out.set(number, yield* builders.summary(number, kept));
      }
    }
  });

export const laneStep = (
  _repo: RepoName,
  _trunk: string,
  _p: Pending,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  // rewrite/ts-queue-07-jobs replaces this.
  Effect.fail(new NotPorted({ feature: "jobs", where: "a lane's step" }));

export const laneFailed = (
  _trunk: string,
  error: LoopError,
  _p: Pending,
): Effect.Effect<boolean, StoreError, QueueStore | RepoStore | QueueConfig> =>
  // rewrite/ts-queue-07-jobs replaces this.
  Effect.die(new Error(`not ported yet: a lane step's failure (${describe(error)})`));

/**
 * What an entry point's wakeup does: a webhook's runs the tick, no sooner than `TICK_GAP` after
 * the last began, and has a job waiting on a poll read now, as the Rust's `Wakers` cut both waits
 * short; a job result's wakes the lane that waits for it.
 */
export const wakeStep = (
  p: Pending,
  webhook: boolean,
): Effect.Effect<StepResult, StoreError, QueueStore | RepoStore> =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    if (webhook) {
      const last = yield* metaNumber(META.tickAt);
      p.arm(TICK, Math.max(p.now, last + ms(TICK_GAP)));
    }
    for (const trunk of yield* q.runs) {
      const run = Option.getOrUndefined(yield* p.run(trunk)) as LaneRun | undefined;
      if (run?.kind !== "job") continue;
      const w = run.waiting;
      if (webhook && w.kind === "poll") p.arm(laneKey(trunk), p.now);
      if (w.kind === "sandbox" && w.started) {
        if (Option.exists(yield* q.job(w.id), (j) => Option.isSome(j.result))) {
          p.arm(laneKey(trunk), p.now);
        }
      }
    }
    return "idle" as const;
  });
