// Getting a PR ready before it takes the lane, the Rust's `prep.rs`: its conflict resolved, its
// checks green, its failures fixed, each on its own, so that no PR holds up another. A tick reads
// where a PR is from GitHub and asks for what it needs (`hold`); what this cannot settle goes on to
// the lane, which ejects as it does for any PR. A stack gets ready as one, and its fix goes on the
// layer that failed. A fork goes straight to the lane: no agent runs on it.
//
// Unlike the Rust, on purpose: its claim on a PR (`running`, `wanted`) lived in memory, and a
// restart aborted the job with it, as the job ran in the same process. Here a job runs in the job
// runner and outlives the queue's object, so the claim is the job's own row, under one key for the
// repo (`PREP_KEY`), as the Rust's claim was by PR whatever its trunk: a PR is held while its row is
// there. What else it knows of a PR's head (`prep_marks`) is kept in the store too, written with the
// step that decides it: the object may sleep between any two ticks, and a mark lost would cost a
// job again, or send a PR back and forth between the lane and getting ready.
import { type Hold, Job, Lane, type PrNumber, RepoConfig, type RepoName } from "@mergeloop/core";
import {
  Checks,
  GitHub,
  type GitHubError,
  type GitHubFailed,
  type GitHubNotFound,
  type GitHubRateLimited,
  PullRequest,
} from "@mergeloop/github";
import {
  PREP_JOBS,
  type PrepMark,
  type PrepMarkKind,
  QueueStore,
  type RepoStore,
  type StoreError,
} from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Flakes from "./Flakes.ts";
import { META, metaNumber } from "./Meta.ts";
import { type JobContext, type JobResult, Sandbox, type SandboxJob, type Task } from "./Sandbox.ts";
import { type Analytics, type NotPorted, Prep, QueueConfig } from "./Seams.ts";
import { Pending } from "./Step.ts";

/** The unit getting ready: the Rust's `Unit`, as much of it as this reads. */
export interface PrepUnit {
  readonly number: PrNumber;
  readonly base: string;
  readonly stacked: boolean;
  readonly layers: ReadonlyArray<PullRequest.PullRequest>;
}

/** What a job off the lane does: the Rust's `Work`. `layer`: the lowest layer that failed. */
export type Work =
  | { readonly kind: "rebase" }
  /** GitHub Actions runs the failed jobs of the workflow runs `runs` again, once. */
  | {
      readonly kind: "rerun";
      readonly layer: number;
      readonly failed: ReadonlyArray<string>;
      readonly runs: ReadonlyArray<number>;
      /** Its PR's notes show a run of it asked on that head already: GitHub's doubt is running. */
      readonly again?: boolean;
    }
  | { readonly kind: "fix"; readonly layer: number; readonly failed: ReadonlyArray<string> };

/**
 * A job asked for, as its row keeps it: the trunk it was asked on, what it holds the PR for, what
 * it does, and the unit it was asked on: stacked or not, its layers and their heads.
 */
export interface Asked {
  readonly trunk: string;
  readonly hold: Hold.Hold;
  readonly work: Work;
  readonly stacked: boolean;
  readonly layers: ReadonlyArray<PrNumber>;
  readonly heads: ReadonlyArray<string>;
}

/** What getting ready holds and knows, read once for a lane's sync. */
export interface PrepRead {
  /**
   * The job each PR is held for, asked or running, whatever its trunk: under the unit's number and
   * each of the layers it was asked on, so a layer moved to another unit is still held by it.
   */
  readonly held: ReadonlyMap<PrNumber, Asked>;
  readonly marks: ReadonlyMap<PrNumber, ReadonlyMap<PrepMarkKind, PrepMark>>;
}

/** What the tick asks of getting ready, for one unit. */
export interface PrepAsk {
  readonly repo: RepoName;
  readonly trunk: string;
  readonly unit: PrepUnit;
  readonly settings: RepoConfig.RepoSettings;
  /** The step: what it asks for commits with it. */
  readonly p: Pending;
  /** What getting ready holds and knows, as the sync read it. */
  readonly read: PrepRead;
  /** The head the lane's agent gave up on, if it did: it earns no second fix here. */
  readonly gaveUp: Option.Option<{
    readonly heads: ReadonlyArray<string>;
    readonly layer: number;
  }>;
}

/** The key every job off the lane is kept under: one PR has at most one, whatever its trunk. */
export const PREP_KEY = PREP_JOBS;

/** How long a PR whose agent could not run waits before the agent tries again. */
export const AGENT_RETRY = Duration.minutes(10);

const ms = Duration.toMillis;

/** What a stored row of a job off the lane asked for. */
export const askedOf = (spec: unknown): Asked | undefined => {
  const a = (spec as { asked?: Asked } | null)?.asked;
  return a === undefined ? undefined : a;
};

/** What getting ready holds and knows, as the store has it. */
export const read = (p: Pending): Effect.Effect<PrepRead, StoreError, QueueStore> =>
  Effect.gen(function* () {
    const held = new Map<PrNumber, Asked>();
    for (const row of yield* (yield* QueueStore).jobsUnder(PREP_KEY)) {
      const asked = askedOf(row.spec);
      if (asked === undefined) continue;
      // A rerun holds its failing layer's PR alone: GitHub runs that commit's jobs, whatever the
      // stack. A job holds every layer it may push to.
      const by = isRerun(row.spec)
        ? [(asked.layers[row.spec.rerun.layer] ?? row.pr) as PrNumber]
        : [row.pr as PrNumber, ...(asked.layers ?? [])];
      for (const n of by) if (!held.has(n)) held.set(n, asked);
    }
    return { held, marks: yield* p.prepMarks() };
  });

/** PR `n`'s mark of `kind`, if it is of `head`. */
const markAt = (r: PrepRead, n: PrNumber, kind: PrepMarkKind, head: string) =>
  Option.filter(Option.fromNullishOr(r.marks.get(n)?.get(kind)), (m) => m.head === head);

const mark = (p: Pending, pr: PrNumber, kind: PrepMarkKind, head: string, why?: string) =>
  p.setPrepMark({ pr, kind, head, at: p.now, why: Option.fromNullishOr(why) });

/** Why the agent could not run the job of `head`, until it tries again. */
const agentUnavailable = (ask: PrepAsk, n: PrNumber, head: string): Option.Option<string> => {
  const { p, read } = ask;
  const u = read.marks.get(n)?.get("unavailable");
  if (u === undefined) return Option.none();
  if (u.head === head && p.now - u.at < ms(AGENT_RETRY)) return u.why;
  p.dropPrepMark(n, "unavailable");
  return Option.none();
};

/** Whether the lane found a conflict on `head`, which it asks only once: forgotten with the step. */
const takeConflict = (ask: PrepAsk, n: PrNumber, head: string): boolean => {
  const c = ask.read.marks.get(n)?.get("conflict");
  if (c === undefined) return false;
  ask.p.dropPrepMark(n, "conflict");
  return c.head === head;
};

/** How long the PR's checks have held its `head`. */
const waited = (ask: PrepAsk, n: PrNumber, head: string): number => {
  const s = markAt(ask.read, n, "since", head);
  if (Option.isNone(s)) {
    mark(ask.p, n, "since", head);
    return 0;
  }
  return ask.p.now - s.value.at;
};

/** Asks for `work`, holding the PR for `hold`: its row, committed with the step. */
const want = (ask: PrepAsk, hold: Hold.Hold, work: Work): Hold.Hold => {
  const { p, trunk, unit } = ask;
  const id = `${PREP_KEY}/${unit.number}/${p.now}`;
  // No deadline until it starts: the step that starts it sets one.
  p.addJob({
    id,
    trunk: PREP_KEY,
    pr: unit.number,
    spec: {
      asked: {
        trunk,
        hold,
        work,
        stacked: unit.stacked,
        layers: unit.layers.map((l) => l.number),
        heads: unit.layers.map((l) => l.headRefOid),
      },
    },
    startedAt: p.now,
    deadline: Number.MAX_SAFE_INTEGER,
  });
  return hold;
};

/**
 * The Rust's `prep::hold`: why `unit` waits off the lane, asking for what it needs. `None`: it goes
 * on to the review. Never for a fork, which goes straight to the lane.
 */
export const hold = (
  ask: PrepAsk,
): Effect.Effect<
  Option.Option<Hold.Hold>,
  GitHubError | NotPorted | StoreError,
  GitHub | QueueStore
> =>
  Effect.gen(function* () {
    const { unit, repo, trunk, settings } = ask;
    const top = unit.layers[unit.layers.length - 1];
    if (top === undefined) return Option.none();
    if (!unit.stacked && top.isCrossRepository) return Option.none();
    const head = top.headRefOid;
    const n = unit.number;
    const held = [n, ...unit.layers.map((l) => l.number)]
      .map((m) => ask.read.held.get(m))
      .find((a) => a !== undefined);
    if (held !== undefined) return Option.some(held.hold);
    const unavailable = agentUnavailable(ask, n, head);
    if (Option.isSome(unavailable))
      return Option.some({ kind: "agent_unavailable", reason: unavailable.value } as const);
    if (Option.isSome(markAt(ask.read, n, "left", head))) return Option.none();
    if (takeConflict(ask, n, head) || unit.layers.some((pr) => pr.conflicting))
      return Option.some(want(ask, { kind: "prep_rebasing" }, { kind: "rebase" }));
    const gh = yield* GitHub;
    const required = [...(yield* gh.branchRules(repo, trunk)).checks];
    // Bottom to top: a fix moves the layers above it.
    const waiting: Array<string> = [];
    for (const [layer, pr] of unit.layers.entries()) {
      const sha = pr.headRefOid;
      const checks = yield* gh.checks(repo, sha);
      const [state, names] = Checks.verdict(checks, required);
      if (state === "Passed") {
        // The Rust's `report_rerun_passed`: jobs that ran again on it passed, so were likely flaky.
        const passed = yield* Flakes.reportPassed(
          ask.p,
          unit.layers.map((l) => l.number),
          sha,
        );
        if (Option.isSome(passed))
          recordAll(ask.p, passed.value.prs, "rerun-passed", passed.value.each);
      }
      if (state === "Failed") {
        // Its failed jobs run again first, once, unless GitHub ran none again for this layer's PR
        // on this head.
        const runs = [
          ...new Set(
            names.flatMap((name) => Option.toArray(Option.fromNullishOr(checks.reruns.get(name)))),
          ),
        ].sort((a, b) => a - b);
        if (runs.length > 0 && !(yield* Flakes.rerunRefused(ask.p, pr.number, sha))) {
          const again = yield* Flakes.ranAgainOn(ask.p, pr.number, sha);
          return Option.some(
            want(
              ask,
              { kind: "prep_checks", waiting: names },
              { kind: "rerun", layer, failed: names, runs, ...(again ? { again } : {}) },
            ),
          );
        }
        // The agent gave up on these very heads: the lane's re-check is owed, not a fix.
        const heads = unit.layers.map((l) => l.headRefOid);
        if (
          Option.exists(
            ask.gaveUp,
            (g) => g.layer === layer && g.heads.join("\n") === heads.join("\n"),
          )
        )
          return Option.none();
        let used = 0;
        for (const l of unit.layers) used += yield* gh.fixesUsed(repo, l.number);
        return used < RepoConfig.fixCiAllowed(settings.fix_ci)
          ? Option.some(want(ask, { kind: "prep_fixing" }, { kind: "fix", layer, failed: names }))
          : Option.none();
      }
      if (state === "Pending") {
        // A check that never reports, or never ends, is the lane's to eject.
        const silent = !names.some((name) => checks.byName.get(name) === "Pending");
        const running = Option.isSome(checks.workflowsRunning)
          ? checks.workflowsRunning.value
          : silent && (yield* gh.workflowsRunning(repo, sha));
        if ((!silent || running) && waited(ask, n, head) < ms(Job.CHECKS_TIMEOUT))
          waiting.push(...names);
      }
    }
    const named = [...new Set(waiting)].toSorted();
    return named.length === 0
      ? Option.none()
      : Option.some({ kind: "prep_checks", waiting: named });
  });

/**
 * Where the tick's read queues a PR: its unit, the unit's trunk, and whether the read is behind
 * for it.
 */
export interface Queued {
  readonly unit: PrepUnit;
  readonly trunk: string;
  /**
   * Its stack's listing does not list it yet, so its unit is the PR alone (`RepoRead.behind`): in
   * no lane, whatever entry of its number the lane holds.
   */
  readonly behind: boolean;
}

/**
 * The rerun rows a tick worked, and the trunks whose lanes it synced and whose rerun rows its
 * pass then visited to the last, across its passes.
 */
export interface RerunTick {
  readonly worked: Set<string>;
  readonly synced: Set<string>;
}

/** What a step of the jobs beside the lane reads of the tick: the Rust's `Wanted`, for a trunk. */
export interface Beside {
  readonly repo: RepoName;
  readonly trunk: string;
  /** Whether this tick synced the trunk's lane: a rerun row is worked only after its sync. */
  readonly synced: boolean;
  /**
   * The units queued into the trunk, as the tick read them, that are in its lane once its sync
   * committed: one the sync ejected or let go is gone, its job with it.
   */
  readonly units: ReadonlyArray<PrepUnit>;
  /**
   * The entries of the lane as committed, by number, each with its PRs as committed: the units in
   * it, the ones left for later too. A stack's entry held for another lane has only the layers no
   * other lane holds.
   */
  readonly entries: ReadonlyMap<PrNumber, ReadonlySet<PrNumber>>;
  /** Those it holds for getting ready: the units a rerun may ask for. */
  readonly gettingReady: ReadonlySet<PrNumber>;
  readonly settings: RepoConfig.RepoSettings;
  /**
   * Whether billing's gate holds the workspace, or billing cannot check it, as the lane holds its
   * PRs: nothing new starts, and what ended is still taken.
   */
  readonly gated: boolean;
  /**
   * The units the tick's read left for a later tick (a label write GitHub refused, a merge still
   * settling): still in the lane, not in `units`. Their jobs' rows wait as they are, neither
   * worked nor taken for left.
   */
  readonly deferred: ReadonlySet<PrNumber>;
  /**
   * Each PR of a unit the tick read queued into a trunk with a queue, a unit it left for later
   * among them, and a PR whose stack's listing does not list it yet, as a unit of its own, with its
   * unit and that trunk: where a rerun's PR is now. Every unit of the read with the PR, read once
   * for the tick: taken in, then left, then behind. A PR retargeted onto a branch with no queue,
   * unlabelled, closed or merged is in none.
   */
  readonly queued: ReadonlyMap<PrNumber, ReadonlyArray<Queued>>;
  /** What the tick's passes share: each rerun row is worked once a tick (`rerunStep`). */
  readonly tick: RerunTick;
  /**
   * After every trunk's pass: works only the rerun rows no lane held, its other fields those of the
   * default branch's lane.
   */
  readonly rest?: true;
  /** What each job names of the repo and its trunk, as the lane's jobs do, but the trunk's head. */
  readonly context: Omit<JobContext, "number" | "base" | "stacked" | "layers" | "trunkSha">;
  /** The trunk's head each job is asked onto, read once a job is to be asked. */
  readonly trunkSha: Effect.Effect<string, GitHubError, GitHub>;
  /** The repo's node id: the first part of each job's id. */
  readonly repoId: string;
  /** The tick's key, and when it runs. */
  readonly key: string;
  readonly now: number;
  /** The trunks the tick visits, the default branch first: whose beside ends what no other's does. */
  readonly trunks: ReadonlyArray<string>;
}

/** A job beside the lane, as its row keeps it once asked of the sandbox: what it was asked for. */
type Started = SandboxJob & { readonly asked: Asked };

const isStarted = (spec: unknown): spec is Started =>
  typeof (spec as { task?: unknown } | null)?.task === "string";

/**
 * A job beside the lane asked to stop, as its row keeps it once its PR left: in the job's place,
 * it holds the PR until the sandbox took the stop, at most to the job's deadline.
 */
type Stopping = { readonly stopping: string; readonly asked: Asked };

/** The id of the row a stop of job `id` keeps in the job's place. */
export const stoppingOf = (id: string): string => `${id}/stopping`;

const isStopping = (spec: unknown): spec is Stopping =>
  typeof (spec as { stopping?: unknown } | null)?.stopping === "string";

/**
 * A rerun beside the lane, as its row keeps it: GitHub Actions asked, or to be asked, to run the
 * failed jobs of `runs` again on the failing layer's `head`. Its row is written before GitHub is
 * asked, and holds the PR until GitHub shows the runs going, at most `RERUN_STARTS_WITHIN` from
 * then. `answered`: GitHub took the ask.
 */
type Rerun = {
  readonly rerun: {
    readonly head: string;
    readonly layer: number;
    readonly failed: ReadonlyArray<string>;
    readonly runs: ReadonlyArray<number>;
    readonly answered: boolean;
    /** An ask of it reached GitHub and failed: refused at its deadline, where one never asked is not. */
    readonly askFailed?: boolean;
  };
  readonly asked: Asked;
};

const isRerun = (spec: unknown): spec is Rerun =>
  typeof (spec as { rerun?: unknown } | null)?.rerun === "object";

/** A GitHub call of a rerun: its failure, GitHub's limit aside, is tried again at the next pass. */
const tried = <A>(
  e: Effect.Effect<A, GitHubError, GitHub>,
): Effect.Effect<Result.Result<A, GitHubFailed | GitHubNotFound>, GitHubRateLimited, GitHub> =>
  Effect.catch(Effect.map(e, Result.succeed), (err) =>
    err._tag === "GitHubRateLimited" ? Effect.fail(err) : Effect.succeed(Result.fail(err)),
  );

/**
 * What GitHub answered a rerun's ask, with the failed jobs of each run it started. `failed` is a
 * request of GitHub that failed; `unread`, the read before any request failed, so nothing was
 * asked; `none`, no run of it still to run again, so nothing was asked either.
 */
type RerunAnswer = { readonly jobs: ReadonlyArray<Checks.FailedJob> } & (
  | { readonly kind: "started" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "failed"; readonly error: GitHubFailed | GitHubNotFound }
  | { readonly kind: "unread"; readonly error: GitHubFailed | GitHubNotFound }
  | { readonly kind: "none" }
);

/**
 * The Rust's `rerun_failed`, as getting ready asks it: the failed jobs of each run again, on the
 * head the hold judged. Asked again (`first` false: a pass cut after the ask, or one whose call
 * failed), only the runs GitHub still lists are asked, and GitHub's doubt reads as running; on a
 * first ask, its doubt is a refusal.
 */
const askRerun = (
  b: Beside,
  r: Rerun["rerun"],
  first: boolean,
): Effect.Effect<RerunAnswer, GitHubRateLimited, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    let runs = r.runs;
    if (!first) {
      const listed = yield* tried(gh.checks(b.repo, r.head));
      if (Result.isFailure(listed)) return { kind: "unread", error: listed.failure, jobs: [] };
      const still = new Set(listed.success.reruns.values());
      runs = runs.filter((run) => still.has(run));
      if (runs.length === 0) return { kind: "none", jobs: [] };
    }
    const jobs: Array<Checks.FailedJob> = [];
    for (const run of runs) {
      // What failed, read before the run's latest attempt is the next one: a report only.
      const failed = yield* Effect.catch(gh.failedJobs(b.repo, run, r.failed), (e) =>
        e._tag === "GitHubRateLimited"
          ? Effect.fail(e)
          : Effect.as(Effect.logWarning("reading failed jobs", e), []),
      );
      const outcome = yield* tried(gh.rerunFailedJobs(b.repo, r.head, run));
      if (Result.isFailure(outcome)) return { kind: "failed", error: outcome.failure, jobs };
      const answer = outcome.success;
      if (answer.kind === "refused" || (answer.kind === "inDoubt" && first))
        return { kind: "refused", reason: answer.reason, jobs: [] };
      jobs.push(...failed);
    }
    return { kind: "started", jobs };
  });

const neverStarted = () =>
  `GitHub did not start the failed jobs again within ${Duration.toMinutes(Flakes.RERUN_STARTS_WITHIN)} minutes`;

/** Asks the sandbox to stop job `id`: whether it took the ask. */
const stop = (id: string) =>
  Effect.flatMap(Sandbox, (sandbox) =>
    sandbox.stop === undefined ? Effect.as(sandbox.cancel(id), true) : sandbox.stop(id),
  );

const recordAll = (p: Pending, prs: ReadonlyArray<PrNumber>, kind: string, message: string) => {
  for (const n of prs) p.record(n, kind, message);
};

/**
 * The Rust's `still_queued`: the unit is queued into the trunk as it was asked, its layers the
 * same, each branch where it was. Read from the branches, not the PR, whose API may lag a push.
 */
const stillQueued = (b: Beside, unit: PrepUnit, heads: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (unit.layers.length !== heads.length) return false;
    const gh = yield* GitHub;
    for (const [i, l] of unit.layers.entries()) {
      // A branch that is gone is not at the head it was asked on.
      const now = yield* gh
        .branchSha(b.repo, l.headRefName)
        .pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(undefined)));
      if (now !== heads[i]) return false;
    }
    return true;
  });

/**
 * The Rust's `fixable` and `reshaped`, as its `still_queued` reads them before a job beside the
 * lane moves anything: the unit's PRs, read `now` (`undefined` for one GitHub no longer has), are
 * still queued into `trunk` as it was asked. Each layer open, from no fork, with the trigger label,
 * as the lane reads a unit's; the bottom based on the trunk and each layer above on the head branch
 * of the layer below; a stack the same stack, its layers `stackLayers` as read now; a PR that was
 * not stacked still not stacked. The queue checks a job's unit by it, and the requester its PRs.
 */
export const stillAsAsked = (
  asked: {
    readonly number: PrNumber;
    readonly stacked: boolean;
    readonly layers: ReadonlyArray<{ readonly number: PrNumber }>;
  },
  now: ReadonlyArray<PullRequest.PullRequest | undefined>,
  trunk: string,
  label: string,
  stackLayers: ReadonlyArray<PrNumber> | undefined,
): boolean => {
  if (now.length !== asked.layers.length) return false;
  const stack = asked.stacked ? asked.number : undefined;
  for (const [i, pr] of now.entries()) {
    if (pr === undefined || pr.number !== asked.layers[i]?.number) return false;
    if (!PullRequest.isOpen(pr) || pr.isCrossRepository) return false;
    if (!PullRequest.hasLabel(pr, label)) return false;
    if (Option.getOrUndefined(pr.stack)?.number !== stack) return false;
    if (PullRequest.mergesInto(pr) !== trunk) return false;
    const below = i === 0 ? trunk : now[i - 1]?.headRefName;
    if (pr.baseRefName !== below) return false;
  }
  return !asked.stacked || stackLayers?.join() === asked.layers.map((l) => l.number).join();
};

/** Getting ready could not settle the unit at its head: the lane takes it, saying why. */
const leave = (
  p: Pending,
  unit: {
    readonly number: PrNumber;
    readonly layers: ReadonlyArray<{ readonly number: PrNumber }>;
  },
  head: string,
  why: string,
) => {
  recordAll(
    p,
    unit.layers.map((l) => l.number),
    "prep-left",
    why,
  );
  mark(p, unit.number, "left", head);
};

/**
 * What the Rust's `job` does before its sandbox call: says what it starts, and reads what the job
 * needs. None: the unit is left to the lane, a fix with no fixes left.
 */
const taskOf = (p: Pending, b: Beside, unit: PrepUnit, work: Work) =>
  Effect.gen(function* () {
    const prs = unit.layers.map((l) => l.number);
    if (work.kind === "rebase") {
      recordAll(p, prs, "rebasing", `onto ${b.trunk}`);
      return { task: "rebase", conflicts: "resolve" } as Task;
    }
    const gh = yield* GitHub;
    const pr = unit.layers[work.layer];
    if (pr === undefined) return undefined;
    let used = 0;
    for (const l of unit.layers) used += yield* gh.fixesUsed(b.repo, l.number);
    const allowed = RepoConfig.fixCiAllowed(b.settings.fix_ci);
    if (used >= allowed) {
      leave(p, unit, unit.layers.at(-1)?.headRefOid ?? "", "no fixes left");
      return undefined;
    }
    const on = unit.stacked ? ` on #${pr.number}` : "";
    recordAll(
      p,
      prs,
      "fixing",
      `${work.failed.join(", ")}${on}, attempt ${used + 1} of ${allowed}`,
    );
    const head = pr.headRefOid;
    const failures = yield* gh.checkFailures(b.repo, head, work.failed);
    // The Rust's `Unit::below`: the trunk's head under the bottom, else the layer below's.
    const base =
      work.layer === 0
        ? yield* gh.branchSha(b.repo, b.trunk)
        : (unit.layers[work.layer - 1]?.headRefOid ?? "");
    return { task: "fix", layer: work.layer, head, base, failures } as Task;
  });

/**
 * The Rust's `run`, past its job: what the job's result does to the unit. Published, it goes on;
 * an agent the provider would not run holds it until the agent tries again; anything else this
 * could not settle leaves it to the lane at that head. A fix the agent gave up on, or whose title
 * it changed, is the lane's give-up on those heads too, kept on the trunk's lane: the lane re-checks
 * them, and neither side asks the agent to fix them again.
 */
const take = (p: Pending, job: Started, result: JobResult) =>
  Effect.gen(function* () {
    const prs = job.layers.map((l) => l.number);
    // What it left, or gave up on, is of the heads its run read, where its result says them: a
    // stack's run reads its branches as it begins. Else the job's own, which one PR's start reads.
    const said =
      result.kind === "error"
        ? result.heads
        : "heads" in result.event
          ? result.event.heads
          : undefined;
    const heads = said ?? job.layers.map((l) => l.headRefOid);
    const head = heads.at(-1) ?? "";
    if (result.kind === "error") {
      if (result.agentUnavailable !== null) {
        recordAll(p, prs, "agent-unavailable", result.agentUnavailable);
        mark(p, job.number, "unavailable", head, result.agentUnavailable);
        return;
      }
      return leave(p, job, head, result.reason);
    }
    const e = result.event;
    const work = job.asked.work;
    // A fix's own: a rebase before a fix is a job that only rebases, and gives up on nothing.
    if ((e.kind === "FixGaveUp" || e.kind === "Retitled") && work.kind === "fix") {
      const trunk = job.asked.trunk;
      // Kept on the PR's entry: a job's result is taken only while its unit is queued as asked, in
      // the lane of the trunk it was asked on.
      const lane = yield* p.loadLane(trunk);
      p.saveLane(trunk, Lane.setGaveUp(lane, job.number, heads, work.layer, work.failed));
    }
    switch (e.kind) {
      case "Rebased":
      case "Fixed":
        return recordAll(p, prs, "published", e.head);
      // The author pushed: the next tick reads the new head.
      case "HeadMoved":
        return;
      case "RebaseFailed":
      case "RestackFailed":
      case "FixFailed":
      case "FixGaveUp":
        return leave(p, job, head, e.reason);
      // A check reads the new title only on a new run: the lane's re-check, which it guards.
      case "Retitled":
        return leave(p, job, head, "the agent set a new title, for the lane to recheck");
      default:
        return leave(p, job, head, e.kind);
    }
  });

/**
 * The rows a trunk's step of the jobs beside the lane takes: those asked on it, and, for the
 * default branch, those asked on a trunk the tick no longer visits, which no other step would end.
 */
const rowsOf = (b: Beside) =>
  Effect.map(
    Effect.flatMap(QueueStore, (q) => q.jobsUnder(PREP_KEY)),
    (rows) =>
      rows.filter((row) => {
        const trunk = askedOf(row.spec)?.trunk;
        return trunk === b.trunk || (b.trunk === b.trunks[0] && !b.trunks.includes(trunk ?? ""));
      }),
  );

/**
 * The unit as it was asked for, if it still is, as the tick read it: queued into the trunk it was
 * asked on, its PRs as `stillAsAsked` judges them. A PR retargeted onto a branch with no queue of
 * its own stays in the trunk's lane, held, but no longer merges into the trunk.
 */
const queuedAsAsked = (b: Beside, asked: Asked, pr: number): PrepUnit | undefined => {
  if (asked.trunk !== b.trunk) return undefined;
  const unit = b.units.find((u) => u.number === pr);
  if (unit === undefined) return undefined;
  const as = {
    number: unit.number,
    stacked: asked.stacked,
    layers: asked.layers.map((number) => ({ number })),
  };
  const label = RepoConfig.labels(b.settings).trigger;
  const stackLayers = unit.stacked ? unit.layers.map((l) => l.number) : undefined;
  return stillAsAsked(as, unit.layers, b.trunk, label, stackLayers) ? unit : undefined;
};

/**
 * Whether the rerun's layer is no longer at the head the row is for, as its branch has it now, as
 * the ask's own check reads it (`stillQueued`): a branch gone is moved. A failed read is not.
 */
const headMoved = (b: Beside, layer: PullRequest.PullRequest, r: Rerun["rerun"]) =>
  Effect.gen(function* () {
    if (layer.headRefOid !== r.head) return true;
    const now = yield* tried((yield* GitHub).branchSha(b.repo, layer.headRefName));
    if (Result.isSuccess(now)) return now.success !== r.head;
    return now.failure._tag === "GitHubNotFound";
  });

/** Why a start failed, as the job's own error says it. */
const why = (e: { readonly _tag: string }): string =>
  "reason" in e && typeof e.reason === "string" ? e.reason : e._tag;

/**
 * The Rust's `drain` and `run`, a step at a time: each ask still queued as it was becomes a job of
 * its own, under a run number of the lane's; a job is then asked of the sandbox, counted as the
 * lane's are, right before the sandbox asks the runner; a result, or a job past its deadline, is
 * taken and its row forgotten. Whether a job ended: the tick goes on at once.
 *
 * Each job's ending commits on its own, before any start is awaited. Deliveries commit between the
 * step's read and its writes (a result, its `started`, a later deadline), so each write decides
 * from the row as it is in its own commit: a time-out only while the job is as read (`whileDue`),
 * an ending of the step's own only while the job has no result (`whileUnfinished`), a result that
 * came meanwhile then taken at once. An ask has no run, and no delivery names it.
 */
/**
 * A rerun's pass, in a commit of its own: asked of GitHub until it takes the ask, then held until
 * GitHub shows its runs going. A refusal, or no runs going by `RERUN_STARTS_WITHIN`, is kept on
 * the failing layer's PR at that head, and the next tick judges the checks again. Whether it ended.
 *
 * A row ends only on facts of this tick's read (its PR in no queued unit, or a fork; its head
 * moved) or at its deadline; the lane as committed decides only whether it may ask now, and
 * whether its deadline is a refusal or a silent drop.
 */
const rerunStep = (
  b: Beside,
  row: {
    readonly id: string;
    readonly pr: number;
    readonly spec: Rerun;
    readonly startedAt: number;
    readonly deadline: number;
  },
  first: boolean,
): Effect.Effect<
  boolean,
  GitHubRateLimited | StoreError,
  Analytics | GitHub | QueueStore | RepoStore | Sandbox
> =>
  Effect.gen(function* () {
    const r = row.spec.rerun;
    const asked = row.spec.asked;
    // The PR it is for, at its head: the failing layer's, whatever unit it is in now. Exempt from
    // `stillAsAsked`: a rerun publishes nothing, and GitHub runs the commit's jobs whatever the
    // stack.
    const pr = (asked.layers[r.layer] ?? row.pr) as PrNumber;
    // Worked once a tick, with one unit: in the first pass whose lane, as its sync committed it,
    // has the PR in the entry of a unit the read has it in, judged with that unit, one taken in
    // before one left; held by no lane, after every pass, out of its lane. Its lane not synced:
    // untouched.
    if (b.tick.worked.has(row.id)) return false;
    const units = b.queued.get(pr) ?? [];
    let queued: Queued | undefined;
    if (b.rest === undefined) {
      if (!b.synced) return false;
      const held = units.filter(
        (q) => q.trunk === b.trunk && !q.behind && b.entries.get(q.unit.number)?.has(pr) === true,
      );
      // A unit taken in before a left one, as `queued` has them.
      queued = held[0];
      if (queued === undefined) return false;
    } else {
      queued = units[0];
      const own = b.trunks.includes(asked.trunk) ? asked.trunk : b.trunks[0];
      const lanes = units.length === 0 ? [own] : units.map((q) => q.trunk);
      if (!lanes.every((t) => t !== undefined && b.tick.synced.has(t))) return false;
    }
    b.tick.worked.add(row.id);
    // The row that takes its place, worked already this tick.
    const worked = (id: string) => {
      b.tick.worked.add(id);
      return id;
    };
    const unit = queued?.unit;
    const layer = unit?.layers.find((l) => l.number === pr);
    const one = new Pending(`${b.key}/beside:${b.trunk}/${row.id}`, b.now);
    let ended = false;
    const drop = () => {
      one.dropJob(row.id);
      ended = true;
    };
    if (unit === undefined || layer === undefined || layer.isCrossRepository) {
      // Its PR is in no queue the read shows (unlabelled, closed, merged, retargeted onto a branch
      // with no queue), or a fork now: nothing to stop, nothing said.
      one.dropJob(row.id);
    } else if (yield* headMoved(b, layer, r)) {
      // Pushed to since: the row was for its old head. Dropped, nothing said: the next tick judges
      // the new one.
      drop();
    } else {
      // The lane as committed: its unit in it, held for getting ready, and billing's gate open. A PR
      // the read is behind for is in none: an entry of its number is another unit, or its old one.
      const inLane = b.rest === undefined;
      const mayAsk =
        inLane && b.gettingReady.has(unit.number) && !b.deferred.has(unit.number) && !b.gated;
      // Its notes on the layers its lane's entry has: a stack held for another lane has only some.
      const has = b.entries.get(unit.number);
      const prs = unit.layers.map((l) => l.number).filter((n) => has?.has(n) ?? true);
      const refuse = (why: string) => {
        Flakes.refusedRerun(one, pr, r.head);
        recordAll(one, prs, "rerun-failed", why);
        drop();
      };
      const past = b.now >= row.deadline;
      if (!r.answered) {
        if (past) {
          // Asked, failed, and never taken, its unit in its lane: GitHub did not start the jobs.
          // Never asked (GitHub's limit, the gate, a wait for its lane, a failed read before the
          // ask), or out of its lane: given up silently, for the next tick to judge again.
          if (r.askFailed === true && inLane) refuse(neverStarted());
          else drop();
        } else if (mayAsk) {
          const answer = yield* askRerun(b, r, first);
          // The runs started are recorded, whatever came of a later one's ask.
          if (answer.jobs.length > 0) yield* Flakes.ranAgain(one, prs, r.head, answer.jobs);
          if (answer.kind === "refused") refuse(answer.reason);
          else if (answer.kind === "started") {
            // Its deadline as committed, as any row that gives way to another (`replaceJob`).
            one.replaceJob(row.id, {
              id: worked(`${row.id}/answered`),
              trunk: PREP_KEY,
              pr: row.pr,
              spec: { ...row.spec, rerun: { ...r, answered: true } } satisfies Rerun,
              startedAt: row.startedAt,
            });
          } else if (answer.kind === "none") {
            // GitHub lists none of its runs to run again: done, and the next tick judges the checks.
            drop();
          } else if (answer.kind === "unread") {
            // Nothing asked: the row stays as it was, its deadline a refusal only if a request failed.
            yield* Effect.logWarning("asking for a rerun beside the lane: not read", answer.error);
          } else {
            if (r.askFailed !== true)
              one.replaceJob(row.id, {
                id: worked(`${row.id}/failed`),
                trunk: PREP_KEY,
                pr: row.pr,
                spec: { ...row.spec, rerun: { ...r, askFailed: true } } satisfies Rerun,
                startedAt: row.startedAt,
              });
            yield* Effect.logWarning(
              "asking for a rerun beside the lane: asked again",
              answer.error,
            );
          }
        }
      } else {
        // Answered: watched wherever its PR is queued, until GitHub shows its runs going or the
        // deadline: a refusal in its lane, given up silently out of it.
        const checks = yield* tried((yield* GitHub).checks(b.repo, r.head));
        if (
          Result.isSuccess(checks) &&
          ![...checks.success.reruns.values()].some((run) => r.runs.includes(run))
        )
          drop();
        else if (past) {
          if (inLane) refuse(neverStarted());
          else drop();
        } else if (Result.isFailure(checks))
          yield* Effect.logWarning("watching a rerun beside the lane", checks.failure);
      }
    }
    yield* one.commit(Option.none());
    return ended;
  });

/** The rerun rows, each following its PR to whatever trunk it is in now, not the trunk asked. */
const reruns = (b: Beside, firstAsks: ReadonlySet<string>) =>
  Effect.gen(function* () {
    let ended = false;
    for (const row of yield* Effect.flatMap(QueueStore, (q) => q.jobsUnder(PREP_KEY))) {
      if (!isRerun(row.spec)) continue;
      const { id, pr, startedAt, deadline } = row;
      const at = { id, pr, spec: row.spec, startedAt, deadline };
      ended = (yield* rerunStep(b, at, firstAsks.has(row.id))) || ended;
    }
    return ended;
  });

export const beside = (
  b: Beside,
): Effect.Effect<
  boolean,
  GitHubError | StoreError,
  Analytics | GitHub | QueueStore | RepoStore | Sandbox | QueueConfig
> =>
  Effect.gen(function* () {
    if (b.rest !== undefined) return yield* reruns(b, new Set());
    const sandbox = yield* Sandbox;
    const timeout = Math.max(
      Duration.toMillis((yield* QueueConfig).jobTimeout),
      sandbox.waitsMs ?? 0,
    );
    let ended = false;
    // The asks become jobs, committed before any is asked of the sandbox: a job's id is fixed
    // first. While billing's gate holds, they wait; one no longer as asked is dropped all the same.
    const asks = new Pending(`${b.key}/beside:${b.trunk}`, b.now);
    let runs = yield* metaNumber(META.runs);
    const first = runs;
    let trunkSha: string | undefined;
    // The reruns this pass recorded: asked of GitHub below for the first time.
    const firstAsks = new Set<string>();
    for (const row of yield* rowsOf(b)) {
      if (isStarted(row.spec) || isStopping(row.spec) || isRerun(row.spec)) continue;
      const asked = askedOf(row.spec);
      const unit = asked === undefined ? undefined : queuedAsAsked(b, asked, row.pr);
      // It left the queue or its trunk, or its unit changed, since the tick asked: no agent for that.
      if (asked === undefined || unit === undefined) {
        asks.dropJob(row.id);
        continue;
      }
      if (b.gated) continue;
      // One PR's GitHub error, but GitHub's limit, costs that PR alone: as the Rust's, its ask is
      // dropped and the PR left to the lane, which bounds its own errors.
      const one = new Pending(`${b.key}/beside:${b.trunk}/${row.id}`, b.now);
      const decided = yield* Effect.result(
        Effect.gen(function* () {
          // Moved since the tick asked: no agent for that.
          if (!(yield* stillQueued(b, unit, asked.heads))) return "moved" as const;
          if (asked.work.kind === "rerun") return "rerun" as const;
          // The heads it was asked on, just found where they were: the job judges those.
          const at: PrepUnit = {
            ...unit,
            layers: unit.layers.map((l, i) => ({
              ...l,
              headRefOid: asked.heads[i] ?? l.headRefOid,
            })),
          };
          const task = yield* taskOf(one, b, at, asked.work);
          if (task === undefined) return "left" as const;
          if (trunkSha === undefined) trunkSha = yield* b.trunkSha;
          return { at, task, trunkSha };
        }),
      );
      if (Result.isFailure(decided)) {
        const e = decided.failure;
        if (e._tag === "GitHubRateLimited") return yield* e;
        asks.dropJob(row.id);
        const said = e._tag === "GitHubNotFound" ? `${e.what}: not found` : e.reason;
        leave(asks, unit, asked.heads.at(-1) ?? "", said);
        ended = true;
        continue;
      }
      asks.dropJob(row.id);
      asks.absorb(one);
      // A rerun asks GitHub, not the runner: no job, and nothing counted. Its row and its record
      // commit first; GitHub is asked after, below.
      if (decided.success === "rerun" && asked.work.kind === "rerun") {
        const { layer, failed, runs } = asked.work;
        // The failing layer's PR, as the row is of it: another layer's row of the same unit and
        // millisecond is another row.
        const id = `${PREP_KEY}/${asked.layers[layer] ?? unit.number}/rerun/${b.now}`;
        asks.addJob({
          id,
          trunk: PREP_KEY,
          pr: unit.number,
          spec: {
            rerun: { head: asked.heads[layer] ?? "", layer, failed, runs, answered: false },
            asked,
          } satisfies Rerun,
          startedAt: b.now,
          deadline: b.now + Duration.toMillis(Flakes.RERUN_STARTS_WITHIN),
        });
        recordAll(
          asks,
          unit.layers.map((l) => l.number),
          "rerunning",
          failed.join(", "),
        );
        if (asked.work.again !== true) firstAsks.add(id);
        continue;
      }
      // Left to the lane, as with no fixes left: the tick goes on with it at once.
      if (decided.success === "left") ended = true;
      if (typeof decided.success === "string") continue;
      const { at, task } = decided.success;
      runs += 1;
      const id = `${b.repoId}/${b.trunk}/${at.number}/${runs}/0`;
      const job: Started = {
        ...b.context,
        trunkSha: decided.success.trunkSha,
        id,
        number: at.number,
        base: at.base,
        stacked: at.stacked,
        layers: at.layers.map((l) => ({
          number: l.number,
          headRefName: l.headRefName,
          headRefOid: l.headRefOid,
          isCrossRepository: l.isCrossRepository,
        })),
        ...task,
        asked,
      };
      asks.addJob({
        id,
        trunk: PREP_KEY,
        pr: at.number,
        spec: job,
        startedAt: b.now,
        deadline: b.now + timeout,
      });
    }
    if (runs !== first) asks.setMeta(META.runs, String(runs));
    yield* asks.commit(Option.none());

    /** Takes `result` of `job` and forgets its row, in a commit of the job's own: whether it stood. */
    const close = (job: Started, result: JobResult, guard?: (one: Pending) => void) =>
      Effect.gen(function* () {
        const one = new Pending(`${b.key}/beside:${b.trunk}/${job.id}`, b.now);
        guard?.(one);
        yield* take(one, job, result);
        one.dropJob(job.id);
        yield* one.commit(Option.none());
        // Ended, or given more time: the tick goes on at once, and reads it again.
        ended = true;
        return one.stood;
      });
    /**
     * The result job `id` reported while the step was out, if it did: taken at once, as any, since
     * a result recorded never changes.
     */
    const takeReported = (job: Started) =>
      Effect.gen(function* () {
        const row = yield* (yield* QueueStore).job(job.id);
        const came = Option.flatMap(row, (r) => r.result);
        if (Option.isSome(came)) yield* close(job, came.value as JobResult);
      });
    /**
     * Takes `result` of `job` and forgets its row. A result of the step's own (`finish`) ends the
     * job only as its row is in that commit: one that reported meanwhile commits nothing, and the
     * result it reported is taken instead; one given more time, as it was to time out, waits on.
     */
    const end = (
      job: Started,
      result: JobResult,
      finish?: { readonly due?: number; readonly unwaited?: boolean },
    ) =>
      Effect.gen(function* () {
        if (finish === undefined) return void (yield* close(job, result));
        const stood = yield* close(job, result, (one) => {
          if (finish.due !== undefined) one.whileDue(job.id, finish.due);
          else one.whileUnfinished(job.id);
          // Its run, if it began, is asked to stop, unless the sandbox answered it at its start.
          one.finishJob(job.id, result, finish.unwaited ?? true);
        });
        if (!stood) yield* takeReported(job);
      });
    ended = (yield* reruns(b, firstAsks)) || ended;
    // Counted synced only once its rerun rows were all visited: a pass cut before that leaves
    // them to its next pass, never to the step after the loop, which would take them for rows
    // no lane holds.
    if (b.synced) b.tick.synced.add(b.trunk);
    const waiting: Array<Started> = [];
    for (const row of yield* rowsOf(b)) {
      if (isRerun(row.spec)) continue;
      // Left for a later tick by the read, still in the lane: it waits as it is.
      if (b.deferred.has(row.pr as PrNumber) && !isStopping(row.spec)) continue;
      // A job asked to stop: forgotten once the sandbox took the stop, or past its deadline, by
      // which the sandbox has ended it. Its PR waits meanwhile.
      if (isStopping(row.spec)) {
        const taken = yield* stop(row.spec.stopping);
        if (taken || b.now >= row.deadline) {
          const one = new Pending(`${b.key}/beside:${b.trunk}/${row.id}`, b.now);
          // Past its deadline only as the row is now: a run given more time since holds it on.
          if (!taken) one.whileDue(row.id, row.deadline);
          one.dropJob(row.id);
          yield* one.commit(Option.none());
          // Its PR let go: the tick goes on at once, for the job it may now have.
          if (one.stood) ended = true;
        }
        continue;
      }
      if (!isStarted(row.spec)) continue;
      const job = row.spec;
      // Its PR left the queue, or the trunk it was asked on (unlabeled, closed, retargeted, a trunk
      // the tick no longer visits), or its unit is no longer as asked (reshaped, stacked, or
      // unstacked): its run is asked to stop, as the Rust's job, which pushed nothing for a PR no
      // longer queued, and nothing is said of it; its result, if one came, is not taken.
      // The stop is kept until the sandbox took it: the job ends, refusing any later result, and a
      // row in its place holds the PR while the stop is asked, again at each tick if need be.
      if (queuedAsAsked(b, job.asked, job.number) === undefined) {
        yield* Effect.flatMap(Sandbox, (sandbox) => sandbox.ending(job.id));
        const one = new Pending(`${b.key}/beside:${b.trunk}/${job.id}/left`, b.now);
        // Its row gone, any later result of it finds none, and is refused. The stop's row takes
        // the deadline the job has as this commits; a later one goes to it (`Queue.jobExtended`).
        one.replaceJob(job.id, {
          id: stoppingOf(job.id),
          trunk: PREP_KEY,
          pr: job.number,
          spec: { stopping: job.id, asked: job.asked } satisfies Stopping,
          startedAt: b.now,
        });
        yield* one.commit(Option.none());
        // Asked at once; one the sandbox did not take is asked again at the next tick.
        if (one.stood && (yield* stop(job.id))) {
          const done = new Pending(`${b.key}/beside:${b.trunk}/${job.id}/stopped`, b.now);
          done.dropJob(stoppingOf(job.id));
          yield* done.commit(Option.none());
        }
        // Ended: the tick goes on at once, for the trunk the PR went to.
        ended = true;
        continue;
      }
      // The sandbox took back the run of an agent the provider would not run, as it delivered it.
      if (Option.isSome(row.result)) {
        yield* end(job, row.result.value as JobResult);
        continue;
      }
      if (b.now >= row.deadline) {
        const reason = row.started
          ? "the job timed out"
          : "the job could not start before its deadline";
        yield* Effect.flatMap(Sandbox, (sandbox) => sandbox.ending(job.id));
        yield* end(job, { kind: "error", reason, agentUnavailable: null }, { due: row.deadline });
        continue;
      }
      if (!row.started && !b.gated) waiting.push(job);
    }
    // Every job waiting starts now: at the runner's cap, the jobs of one tick may pass it, as the
    // Rust's getting ready's did. Each start's writes commit on their own.
    for (const job of waiting) {
      // The sandbox counts each run it asks of its runner, as the lane's.
      const started = yield* Effect.result(sandbox.start(job));
      if (Result.isFailure(started)) {
        // Not yet taken: asked again, by its id, at the next tick.
        if (started.failure._tag === "SandboxNotYet") continue;
        const result: JobResult = {
          kind: "error",
          reason: why(started.failure),
          agentUnavailable: null,
        };
        // What it may have begun, as a stack's run's first layer, is asked to stop.
        yield* end(job, result, {});
        continue;
      }
      if (started.success !== undefined) {
        yield* end(job, started.success, { unwaited: false });
        continue;
      }
      // Marked as taken, whatever came meanwhile: a delivery marks its job so, and leaves its result.
      const one = new Pending(`${b.key}/beside:${b.trunk}/${job.id}/started`, b.now);
      one.jobStarted(job.id);
      yield* one.commit(Option.none());
    }
    return ended;
  });

/**
 * Getting ready on, as the Rust's `config.prep`: what it knows is the store's. Without its jobs
 * (`jobs`), as the Rust's tests of the tick run it, what is asked waits.
 */
export const prepOn = ({
  jobs = () => true,
}: {
  readonly jobs?: () => boolean;
} = {}): Prep["Service"] =>
  Prep.of({
    read,
    hold,
    beside: (b) => (jobs() ? beside(b) : Effect.succeed(false)),
    // A fork's is never getting ready's: its marks are not read.
    takesAgentWork: (p, n, head, fork) =>
      fork
        ? Effect.succeed(false)
        : Effect.map(p.prepMarks(), (marks) => marks.get(n)?.get("left")?.head !== head),
    conflicted: (p, n, head) => Effect.sync(() => mark(p, n, "conflict", head)),
  });
