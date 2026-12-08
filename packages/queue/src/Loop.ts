// The queue's loop as steps: `tick`, `read_repo`, `tick_lane`, `sync_lane` and `run_job` of
// `crates/mergepatrol/src/queue.rs`, one pass of `run_job`'s loop a step. Where the Rust sleeps,
// a step saves what it waits for in the lane's run and sets a wakeup. Its writes go through a
// `Pending`, committed at the step's end; its GitHub writes are made after the commit, in order.
import {
  Closing,
  Hold,
  Job,
  Lane,
  type PrNumber,
  RepoConfig,
  type RepoName,
} from "@mergeloop/core";
import { Checks, GitHub, type GitHubError, PullRequest } from "@mergeloop/github";
import { QueueStore, type RepoStore, type StoreError } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { OnFailure } from "./Outbox.ts";
import {
  decodeJob,
  decodeMerge,
  decodeReason,
  decodeSettings,
  encodeJob,
  encodeMerge,
  encodeReason,
  encodeSettings,
  type JobRun,
  type LaneRun,
  type ResumeRun,
  type UnitRef,
} from "./Run.ts";
import type { JobResult, SandboxJob, Task } from "./Sandbox.ts";
import {
  Billing,
  Builders,
  Flakes,
  NotPorted,
  Prep,
  QueueConfig,
  ReviewGate,
  Workspace,
} from "./Seams.ts";
import type { Pending } from "./Step.ts";
import { sameLane } from "./Step.ts";

export const CHECKS_POLL = Duration.seconds(15);
/** With no required checks, how long after a publish its checks may first count as green. */
export const NO_CHECKS_GRACE = Duration.seconds(120);
/** How long a PR's job may keep failing on errors outside it before the PR is ejected. */
export const JOB_ERRORS_FOR = Duration.minutes(30);
/** How often to ask GitHub how a pending merge went: the Rust's poll inside `merge`. */
export const MERGE_STATUS_POLL = Duration.seconds(2);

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

export type LoopError = GitHubError | StoreError | NotPorted | QueueFailed | JobFailed;

export type LoopEnv =
  | GitHub
  | RepoStore
  | QueueStore
  | Workspace
  | Billing
  | ReviewGate
  | Prep
  | Flakes
  | Builders
  | QueueConfig;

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
    case "JobFailed":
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
const isFork = (u: Unit): boolean => !u.stacked && top(u).isCrossRepository;
const unitHasLabel = (u: Unit, label: string): boolean =>
  u.layers.every((pr) => PullRequest.hasLabel(pr, label));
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
const refs = (u: Unit): string => u.layers.map((pr) => `#${pr.number}`).join(", ");

const unitRef = (u: Unit): UnitRef => ({
  number: u.number,
  base: u.base,
  stacked: u.stacked,
  layers: u.layers.map((pr) => ({ number: pr.number, head: pr.headRefOid })),
});

/** The units of the labeled PRs. A stack is not ported yet. */
const units = (
  labeled: ReadonlyArray<PullRequest.PullRequest>,
): Effect.Effect<Array<Unit>, NotPorted> =>
  Effect.gen(function* () {
    const out: Array<Unit> = [];
    for (const pr of labeled) {
      if (Option.isSome(pr.stack)) {
        return yield* new NotPorted({ feature: "stacks", where: `units: #${pr.number}` });
      }
      out.push({ number: pr.number, base: pr.baseRefName, layers: [pr], stacked: false });
    }
    return out;
  });

// The repo as a tick reads it: Rust's `RepoRead`.

export interface RepoRead {
  readonly settings: RepoConfig.RepoSettings;
  readonly snap: PullRequest.RepoSnapshot;
  readonly units: ReadonlyArray<Unit>;
  lanes: ReadonlyArray<readonly [string, Lane.Lane]>;
  readonly gate: Option.Option<{ readonly reason: Hold.Hold; readonly comment: string }>;
  /** What each PR the read saw looks like: Rust's `ctx.prs`, which exits keep. */
  readonly summaries: ReadonlyMap<PrNumber, Lane.PrSummary>;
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

/** Rust's `read_repo`. `None` while the config file does not parse: the queue is paused. */
export const readRepo = (
  repo: RepoName,
  p: Pending,
): Effect.Effect<Option.Option<RepoRead>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const file = yield* gh.configFile(repo);
    const inherited = yield* (yield* Workspace).inherited;
    const parsed = RepoConfig.configTextSettings(file, inherited);
    if (Result.isFailure(parsed)) {
      yield* Effect.logWarning("the config file does not parse", parsed.failure);
      p.setConfigError(Option.some(parsed.failure));
      return Option.none();
    }
    const settings = parsed.success;
    p.setConfigError(Option.none());
    const labels = RepoConfig.labels(settings);
    let snap = yield* gh.snapshot(repo, labels);
    let requeued = false;
    // Only an ejection caused by required checks records retry intent. These writes are made at
    // once, as the Rust makes them: the snapshot read again shows them, and a replay finds the PR
    // labeled and leaves it.
    for (const pr of snap.failed) {
      if (
        PullRequest.hasLabel(pr, labels.trigger) ||
        pr.isCrossRepository ||
        Option.isSome(PullRequest.holdReason(pr))
      ) {
        continue;
      }
      const failedHead = yield* p.labelHead(pr.number, `retry-checks:${labels.failed}`);
      if (Option.isNone(failedHead)) continue;
      if (failedHead.value === "" || failedHead.value === pr.headRefOid) continue;
      const rules = yield* gh.branchRules(repo, pr.baseRefName);
      const checks = yield* gh.checks(repo, pr.headRefOid);
      const requiredRunning =
        rules.checks.length === 0
          ? [...checks.byName.values()].some((s) => s === "Pending")
          : rules.checks.some((n) => checks.byName.get(n) === "Pending");
      if (
        checks.byName.size === 0 ||
        Checks.verdict(checks, rules.checks)[0] === "Failed" ||
        requiredRunning
      ) {
        continue;
      }
      const running = Option.isSome(checks.workflowsRunning)
        ? checks.workflowsRunning.value
        : yield* gh.workflowsRunning(repo, pr.headRefOid);
      if (running) continue;
      yield* gh.addLabel(repo, pr.number, labels.trigger);
      yield* gh.removeLabel(repo, pr.number, labels.failed);
      yield* gh.stickyComment(
        repo,
        pr.number,
        "CI on the new head finished with no required check failed. Queued again after the check failure.",
      );
      requeued = true;
    }
    if (requeued) snap = yield* gh.snapshot(repo, labels);
    // So people find the labels in GitHub's picker, not only in the docs.
    for (const spec of RepoConfig.labelSpecs(labels)) {
      if (snap.missingLabels.includes(spec.name)) yield* gh.createLabel(repo, spec);
    }
    const lanes = yield* p.allLanes;
    const us = yield* units(snap.labeled);
    const builders = yield* Builders;
    const summaries = new Map<PrNumber, Lane.PrSummary>();
    for (const [, lane] of lanes) {
      for (const e of lane.entries)
        summaries.set(e.number, yield* builders.summary(e.number, e.summary));
    }
    for (const u of us) {
      for (const pr of u.layers) {
        summaries.set(pr.number, yield* builders.summary(pr.number, PullRequest.summary(pr)));
      }
    }
    const gate = yield* (yield* Billing).gate(snap.private);
    return Option.some({ settings, snap, units: us, lanes, gate, summaries });
  });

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

const comment = (p: Pending, pr: PrNumber, body: string, onFailure: OnFailure = "fail") =>
  p.write({ op: "comment", pr, body, onFailure });

/** Rust's `exit_left`: the PRs that left the queue without MergeLoop merging them. */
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
      if (pr.state === "MERGED") {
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
): Effect.Effect<void, never, GitHub> =>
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
      }).pipe(
        Effect.catch((e) =>
          Effect.as(
            Effect.logWarning("could not say that the PR left the queue", e),
            Option.none<string>(),
          ),
        ),
      );
      if (Option.isSome(said)) comment(p, n, said.value, "drop");
    }
  });

/** Rust's `eject`. */
const ejectAll = (
  p: Pending,
  summaries: Summaries,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  prs: ReadonlyArray<readonly [PrNumber, Option.Option<string>]>,
  why: string,
  reason: string,
) => {
  const labels = RepoConfig.labels(settings);
  const body = `${why}\n\nAdd \`${labels.trigger}\` again to retry.`;
  for (const [n, head] of prs) {
    if (reason !== "checks-failed") p.setLabelHead(n, `retry-checks:${labels.failed}`, "");
    p.write({ op: "removeLabel", pr: n, label: labels.trigger });
    p.write({ op: "addLabel", pr: n, label: labels.failed });
    comment(p, n, body);
    exit(p, summaries, trunk, n, "ejected", why, Option.some(reason), head);
  }
};

/** Rust's `merged`, with `exit_once`. */
const merged = (
  p: Pending,
  summaries: Summaries,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  prs: ReadonlyArray<PrNumber>,
  sha: string,
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    for (const n of prs) {
      if (yield* p.hasLeft(n)) {
        yield* Effect.logInfo("already left the queue", n);
        continue;
      }
      exit(p, summaries, trunk, n, "merged", sha, Option.none(), Option.none());
    }
    const flakes = yield* Flakes;
    for (const n of prs) {
      const note = yield* flakes.notes(n);
      comment(
        p,
        n,
        Option.match(note, {
          onSome: (note) => `Merged as ${sha}.\n\n${note}`,
          onNone: () => `Merged as ${sha}.`,
        }),
      );
    }
    const labels = RepoConfig.labels(settings);
    for (const n of prs) {
      p.write({ op: "removeLabel", pr: n, label: labels.trigger });
      p.write({ op: "removeLabel", pr: n, label: labels.priority });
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

export const tickStep = (
  repo: RepoName,
  p: Pending,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const poll = ms((yield* QueueConfig).poll);
    p.arm(TICK, p.now + poll);
    const found = yield* readRepo(repo, p);
    if (Option.isNone(found)) return "idle" as const;
    const read = found.value;
    // In the Rust a job runs inside its tick, so while one runs no tick starts another: the
    // lanes only sync, as its `sync_while_running` does. Each lane gets one job a round.
    const running = (yield* (yield* QueueStore).runs).length > 0;
    const visited = new Set<string>();
    for (;;) {
      const trunk = trunks(read).find((t) => !visited.has(t));
      if (trunk === undefined) break;
      visited.add(trunk);
      if (running) yield* syncWhileRunning(repo, read, trunk, p);
      else yield* tickLane(repo, read, trunk, p);
      // The lane may have let a retargeted PR go, for the next lane to take.
      read.lanes = yield* p.allLanes;
    }
    return "idle" as const;
  });

/**
 * Rust's `sync_while_running`, for one lane: a running job's entries stay as they are. A merge
 * or a batch that a failed job left is that lane's own tick to see through.
 */
const syncWhileRunning = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  p: Pending,
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const us = unitsInto(read, trunk);
    yield* laneTrunkSha(repo, read, trunk, us);
    const lane = laneFor(read, trunk);
    const run = Option.getOrUndefined(yield* p.run(trunk)) as LaneRun | undefined;
    if (run?.kind === "resume") return;
    if (run === undefined && (Option.isSome(lane.merging) || Option.isSome(lane.batchBranch)))
      return;
    const keep = run === undefined ? [] : Lane.active(lane);
    yield* syncLane(repo, read, trunk, lane, us, keep, p, "retry");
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

const tickLane = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  p: Pending,
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    let us = unitsInto(read, trunk);
    const trunkSha = yield* laneTrunkSha(repo, read, trunk, us);
    let lane = laneFor(read, trunk);
    if (Option.isSome(lane.merging)) {
      const merge = lane.merging.value;
      const resumed = yield* resumeMerge(repo, read, trunk, lane, us, merge, p);
      if (resumed === "pending") return;
      lane = yield* p.loadLane(trunk);
      if (resumed) us = us.filter((u) => u.number !== merge.number);
    }
    lane = yield* syncLane(repo, read, trunk, lane, us, [], p, "fail");
    if (Option.isSome(lane.batchBranch)) {
      return yield* new NotPorted({ feature: "batches", where: "a batch a restart cut short" });
    }
    let next = Lane.active(lane);
    if (next.length === 0) next = Lane.next(lane, read.settings.batch_size);
    const number = next[0];
    if (number === undefined) {
      // The default branch's lane stays, empty, on the dashboard. Another goes once drained.
      if (trunk !== read.snap.defaultBranch && sameLane(lane, Lane.emptyLane)) p.deleteLane(trunk);
      return;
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
    if (isFork(unit))
      return yield* new NotPorted({ feature: "forks", where: `run_job: #${number}` });
    lane = Lane.activate(lane, number);
    p.saveLane(trunk, lane);

    // `run_job`'s setup: the locals its loop keeps.
    const fixAttempts = RepoConfig.fixCiAllowed(read.settings.fix_ci);
    const agent = !(yield* (yield* Prep).takesAgentWork(number, top(unit).headRefOid));
    let job = Job.start(number, fixAttempts);
    if (fixAttempts > 0) {
      let used = 0;
      for (const pr of unit.layers) used += yield* gh.fixesUsed(repo, pr.number);
      job = { ...job, fixes: job.fixes + used };
    }
    const run: JobRun = {
      kind: "job",
      unit: unitRef(unit),
      settings: encodeSettings(read.settings),
      snap: {
        trunkSha,
        defaultBranch: read.snap.defaultBranch,
        mergeMethod: read.snap.mergeMethod,
        mergeMethods: read.snap.mergeMethods,
      },
      job: encodeJob(job),
      heads: [],
      failing: 0,
      unreported: [],
      publishedAt: p.now,
      maySkipRebase: true,
      asIs: false,
      agent,
      jobs: 0,
      waiting: { kind: "none" },
    };
    p.saveRun(trunk, run);
    p.arm(laneKey(trunk), p.now);
  });

/**
 * Rust's `sync_lane`: the lane made to match `us`, each PR joining, waiting, held or leaving
 * with an event and a comment. The entries of `running` stay as they are. Returns the lane as
 * saved. `onFailure` is what a failed comment does: a sync while a job runs only warns.
 */
const syncLane = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  lane0: Lane.Lane,
  us0: ReadonlyArray<Unit>,
  running: ReadonlyArray<PrNumber>,
  p: Pending,
  onFailure: OnFailure,
): Effect.Effect<Lane.Lane, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const settings = read.settings;
    const labels = RepoConfig.labels(settings);
    const gate = read.gate;
    const us = us0.filter((u) => !running.includes(u.number));
    const prep = yield* Prep;
    const review = yield* ReviewGate;

    const candidates: Array<Lane.Candidate> = [];
    for (const unit of us) {
      if (unit.stacked) return yield* new NotPorted({ feature: "stacks", where: "sync_lane" });
      if (isFork(unit)) return yield* new NotPorted({ feature: "forks", where: "sync_lane" });
      const t = top(unit);
      const draft = Option.filter(unitHold(unit), (h) => Hold.innermost(h).kind === "draft");
      let hold: Option.Option<Hold.Hold>;
      if (Option.isSome(gate)) hold = Option.some(gate.value.reason);
      else if (unit.base !== trunk)
        hold = Option.some(noQueue(unit.base, read.snap.defaultBranch, settings));
      else if (Option.isSome(draft)) hold = draft;
      else {
        hold = Lane.isActive(lane0, unit.number)
          ? Option.none()
          : yield* prep.hold(unit.number, t.headRefOid);
        if (Option.isNone(hold)) {
          const heads = unit.layers.map(
            (pr) => [pr.number, pr.headRefOid, pr.unresolvedThreads] as const,
          );
          hold = yield* review.hold(unit.stacked, heads);
        }
        if (Option.isNone(hold)) hold = unitHold(unit);
      }
      const builders = yield* Builders;
      const first = unit.layers[0] ?? t;
      const summary = yield* builders.summary(first.number, PullRequest.summary(first));
      candidates.push({
        number: unit.number,
        priority: unit.layers.some((pr) => PullRequest.hasLabel(pr, labels.priority)),
        hold,
        summary: {
          ...summary,
          fixes: unit.layers.reduce((n, pr) => n + pr.fixCommits, 0),
          fixBudget: RepoConfig.fixCiAllowed(settings.fix_ci),
          stack: [],
        },
        layers: [],
        pin: Option.none(),
        labeled: [],
      });
    }
    // A running job's entries stay as they are.
    for (const e of lane0.entries.filter((e) => running.includes(e.number))) {
      candidates.push({
        number: e.number,
        priority: e.priority,
        hold: Option.none(),
        summary: e.summary,
        layers: e.layers,
        pin: Option.none(),
        labeled: e.labeled,
      });
    }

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
          yield* billing.queued(read.snap.private, []);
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
            left.filter((n) => !queued.has(n)),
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
    for (const [number, body] of comments) {
      for (const n of prsOf(number)) comment(p, n, body, onFailure);
    }
    p.saveLane(trunk, lane);
    return lane;
  });

// Merging: Rust's `merge_method`, `merge_allowed`, `resume_merge`.

const refusesMethod = (rejection: string): boolean =>
  rejection.endsWith("not allowed on this repository");

const mergeMethod = (
  repo: RepoName,
  trunk: string,
  method: string,
  methods: ReadonlyArray<string>,
): Effect.Effect<string, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const rules = yield* (yield* GitHub).branchRules(repo, trunk);
    return Checks.mergeMethod(
      { ...rules, mergeMethods: rules.mergeMethods.filter((m) => methods.includes(m)) },
      method,
    );
  });

/**
 * One answer of `merge_allowed`: a method GitHub refuses is chosen again from the repo as it is
 * now, and the merge asked for once more with it. `pending` waits for `mergeStatus`.
 */
type Merging =
  | { readonly kind: "merged"; readonly sha: string }
  | { readonly kind: "rejected"; readonly reason: string }
  | {
      readonly kind: "pending";
      readonly uuid: string;
      readonly method: string;
      readonly retried: boolean;
    };

const mergeAnswered = (
  repo: RepoName,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  number: PrNumber,
  head: string,
  outcome: PullRequest.MergeOutcome,
  method: string,
  retried: boolean,
): Effect.Effect<Merging, GitHubError, GitHub> =>
  Effect.gen(function* () {
    switch (outcome.kind) {
      case "merged":
        return outcome;
      case "pending":
        return { kind: "pending", uuid: outcome.uuid, method, retried };
      case "rejected": {
        if (retried || !refusesMethod(outcome.reason)) return outcome;
        const gh = yield* GitHub;
        // The merge marked the repo changed, so this reads its settings again.
        const now = yield* gh.snapshot(repo, RepoConfig.labels(settings));
        const again = yield* mergeMethod(repo, trunk, now.mergeMethod, now.mergeMethods);
        if (again === method) return outcome;
        const second = yield* gh.merge(repo, number, head, again);
        return yield* mergeAnswered(repo, trunk, settings, number, head, second, again, true);
      }
    }
  });

/**
 * Rust's `resume_merge`: the merge a failed job left in `lane.merging`. Whether it merged;
 * `pending` while GitHub has yet to finish it, which a `resume` run waits for.
 */
const resumeMerge = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  lane0: Lane.Lane,
  us: ReadonlyArray<Unit>,
  merge: Lane.PendingMerge,
  p: Pending,
): Effect.Effect<boolean | "pending", LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    let lane = lane0;
    const open = us.some(
      (u) =>
        u.number === merge.number &&
        top(u).number === merge.top &&
        top(u).headRefOid === merge.head &&
        unitPrs(u).join() === merge.prs.join() &&
        Option.isNone(unitHold(u)),
    );
    let sha: Option.Option<string> = Option.none();
    if (open) {
      const method = yield* mergeMethod(repo, trunk, read.snap.mergeMethod, read.snap.mergeMethods);
      const first = yield* gh.merge(repo, merge.top, merge.head, method);
      const outcome = yield* mergeAnswered(
        repo,
        trunk,
        read.settings,
        merge.top,
        merge.head,
        first,
        method,
        false,
      );
      if (outcome.kind === "pending") {
        const run: ResumeRun = {
          kind: "resume",
          merge: encodeMerge(merge),
          uuid: outcome.uuid,
          method: outcome.method,
          retried: outcome.retried,
          settings: encodeSettings(read.settings),
        };
        p.saveRun(trunk, run);
        p.arm(laneKey(trunk), p.now + ms(MERGE_STATUS_POLL));
        return "pending";
      }
      if (outcome.kind === "merged") sha = Option.some(outcome.sha);
    } else {
      // A stack can change while the job is down: each recorded layer is confirmed.
      const mergedPrs: Array<PrNumber> = [];
      let topSha: Option.Option<string> = Option.none();
      for (const n of merge.prs) {
        const current = yield* gh.pullRequest(repo, n);
        const prSha = yield* gh.mergedAs(repo, n, current.headRefOid);
        if (Option.isSome(prSha)) {
          if (n === merge.top) topSha = prSha;
          mergedPrs.push(n);
        }
      }
      if (Option.isSome(topSha)) {
        lane = Lane.remove({ ...lane, merging: Option.none() }, merge.number);
        yield* merged(p, read.summaries, trunk, read.settings, mergedPrs, topSha.value);
        p.saveLane(trunk, lane);
        return true;
      }
    }
    lane = { ...lane, merging: Option.none() };
    if (Option.isSome(sha)) {
      lane = Lane.remove(lane, merge.number);
      yield* merged(p, read.summaries, trunk, read.settings, merge.prs, sha.value);
    }
    p.saveLane(trunk, lane);
    return Option.isSome(sha);
  });

// A lane's step: one pass of Rust's `run_job` loop.

type Outcome =
  | { readonly kind: "merged"; readonly sha: string }
  | {
      readonly kind: "ejected";
      readonly reason: Job.EjectReason;
      readonly heads: ReadonlyArray<string>;
    }
  | { readonly kind: "held"; readonly hold: Hold.Hold }
  | { readonly kind: "cancelled" }
  | { readonly kind: "left" }
  | { readonly kind: "restarted"; readonly why: string };

/** What a step of a job works with: the run, decoded, and where it writes. */
interface Ctx {
  readonly repo: RepoName;
  readonly trunk: string;
  readonly p: Pending;
  readonly settings: RepoConfig.RepoSettings;
  run: JobRun;
  job: Job.Job;
  lane: Lane.Lane;
}

/** Each layer's branch head on GitHub, bottom to top: Rust's `Unit::branch_heads`. */
const branchHeads = (
  repo: RepoName,
  layers: ReadonlyArray<{ readonly number: PrNumber }>,
): Effect.Effect<Array<string>, GitHubError, GitHub> =>
  Effect.flatMap(GitHub, (gh) => Effect.forEach(layers, (l) => gh.pullHead(repo, l.number)));

/** The summaries a job's exits keep: its lane's entries, and the PRs as last read. */
const runSummaries = (c: Ctx, now: Option.Option<Unit>): Map<PrNumber, Lane.PrSummary> => {
  const out = new Map<PrNumber, Lane.PrSummary>(c.lane.entries.map((e) => [e.number, e.summary]));
  if (Option.isSome(now)) {
    const label = c.settings.label;
    for (const pr of now.value.layers) {
      if (PullRequest.hasLabel(pr, label)) out.set(pr.number, PullRequest.summary(pr));
    }
  }
  return out;
};

export const laneStep = (
  repo: RepoName,
  trunk: string,
  p: Pending,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const found = yield* p.run(trunk);
    if (Option.isNone(found)) return "idle" as const;
    const run = found.value as LaneRun;
    if (run.kind === "resume") return yield* resumeStep(repo, trunk, run, p);
    const c: Ctx = {
      repo,
      trunk,
      p,
      settings: decodeSettings(run.settings),
      run,
      job: decodeJob(run.job),
      lane: yield* p.loadLane(trunk),
    };
    const w = run.waiting;
    switch (w.kind) {
      case "eject": {
        // Not the PR's fault, so its ejection says what was. The heads as GitHub has them, or
        // the job's own when they cannot be read.
        const heads = yield* branchHeads(repo, run.unit.layers).pipe(
          Effect.catch(() => Effect.succeed(run.unit.layers.map((l) => l.head))),
        );
        return yield* finish(c, Option.none(), {
          kind: "ejected",
          reason: decodeReason(w.reason),
          heads,
        });
      }
      case "sandbox": {
        const q = yield* QueueStore;
        const job = yield* q.job(w.id);
        const record = Option.getOrUndefined(job);
        if (record === undefined) {
          return yield* new QueueFailed({ reason: `the sandbox job ${w.id} was never started` });
        }
        let result: JobResult;
        if (Option.isSome(record.result)) result = record.result.value as JobResult;
        else if (p.now < record.deadline) {
          p.arm(laneKey(trunk), record.deadline);
          return "continue" as const;
        } else result = { kind: "error", reason: "the job timed out", agentUnavailable: null };
        return yield* afterSandbox(c, result);
      }
      case "mergeAsk":
        return yield* mergeAsk(c);
      case "mergeStatus": {
        const phase = c.job.phase;
        if (phase.kind !== "Merging")
          return yield* new QueueFailed({ reason: "a merge outside its phase" });
        const merge = Option.getOrUndefined(c.lane.merging);
        if (merge === undefined)
          return yield* new QueueFailed({ reason: "a merge without its intent" });
        const gh = yield* GitHub;
        const outcome = yield* gh.mergeStatus(repo, merge.top, phase.head, w.uuid);
        const answered = yield* mergeAnswered(
          repo,
          trunk,
          c.settings,
          merge.top,
          phase.head,
          outcome,
          w.method,
          w.retried,
        );
        return yield* mergeOutcome(c, answered);
      }
      case "none":
      case "poll":
        return yield* iterate(c);
    }
  });

/** Saves the run with `changes`, and wakes the lane at `at`. */
const save = (c: Ctx, changes: Partial<JobRun>, at: number): StepResult => {
  c.run = { ...c.run, ...changes, job: encodeJob(c.job) };
  c.p.saveRun(c.trunk, c.run);
  c.p.arm(laneKey(c.trunk), at);
  return "continue";
};

/** The top of Rust's `run_job` loop: the unit as GitHub shows it now, then its phase. */
const iterate = (c: Ctx): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const layers = yield* Effect.forEach(c.run.unit.layers, (l) =>
      gh.pullRequest(c.repo, l.number),
    );
    const now: Unit = {
      number: c.run.unit.number,
      base: c.run.unit.base,
      stacked: c.run.unit.stacked,
      layers,
    };
    if (!unitHasLabel(now, c.settings.label))
      return yield* finish(c, Option.some(now), { kind: "cancelled" });
    if (!now.layers.every(PullRequest.isOpen))
      return yield* finish(c, Option.some(now), { kind: "left" });
    if (now.stacked) return yield* new NotPorted({ feature: "stacks", where: "run_job: reshaped" });
    const base = PullRequest.mergesInto(now.layers[0] ?? top(now));
    if (base !== c.trunk) {
      return yield* finish(c, Option.some(now), {
        kind: "restarted",
        why: `${refs(now)} now targets \`${base}\``,
      });
    }
    if (isFork(now)) return yield* new NotPorted({ feature: "forks", where: "run_job" });

    const phase = c.job.phase;
    switch (phase.kind) {
      case "Rebasing":
        return yield* rebasing(c, now);
      case "AwaitingChecks":
        return yield* awaitingChecks(c, now, phase.base);
      case "Merging":
        return yield* merging(c, now, phase.head);
      case "Fixing":
      case "Rerunning":
      case "Rechecking":
        return yield* new NotPorted({ feature: phaseFeature(phase.kind), where: "run_job" });
    }
  });

const phaseFeature = (kind: "Fixing" | "Rerunning" | "Rechecking"): string => {
  switch (kind) {
    case "Fixing":
      return "fixes";
    case "Rerunning":
      return "reruns";
    case "Rechecking":
      return "rechecks";
  }
};

/** Rust's `merges_as_is`. */
const mergesAsIs = (c: Ctx, unit: Unit): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const pr = top(unit);
    const suspect = Option.exists(c.lane.bisect, (b) => b.suspects.includes(unit.number));
    if (unit.stacked || suspect) return false;
    const gh = yield* GitHub;
    const trunk = yield* gh.branchSha(c.repo, c.trunk);
    if (!(yield* gh.behind(c.repo, trunk, pr.headRefOid))) return false;
    // Rust's `green_and_clean`.
    if (pr.conflicting) return false;
    const rules = yield* gh.branchRules(c.repo, c.trunk);
    if (rules.strict) return false;
    const checks = yield* gh.checks(c.repo, pr.headRefOid);
    return checks.byName.size > 0 && Checks.verdict(checks, rules.checks)[0] === "Passed";
  });

const rebasing = (c: Ctx, now: Unit): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const prs = unitPrs(now);
    const asIs = c.run.maySkipRebase && (yield* mergesAsIs(c, now));
    c.run = { ...c.run, maySkipRebase: false, asIs };
    if (asIs) {
      const base = yield* gh.branchSha(c.repo, c.trunk);
      const heads = yield* branchHeads(c.repo, now.layers);
      c.run = { ...c.run, heads };
      recordAll(c.p, prs, "rebase-skipped", c.trunk);
      for (const n of prs) {
        comment(
          c.p,
          n,
          `Skipping the rebase: this merges cleanly into \`${c.trunk}\`, and its checks passed.`,
        );
      }
      return yield* step(c, Option.some(now), { kind: "Rebased", head: top(now).headRefOid, base });
    }
    recordAll(c.p, prs, "rebasing", `onto ${c.trunk}`);
    for (const n of prs) comment(c.p, n, `Rebasing onto \`${c.trunk}\`.`);
    return yield* startJob(c, now, {
      task: "rebase",
      conflicts: c.run.agent ? "resolve" : "leave",
    });
  });

/** Starts a sandbox job under an id fixed now, once the step commits, and waits for it. */
const startJob = (
  c: Ctx,
  now: Unit,
  task: Task,
): Effect.Effect<StepResult, StoreError, QueueStore | QueueConfig> =>
  Effect.gen(function* () {
    const timeout = ms((yield* QueueConfig).jobTimeout);
    const id = `${c.trunk}/${c.run.unit.number}/${c.p.key}/${c.run.jobs}`;
    const job: SandboxJob = {
      id,
      repo: c.repo.toString(),
      trunk: c.trunk,
      trunkSha: c.run.snap.trunkSha,
      settings: c.run.settings,
      number: now.number,
      base: now.base,
      stacked: now.stacked,
      layers: now.layers.map((pr) => ({
        number: pr.number,
        headRefName: pr.headRefName,
        headRefOid: pr.headRefOid,
      })),
      ...task,
    };
    yield* (yield* QueueStore).startJob({
      id,
      trunk: c.trunk,
      pr: c.run.unit.number,
      spec: job,
      startedAt: c.p.now,
      deadline: c.p.now + timeout,
    });
    c.p.write({ op: "startJob", job });
    return save(c, { jobs: c.run.jobs + 1, waiting: { kind: "sandbox", id } }, c.p.now + timeout);
  });

/** What the Rust's `run_job` does with the event its sandbox call returned. */
const afterSandbox = (c: Ctx, result: JobResult): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    if (result.kind === "error") {
      return yield* new JobFailed({
        reason: result.reason,
        agentUnavailable: result.agentUnavailable,
      });
    }
    const event = result.event;
    const phase = c.job.phase;
    if (phase.kind !== "Rebasing") {
      return yield* new NotPorted({
        feature: phaseFeature(
          phase.kind === "Fixing" || phase.kind === "Rerunning" ? phase.kind : "Rechecking",
        ),
        where: "a sandbox result",
      });
    }
    c.run = { ...c.run, publishedAt: c.p.now };
    // What the rebase judged, before any publish: not the refs as they are now.
    if (event.kind === "RebaseFailed") c.run = { ...c.run, heads: event.heads };
    const layers = c.run.unit.layers;
    if (event.kind === "Rebased") {
      const heads = yield* branchHeads(c.repo, layers);
      c.run = { ...c.run, heads };
      const prs = layers.map((l) => l.number);
      recordAll(c.p, prs, "published", event.head);
      for (const n of prs) comment(c.p, n, `Rebased to ${event.head}. Waiting for checks.`);
    }
    return yield* step(c, Option.none(), event);
  });

/** Rust's `checks_verdict`. */
const checksVerdict = (
  c: Ctx,
  head: string,
  publishedAt: number,
  rechecking: ReadonlyArray<string>,
): Effect.Effect<
  {
    readonly verdict: readonly [Checks.CheckState, ReadonlyArray<string>];
    readonly unreported: ReadonlyArray<string>;
    readonly reruns: ReadonlyArray<number>;
  },
  GitHubError,
  GitHub
> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const required = [...(yield* gh.branchRules(c.repo, c.trunk)).checks];
    const noneRequired = required.length === 0;
    const checks = yield* gh.checks(c.repo, head);
    // A recheck counts only if what failed ran again: CI may skip a commit that changes nothing.
    if (rechecking.length > 0) {
      if (noneRequired) required.push(...checks.byName.keys());
      for (const name of rechecking) if (!required.includes(name)) required.push(name);
    }
    const skipped = rechecking.filter((n) => checks.skipped.has(n));
    let verdict: readonly [Checks.CheckState, ReadonlyArray<string>] = Checks.verdict(
      checks,
      required,
    );
    if (verdict[0] === "Passed" && noneRequired && c.p.now - publishedAt < ms(NO_CHECKS_GRACE)) {
      verdict = ["Pending", []];
    } else if (verdict[0] === "Passed" && skipped.length > 0) {
      verdict = ["Failed", skipped];
    }
    const judged =
      verdict[0] === "Failed"
        ? Option.some(verdict[1])
        : verdict[0] === "Passed"
          ? Option.some(required)
          : Option.none();
    if (Option.isSome(judged)) {
      const running = Option.isSome(checks.workflowsRunning)
        ? checks.workflowsRunning.value
        : yield* gh.workflowsRunning(c.repo, head);
      if (running && Checks.rerunning(yield* gh.checkListing(c.repo, head), judged.value)) {
        verdict = ["Pending", verdict[1]];
      }
    }
    let unreported = Checks.unreported(checks, required);
    // A workflow run queued behind its concurrency group has no check runs yet.
    if (
      unreported.length > 0 &&
      Option.isNone(checks.workflowsRunning) &&
      (yield* gh.workflowsRunning(c.repo, head))
    ) {
      unreported = [];
    }
    const reruns =
      verdict[0] === "Failed"
        ? [
            ...new Set(
              verdict[1].flatMap((n) => Option.toArray(Option.fromNullishOr(checks.reruns.get(n)))),
            ),
          ].sort((a, b) => a - b)
        : [];
    return { verdict, unreported, reruns };
  });

const awaitingChecks = (
  c: Ctx,
  now: Unit,
  base: string,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const prs = unitPrs(now);
    const trunk = yield* gh.branchSha(c.repo, c.trunk);
    // The refs, not `headRefOid`: the PR lags behind our own publish for a few seconds.
    const branch = yield* branchHeads(c.repo, now.layers);
    if (branch.join("\n") !== c.run.heads.join("\n")) {
      recordAll(c.p, prs, "head-moved", "the PR branch was pushed to");
      // The rebase that follows judges the author's head, not the one published.
      const heads = yield* branchHeads(c.repo, now.layers);
      c.run = { ...c.run, heads };
      return yield* step(c, Option.some(now), { kind: "HeadMoved" });
    }
    if (trunk !== base) {
      recordAll(c.p, prs, "base-moved", "the trunk moved outside the queue");
      return yield* step(c, Option.some(now), { kind: "BaseMoved" });
    }
    const heads = c.run.heads;
    // GitHub merges a stack only when every layer's required checks passed.
    let state: Checks.CheckState = "Passed";
    let names: Array<string> = [];
    let reruns: ReadonlyArray<number> = [];
    let failing = c.run.failing;
    const silent: Array<readonly [string, string]> = [];
    const recheck = Lane.recheck(c.lane, now.number);
    for (const [i, head] of heads.entries()) {
      const again = Option.match(
        Option.filter(recheck, ([rechecked]) => rechecked === head),
        { onNone: () => [], onSome: ([, names]) => names },
      );
      const checks = yield* checksVerdict(c, head, c.run.publishedAt, again);
      for (const n of checks.unreported) silent.push([head, n]);
      const [s, ns] = checks.verdict;
      if (s === "Failed") {
        failing = i;
        // Flakes off: no rerun was refused, as none was asked for.
        reruns = checks.reruns;
        state = "Failed";
        names = [...ns];
        break;
      }
      if (s === "Pending") {
        state = "Pending";
        names.push(...ns);
      }
    }
    c.run = { ...c.run, failing };
    // Rust's `Unreported::missing`: each (head, check)'s clock, from no earlier than the publish.
    const clocks = c.run.unreported.filter(([h, n]) =>
      silent.some(([sh, sn]) => sh === h && sn === n),
    );
    const missing: Array<readonly [string, string]> = [];
    for (const [h, n] of silent) {
      let clock = clocks.find(([ch, cn]) => ch === h && cn === n);
      if (clock === undefined) {
        clock = [h, n, c.p.now];
        clocks.push(clock);
      }
      const since = Math.max(clock[2], c.run.publishedAt);
      if (
        c.p.now - since >= ms(Job.CHECKS_MISSING_FOR) &&
        !missing.some(([mh, mn]) => mh === h && mn === n)
      ) {
        missing.push([h, n]);
      }
    }
    c.run = { ...c.run, unreported: clocks };
    const missingOn = (head: string) => missing.some(([h]) => h === head);
    const missingNames = [...new Set(missing.map(([, n]) => n))];
    // Getting ready reads a skipped check as a pass, which a recheck's is not.
    const rechecking = Option.exists(recheck, ([head]) => heads.includes(head));
    if (rechecking) reruns = [];
    switch (state) {
      case "Passed":
        // Flakes off: no rerun to report as passed.
        return yield* step(c, Option.some(now), { kind: "ChecksPassed" });
      case "Failed":
        if (!c.run.agent && reruns.length > 0) {
          return yield* step(c, Option.some(now), {
            kind: "OnHold",
            hold: { kind: "prep_checks", waiting: names },
          });
        }
        if (!c.run.agent && !rechecking && Job.canFix(c.job)) {
          return yield* step(c, Option.some(now), {
            kind: "OnHold",
            hold: { kind: "prep_fixing" },
          });
        }
        if (reruns.length > 0) {
          return yield* step(c, Option.some(now), {
            kind: "ChecksRerunnable",
            failed: names,
            runs: reruns,
          });
        }
        return yield* step(c, Option.some(now), { kind: "ChecksFailed", failed: names });
      case "Pending": {
        if (missing.length > 0) {
          // Checks that never report on a head the PR does not show are not renamed: GitHub did
          // not follow the push. Only a layer missing its checks is asked.
          const behind = now.layers.findIndex(
            (pr, i) => pr.headRefOid !== heads[i] && missingOn(heads[i] ?? ""),
          );
          const pr = now.layers[behind];
          if (pr !== undefined) {
            const published = heads[behind] ?? "";
            const judged = now.layers.map((l, i) =>
              l.number === pr.number ? pr.headRefOid : (heads[i] ?? ""),
            );
            return yield* finish(c, Option.some(now), {
              kind: "ejected",
              reason: {
                kind: "HeadNotFollowed",
                number: pr.number,
                published,
                seen: pr.headRefOid,
              },
              heads: judged,
            });
          }
          // A layer GitHub moved to its published head, but started no pull_request run on.
          for (const [i, layer] of now.layers.entries()) {
            const head = heads[i] ?? "";
            const before = c.run.unit.layers[i]?.head ?? "";
            if (
              before === head ||
              !missingOn(head) ||
              Checks.pullRequestRun(yield* gh.checkListing(c.repo, head)) ||
              !Checks.pullRequestRun(yield* gh.checkListing(c.repo, before))
            ) {
              continue;
            }
            return yield* finish(c, Option.some(now), {
              kind: "ejected",
              reason: {
                kind: "NoRunStarted",
                number: layer.number,
                published: head,
                checks: missingNames,
              },
              heads,
            });
          }
          return yield* step(c, Option.some(now), { kind: "ChecksMissing", names: missingNames });
        }
        if (c.p.now - c.run.publishedAt >= ms(Job.CHECKS_TIMEOUT)) {
          return yield* step(c, Option.some(now), { kind: "ChecksTimedOut", names });
        }
        // The lanes sync on the tick meanwhile: Rust's `SyncWhileRunning`.
        return save(c, { waiting: { kind: "poll" } }, c.p.now + ms(CHECKS_POLL));
      }
    }
  });

const merging = (c: Ctx, now: Unit, head: string): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const reviewed = now.layers.map(
      (pr, i) => [pr.number, c.run.heads[i] ?? "", pr.unresolvedThreads] as const,
    );
    const held = unitHold(now);
    if (Option.isSome(held))
      return yield* step(c, Option.some(now), { kind: "OnHold", hold: held.value });
    const review = yield* (yield* ReviewGate).hold(now.stacked, reviewed);
    if (Option.isSome(review))
      return yield* step(c, Option.some(now), { kind: "OnHold", hold: review.value });
    yield* carryClosingIssues(c, now);
    // Rust's `start_merge`: the intent is saved before GitHub is asked.
    c.lane = {
      ...c.lane,
      merging: Option.some({ number: now.number, prs: unitPrs(now), top: top(now).number, head }),
    };
    c.p.saveLane(c.trunk, c.lane);
    return save(c, { waiting: { kind: "mergeAsk" } }, c.p.now);
  });

/** Rust's `carry_closing_issues`: never holds up the merge. */
const carryClosingIssues = (c: Ctx, now: Unit): Effect.Effect<void, never, GitHub> =>
  Effect.gen(function* () {
    if (c.trunk !== c.run.snap.defaultBranch) return;
    const gh = yield* GitHub;
    for (const [i, pr] of now.layers.entries()) {
      const tested = c.run.heads[i];
      if (tested === undefined) break;
      yield* Effect.gen(function* () {
        const messages = yield* gh.commitMessages(c.repo, pr.number);
        if ((yield* gh.pullHead(c.repo, pr.number)) !== tested) return;
        const body = yield* gh.prBody(c.repo, pr.number);
        const closing = Closing.bodyClosingCommitIssues(body, messages, c.repo.toString());
        if (Option.isSome(closing))
          c.p.write({ op: "setBody", pr: pr.number, body: closing.value });
      }).pipe(
        Effect.catch((e) => Effect.logWarning("could not name the issues its commits close", e)),
      );
    }
  });

const mergeAsk = (c: Ctx): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const phase = c.job.phase;
    const merge = Option.getOrUndefined(c.lane.merging);
    if (phase.kind !== "Merging" || merge === undefined) {
      return yield* new QueueFailed({ reason: "a merge without its intent" });
    }
    const gh = yield* GitHub;
    const method = yield* mergeMethod(
      c.repo,
      c.trunk,
      c.run.snap.mergeMethod,
      c.run.snap.mergeMethods,
    );
    const first = yield* gh.merge(c.repo, merge.top, phase.head, method);
    const answered = yield* mergeAnswered(
      c.repo,
      c.trunk,
      c.settings,
      merge.top,
      phase.head,
      first,
      method,
      false,
    );
    return yield* mergeOutcome(c, answered);
  });

const mergeOutcome = (c: Ctx, answered: Merging): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    switch (answered.kind) {
      case "merged":
        return yield* finish(c, Option.none(), { kind: "merged", sha: answered.sha });
      case "pending":
        return save(
          c,
          {
            waiting: {
              kind: "mergeStatus",
              uuid: answered.uuid,
              method: answered.method,
              retried: answered.retried,
            },
          },
          c.p.now + ms(MERGE_STATUS_POLL),
        );
      case "rejected": {
        const r = answered.reason;
        const prs = c.run.unit.layers.map((l) => l.number);
        c.lane = { ...c.lane, merging: Option.none() };
        c.p.saveLane(c.trunk, c.lane);
        const asIs = c.run.asIs;
        c.run = { ...c.run, asIs: false };
        // What GitHub refused was the head the rebase skipped.
        if (asIs) {
          recordAll(c.p, prs, "base-moved", r);
          return yield* step(c, Option.none(), { kind: "BaseMoved" });
        }
        // A second run of the head's workflows, not listed when its checks passed, makes GitHub
        // expect them again: it waits for it.
        if (yield* checksRunning(c)) {
          recordAll(c.p, prs, "checks-restarted", r);
          return yield* step(c, Option.none(), { kind: "ChecksRestarted" }, ms(CHECKS_POLL));
        }
        return yield* step(c, Option.none(), { kind: "MergeRejected", reason: r });
      }
    }
  });

/** Rust's `checks_running`. */
const checksRunning = (c: Ctx): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const required = (yield* gh.branchRules(c.repo, c.trunk)).checks;
    for (const head of c.run.heads) {
      if (Checks.rerunning(yield* gh.checkListing(c.repo, head), required)) return true;
    }
    return false;
  });

/**
 * `job.step(event)`, and what the Rust's loop does with the transition. `after` is how long the
 * next pass waits: none, as the Rust loops on at once, but for a wait the Rust made before.
 */
const step = (
  c: Ctx,
  now: Option.Option<Unit>,
  event: Job.Event,
  after = 0,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const t = Job.step(c.job, event);
    switch (t.kind) {
      case "Continue": {
        const phase = t.job.phase.kind;
        if (phase === "Fixing" || phase === "Rerunning" || phase === "Rechecking") {
          return yield* new NotPorted({
            feature: phaseFeature(phase),
            where: `run_job, after ${event.kind}`,
          });
        }
        c.job = t.job;
        return save(c, { waiting: { kind: "none" } }, c.p.now + after);
      }
      case "Merged":
        return yield* new QueueFailed({ reason: "merges return above" });
      case "Ejected": {
        if (t.reason.kind === "ChecksFailed") {
          const failed = RepoConfig.labels(c.settings).failed;
          const layers = Option.match(now, {
            onSome: (u) => u.layers.map((pr) => pr.number),
            onNone: () => c.run.unit.layers.map((l) => l.number),
          });
          for (const [i, n] of layers.entries()) {
            const head = c.run.heads[i];
            if (head !== undefined) c.p.setLabelHead(n, `retry-checks:${failed}`, head);
          }
        }
        return yield* finish(c, now, { kind: "ejected", reason: t.reason, heads: c.run.heads });
      }
      case "Held":
        return yield* finish(c, now, { kind: "held", hold: t.hold });
    }
  });

/** Rust's `finish`, then the end of `tick_lane`: the job's run ends, and the tick goes on. */
const finish = (
  c: Ctx,
  now: Option.Option<Unit>,
  outcome: Outcome,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const { p, trunk, repo, settings } = c;
    const number = c.run.unit.number;
    const prs = c.run.unit.layers.map((l) => l.number);
    const summaries = runSummaries(c, now);
    let lane: Lane.Lane = { ...c.lane, merging: Option.none() };
    switch (outcome.kind) {
      case "merged":
        lane = Lane.remove(lane, number);
        yield* merged(p, summaries, trunk, settings, prs, outcome.sha);
        break;
      case "ejected": {
        if (Job.judgedChecks(outcome.reason)) yield* keepCheckListings(c, prs, outcome.heads);
        lane = Lane.eject(lane, number);
        const judged = prs.map((n, i) => [n, Option.fromNullishOr(outcome.heads[i])] as const);
        ejectAll(
          p,
          summaries,
          trunk,
          settings,
          judged,
          `Ejected: ${Job.display(outcome.reason)}.`,
          Job.reasonKind(outcome.reason),
        );
        break;
      }
      case "held":
        lane = Lane.hold(lane, number, outcome.hold);
        recordAll(p, prs, "held", Hold.display(outcome.hold));
        for (const n of prs) comment(p, n, onHold(outcome.hold));
        break;
      case "cancelled": {
        // A person took the label off: take it off the rest, or the next read would queue them.
        for (const n of prs) p.write({ op: "removeLabel", pr: n, label: settings.label });
        lane = Lane.remove(lane, number);
        for (const n of prs)
          exit(
            p,
            summaries,
            trunk,
            n,
            "cancelled",
            "the label was removed",
            Option.none(),
            Option.none(),
          );
        yield* commentLeft(repo, p, settings.label, prs, prs);
        break;
      }
      case "left": {
        lane = Lane.remove(lane, number);
        const left = yield* exitLeft(repo, p, summaries, trunk, prs);
        yield* commentLeft(repo, p, settings.label, left);
        break;
      }
      case "restarted":
        lane = Lane.stop(lane);
        recordAll(p, prs, "restarted", outcome.why);
        break;
    }
    p.saveLane(trunk, lane);
    p.deleteRun(trunk);
    p.clearFailing(trunk, number);
    // Rust's `Ran::Job`: the lane may have a next PR, which the next tick starts at once.
    p.arm(TICK, p.now);
    return "finished" as const;
  });

/** Rust's `keep_check_listings`: a failed read does not stop the ejection. */
const keepCheckListings = (
  c: Ctx,
  prs: ReadonlyArray<PrNumber>,
  heads: ReadonlyArray<string>,
): Effect.Effect<void, never, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    for (const [i, n] of prs.entries()) {
      const head = heads[i];
      if (head === undefined) break;
      yield* gh.checkListing(c.repo, head).pipe(
        Effect.map((listing) =>
          c.p.record(n, "checks-read", `${head}: ${Checks.displayCheckListing(listing)}`),
        ),
        Effect.catch((e) => Effect.logWarning("could not keep the check listing", e)),
      );
    }
  });

/** A `resume` run: the pending merge of `resume_merge`, polled until GitHub finishes it. */
const resumeStep = (
  repo: RepoName,
  trunk: string,
  run: ResumeRun,
  p: Pending,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const settings = decodeSettings(run.settings);
    const merge = decodeMerge(run.merge);
    const outcome = yield* gh.mergeStatus(repo, merge.top, merge.head, run.uuid);
    const answered = yield* mergeAnswered(
      repo,
      trunk,
      settings,
      merge.top,
      merge.head,
      outcome,
      run.method,
      run.retried,
    );
    if (answered.kind === "pending") {
      p.saveRun(trunk, {
        ...run,
        uuid: answered.uuid,
        method: answered.method,
        retried: answered.retried,
      });
      p.arm(laneKey(trunk), p.now + ms(MERGE_STATUS_POLL));
      return "continue" as const;
    }
    let lane: Lane.Lane = { ...(yield* p.loadLane(trunk)), merging: Option.none() };
    if (answered.kind === "merged") {
      const summaries = new Map(lane.entries.map((e) => [e.number, e.summary] as const));
      lane = Lane.remove(lane, merge.number);
      yield* merged(p, summaries, trunk, settings, merge.prs, answered.sha);
    }
    p.saveLane(trunk, lane);
    p.deleteRun(trunk);
    p.arm(TICK, p.now);
    return "finished" as const;
  });

/**
 * What a failed lane step leaves, as the Rust's `tick_lane` does with a failed job: within
 * `JOB_ERRORS_FOR` of its first failure the run goes, and the next tick runs the job again from
 * its start, as the Rust's does; past it, the PR is ejected for what failed. Whether the failure
 * stands as the step's.
 */
export const laneFailed = (
  trunk: string,
  error: LoopError,
  p: Pending,
): Effect.Effect<boolean, StoreError, QueueStore | RepoStore | QueueConfig> =>
  Effect.gen(function* () {
    const found = yield* p.run(trunk);
    const poll = ms((yield* QueueConfig).poll);
    if (Option.isNone(found)) return true;
    const run = found.value as LaneRun;
    if (run.kind === "resume") {
      // The lane's tick sees the merge through again, as Rust's `resume_merge`.
      p.deleteRun(trunk);
      p.arm(TICK, p.now + poll);
      return true;
    }
    const since = yield* (yield* QueueStore).failing(trunk, run.unit.number, p.now);
    if (p.now - since < ms(JOB_ERRORS_FOR)) {
      p.deleteRun(trunk);
      p.arm(TICK, p.now + poll);
      return true;
    }
    const reason: Job.EjectReason =
      error._tag === "JobFailed" && error.agentUnavailable !== null
        ? { kind: "AgentUnavailable", reason: error.agentUnavailable }
        : { kind: "RebaseFailed", reason: describe(error) };
    p.saveRun(trunk, { ...run, waiting: { kind: "eject", reason: encodeReason(reason) } });
    p.arm(laneKey(trunk), p.now);
    return false;
  });

/**
 * What an entry point's wakeup does: a webhook's runs the tick now, and has a job waiting for its
 * checks read them now, as the Rust's `Wakers` cut both waits short; a job result's wakes the
 * lane that waits for it.
 */
export const wakeStep = (
  p: Pending,
  webhook: boolean,
): Effect.Effect<StepResult, StoreError, QueueStore> =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    if (webhook) p.arm(TICK, p.now);
    for (const trunk of yield* q.runs) {
      const run = Option.getOrUndefined(yield* p.run(trunk)) as LaneRun | undefined;
      if (run?.kind !== "job") continue;
      const w = run.waiting;
      if (webhook && w.kind === "poll") p.arm(laneKey(trunk), p.now);
      if (
        w.kind === "sandbox" &&
        Option.exists(yield* q.job(w.id), (j) => Option.isSome(j.result))
      ) {
        p.arm(laneKey(trunk), p.now);
      }
    }
    return "idle" as const;
  });
