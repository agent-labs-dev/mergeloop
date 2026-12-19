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
import { Checks, GitHub, type GitHubError, type PullRequest } from "@mergeloop/github";
import {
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
import { META, metaNumber } from "./Meta.ts";
import { type JobContext, type JobResult, Sandbox, type SandboxJob, type Task } from "./Sandbox.ts";
import { type Analytics, NotPorted, Prep, QueueConfig } from "./Seams.ts";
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
  | { readonly kind: "fix"; readonly layer: number; readonly failed: ReadonlyArray<string> };

/**
 * A job asked for, as its row keeps it: the trunk it was asked on, what it holds the PR for, what
 * it does, and the layers' heads it was asked on.
 */
export interface Asked {
  readonly trunk: string;
  readonly hold: Hold.Hold;
  readonly work: Work;
  readonly heads: ReadonlyArray<string>;
}

/** What getting ready holds and knows, read once for a lane's sync. */
export interface PrepRead {
  /** The job each PR is held for, asked or running, whatever its trunk. */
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
export const PREP_KEY = ":prep";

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
      const n = row.pr as PrNumber;
      if (asked !== undefined && !held.has(n)) held.set(n, asked);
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
    spec: { asked: { trunk, hold, work, heads: unit.layers.map((l) => l.headRefOid) } },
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
): Effect.Effect<Option.Option<Hold.Hold>, GitHubError | NotPorted, GitHub> =>
  Effect.gen(function* () {
    const { unit, repo, trunk, settings } = ask;
    const top = unit.layers[unit.layers.length - 1];
    if (top === undefined) return Option.none();
    if (!unit.stacked && top.isCrossRepository) return Option.none();
    const head = top.headRefOid;
    const n = unit.number;
    const held = ask.read.held.get(n);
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
      if (state === "Failed") {
        // The Rust runs the failed jobs again first; running them again is not ported.
        if (names.some((name) => checks.reruns.has(name)))
          return yield* new NotPorted({ feature: "reruns", where: "getting a PR ready" });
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

/** What a step of the jobs beside the lane reads of the tick: the Rust's `Wanted`, for a trunk. */
export interface Beside {
  readonly repo: RepoName;
  readonly trunk: string;
  /** The units queued into the trunk, as the tick read them. */
  readonly units: ReadonlyArray<PrepUnit>;
  readonly settings: RepoConfig.RepoSettings;
  /** What each job names of the repo and its trunk, as the lane's jobs do. */
  readonly context: Omit<JobContext, "number" | "base" | "stacked" | "layers">;
  /** The repo's node id: the first part of each job's id. */
  readonly repoId: string;
  readonly isPrivate: boolean;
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
      if ((yield* gh.branchSha(b.repo, l.headRefName)) !== heads[i]) return false;
    }
    return true;
  });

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
    const head = job.layers.at(-1)?.headRefOid ?? "";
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
    if ((e.kind === "FixGaveUp" || e.kind === "Retitled") && work.kind === "fix") {
      const trunk = job.asked.trunk;
      const heads = job.layers.map((l) => l.headRefOid);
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

/** The unit as it was asked for: queued into the trunk it was asked on, if it still is. */
const queuedAsAsked = (b: Beside, asked: Asked, pr: number): PrepUnit | undefined =>
  asked.trunk === b.trunk ? b.units.find((u) => u.number === pr) : undefined;

/** Why a start failed, as the job's own error says it. */
const why = (e: { readonly _tag: string }): string =>
  "reason" in e && typeof e.reason === "string" ? e.reason : e._tag;

/**
 * The Rust's `drain` and `run`, a step at a time: each ask still queued as it was becomes a job of
 * its own, under a run number of the lane's; a job is then asked of the sandbox, counted as the
 * lane's are, right before the sandbox asks the runner; a result, or a job past its deadline, is
 * taken and its row forgotten. Whether a job ended: the tick goes on at once.
 */
export const beside = (
  b: Beside,
): Effect.Effect<
  boolean,
  GitHubError | StoreError,
  Analytics | GitHub | QueueStore | RepoStore | Sandbox | QueueConfig
> =>
  Effect.gen(function* () {
    const sandbox = yield* Sandbox;
    const timeout = Math.max(
      Duration.toMillis((yield* QueueConfig).jobTimeout),
      sandbox.waitsMs ?? 0,
    );
    // The asks become jobs, committed before any is asked of the sandbox: a job's id is fixed first.
    const asks = new Pending(`${b.key}/beside:${b.trunk}`, b.now);
    let runs = yield* metaNumber(META.runs);
    const first = runs;
    for (const row of yield* rowsOf(b)) {
      if (isStarted(row.spec)) continue;
      const asked = askedOf(row.spec);
      asks.dropJob(row.id);
      const unit = asked === undefined ? undefined : queuedAsAsked(b, asked, row.pr);
      // It left the queue, or its trunk, or moved, since the tick asked: no agent for that.
      if (asked === undefined || unit === undefined) continue;
      if (!(yield* stillQueued(b, unit, asked.heads))) continue;
      const task = yield* taskOf(asks, b, unit, asked.work);
      if (task === undefined) continue;
      runs += 1;
      const id = `${b.repoId}/${b.trunk}/${unit.number}/${runs}/0`;
      const job: Started = {
        ...b.context,
        id,
        number: unit.number,
        base: unit.base,
        stacked: unit.stacked,
        layers: unit.layers.map((l) => ({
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
        pr: unit.number,
        spec: job,
        startedAt: b.now,
        deadline: b.now + timeout,
      });
    }
    if (runs !== first) asks.setMeta(META.runs, String(runs));
    yield* asks.commit(Option.none());

    const jobs = new Pending(`${b.key}/beside:${b.trunk}/jobs`, b.now);
    let ended = false;
    const end = (job: Started, result: JobResult) =>
      Effect.gen(function* () {
        yield* take(jobs, job, result);
        jobs.dropJob(job.id);
        ended = true;
      });
    for (const row of yield* rowsOf(b)) {
      if (!isStarted(row.spec)) continue;
      const job = row.spec;
      // The sandbox took back the run of an agent the provider would not run, as it delivered it.
      if (Option.isSome(row.result)) {
        yield* end(job, row.result.value as JobResult);
        continue;
      }
      if (b.now >= row.deadline) {
        const reason = row.started
          ? "the job timed out"
          : "the job could not start before its deadline";
        const result: JobResult = { kind: "error", reason, agentUnavailable: null };
        // Its run is asked to stop.
        jobs.finishJob(job.id, result, true);
        yield* end(job, result);
        continue;
      }
      if (row.started) continue;
      // The sandbox counts each run it asks of its runner, as the lane's.
      const started = yield* Effect.result(sandbox.start(job));
      if (Result.isFailure(started)) {
        // Not yet taken: asked again, by its id, at the next tick.
        if (started.failure._tag === "SandboxNotYet") continue;
        yield* end(job, { kind: "error", reason: why(started.failure), agentUnavailable: null });
        continue;
      }
      jobs.jobStarted(job.id);
      if (started.success !== undefined) yield* end(job, started.success);
    }
    yield* jobs.commit(Option.none());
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
