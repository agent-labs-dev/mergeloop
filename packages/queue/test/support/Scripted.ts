// A sandbox that publishes `<branch>-r<n>` onto the trunk, as a job would, or fails as told: the
// Rust tests' `Scripted`. A fix publishes `<head>-f<n>`, whose checks pass if `fixWorks`. A job's
// branch changes land as it starts; its result comes back `delay` later, through the driver.
import type { Job, PrNumber } from "@mergeloop/core";
import {
  type BillingUnavailable,
  commitOnly,
  type JobResult,
  NotPorted,
  SandboxError,
  type SandboxJob,
  SandboxNotYet,
} from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { Fake } from "./FakeGitHub.ts";

/** What a job reports, and after how long. */
export interface Scripting {
  readonly result: JobResult;
  readonly after?: Duration.Duration;
}

export interface Completion {
  readonly id: string;
  readonly at: number;
  readonly result: JobResult;
  /** Whether its repo is private: what its run's count is taken back by. */
  readonly private?: boolean;
  /**
   * Of a job that publishes at its end (`publishesAtEnd`): each branch it moves, from the head it
   * found, as its delivery makes them, all or none.
   */
  readonly publish?: ReadonlyArray<readonly [PrNumber, string, string]>;
}

/**
 * Where a sandbox reports its runs, as the requester's `RunCounts`: each run asked, counted; a run
 * the provider would not run, its count taken back.
 */
export interface RunCounts {
  readonly counted: (run: string, isPrivate: boolean) => Effect.Effect<void, BillingUnavailable>;
  readonly takenBack: (
    run: string,
    isPrivate: boolean,
    why: "not run" | "refused" | "not held",
  ) => Effect.Effect<void, BillingUnavailable>;
}

/** The key the script's one run of job `id` is counted under: the job's id, then the run's name. */
export const scriptRun = (id: string): string => `${id} the script's run`;

/** The job a run's key is of: the part before its run's name. */
export const jobOfRun = (run: string): string => run.split(" ")[0] ?? run;

const event = (e: Job.Event): JobResult => ({ kind: "event", event: e });

/** A stack's publish tells every layer's head as published, as a stack's run does. */
const told = (job: SandboxJob, heads: ReadonlyArray<string>) => (job.stacked ? { heads } : {});

export class Scripted {
  rebases = 0;
  fail: string | undefined;
  /** The model provider will not run the rebase's agent. */
  unavailable: string | undefined;
  readonly fixes: Array<Array<string>> = [];
  /** Each head a job published, and the head it published it from. */
  readonly publishedFrom = new Map<string, string>();
  fixWorks = true;
  fixFails: string | undefined;
  fixGivesUp: string | undefined;
  fixRetitles = false;
  recheckPasses = false;
  /** CI skips the recheck's commit, which changes nothing. */
  recheckSkipped = false;
  /** How many of the next re-checks fail to push their commit: a failure outside the PR. */
  recheckPushFails = 0;
  /** CI reports the recheck's commit's `ci` as skipped: passed, though it never ran. */
  recheckReportsSkipped = false;
  /** These PRs conflict with the trunk, which GitHub has yet to say. */
  conflictsOn: Array<number> = [];
  /** The agent resolves each conflict a rebase asks it to: the PR's then rebases cleanly. */
  resolvable = false;
  /** A PR rebased once sits on the trunk: a later rebase leaves it as it is. */
  rebasesOnce = false;
  /** How long each job runs. */
  delay: Duration.Duration = Duration.zero;
  /**
   * Whether the sandbox refuses every start: `notPorted`, as a deployment with none; `transient`,
   * as one at capacity, for now.
   */
  refuse: "notPorted" | "transient" | undefined = undefined;
  /** How many starts of each job the sandbox answers that it has yet to take it. */
  notYet = 0;
  private readonly asked = new Map<string, number>();
  /** A test's own sandbox, in place of the script: Rust tests that implement `Sandbox`. */
  custom: ((job: SandboxJob, gh: Fake) => Scripting) | undefined;
  /** The sandbox's own allowance for a job, as its seam gives it: none, the queue's bounds it. */
  waitsMs: number | undefined;
  /** Answers each job at its start, with what the script says, rather than later. */
  atOnce = false;
  /** The runner loses each job it takes: no result of it ever comes. */
  lost = false;
  /** How many rebases a run makes before it is taken for a loop. */
  maxRebases = 5;

  /** The ids asked to stop, in order, each time asked: the job's result still comes. */
  readonly cancelled: Array<string> = [];
  /**
   * A stop it takes ends the job's run at once, as a runner's: the job's result is the stop's
   * error, not the script's. Only of a job not past its publish (`stoppable`).
   */
  stopEnds = false;
  /** The stacks' jobs started. */
  private readonly stacked = new Set<string>();
  /** Whether it says what may be stopped (`stoppable`): a sandbox that does not is never asked a stop. */
  saysStoppable = true;
  /** The jobs whose script moved a branch: past their publish, as a runner would be. */
  readonly published = new Set<string>();
  /**
   * Whether a rebase moves its branches only as it ends, as a runner publishes last: until then
   * it may be stopped, and a branch pushed to meanwhile is not moved (`HeadMoved`).
   */
  publishesAtEnd = false;
  /** The job a rebase is run for, while it is: what its moves are held under. */
  private running: string | undefined;
  private readonly moves = new Map<string, Array<readonly [PrNumber, string, string]>>();

  /** Moves PR `pr`'s branch to `to`: now, or held for the job's end (`publishesAtEnd`). */
  private pushOf(pr: PrNumber, to: string): void {
    const s = this.gh.state;
    if (!this.publishesAtEnd || this.running === undefined) {
      s.push(pr, to);
      return;
    }
    const moves = this.moves.get(this.running) ?? [];
    moves.push([pr, s.head(pr), to]);
    this.moves.set(this.running, moves);
  }

  /**
   * The result of job `c` as it is delivered: its held moves made, where every branch is still at
   * the head it found, or none, and the head moved.
   */
  delivered(c: Completion): JobResult {
    if (c.publish === undefined) return c.result;
    const s = this.gh.state;
    if (c.publish.some(([pr, from]) => s.head(pr) !== from))
      return { kind: "event", event: { kind: "HeadMoved" } };
    for (const [pr, , to] of c.publish) s.push(pr, to);
    this.published.add(c.id);
    return c.result;
  }

  /** The ids started, each once: a replayed start attaches to the job. */
  readonly started: Array<string> = [];
  completions: Array<Completion> = [];

  constructor(readonly gh: Fake) {}

  /** Counts one rebase, for `rebasesOnce` to leave the next as it is. */
  rebasedAlready(): void {
    this.rebases += 1;
  }

  /** Where its runs are reported: none, unless a test's billing is. */
  runs: RunCounts = { counted: () => Effect.void, takenBack: () => Effect.void };

  /** `counts`: whether it reports its run; not as the requester's runner, whose ask counted it. */
  start(
    job: SandboxJob,
    { counts = true }: { readonly counts?: boolean } = {},
  ): Effect.Effect<
    JobResult | undefined,
    SandboxError | SandboxNotYet | NotPorted | BillingUnavailable
  > {
    const self = this;
    return Effect.gen(function* () {
      if (self.refuse === "notPorted") {
        self.gh.log.push(["sandbox.start", job.number, job.id]);
        return yield* new NotPorted({ feature: "sandbox", where: "a job's start" });
      }
      const asked = (self.asked.get(job.id) ?? 0) + 1;
      // As the adapter: counted as a run is first asked of the runner, never for a re-check
      // that is only its commit (one PR's, or a stack's top layer's); a start asked again
      // attaches to the run asked, and counts nothing more.
      const counted = counts && !commitOnly(job) && asked === 1;
      if (counted) yield* self.runs.counted(scriptRun(job.id), job.private ?? false);
      if (self.refuse === "transient") {
        self.gh.log.push(["sandbox.start", job.number, job.id]);
        // As the adapter: a start refused for now never began, and its count is taken back; one
        // that cannot be is left standing.
        if (counted)
          yield* Effect.ignore(
            self.runs.takenBack(scriptRun(job.id), job.private ?? false, "refused"),
          );
        return yield* new SandboxError({ reason: "the sandbox is at capacity" });
      }
      self.gh.log.push(["sandbox.start", job.number, job.id]);
      self.asked.set(job.id, asked);
      if (asked <= self.notYet) {
        return yield* new SandboxNotYet({ reason: "the sandbox is still taking the job" });
      }
      if (self.started.includes(job.id)) return undefined;
      self.started.push(job.id);
      const now = yield* Clock.currentTimeMillis;
      const before = job.layers.map((l) => self.gh.state.head(l.number)).join();
      self.running = job.id;
      if (job.stacked) self.stacked.add(job.id);
      const scripted =
        self.custom === undefined ? { result: self.run(job) } : self.custom(job, self.gh);
      self.running = undefined;
      const publish = self.moves.get(job.id);
      // The script moves a branch as the job starts, which a runner does as it publishes, last.
      if (job.layers.map((l) => self.gh.state.head(l.number)).join() !== before)
        self.published.add(job.id);
      if (self.atOnce) return scripted.result;
      if (self.lost) return undefined;
      const after = Duration.toMillis(scripted.after ?? self.delay);
      self.completions.push({
        id: job.id,
        at: now + after,
        result: scripted.result,
        private: job.private ?? false,
        ...(publish === undefined ? {} : { publish }),
      });
      return undefined;
    });
  }

  cancel(id: string): Effect.Effect<void> {
    return Effect.andThen(
      Effect.sync(() => void this.cancelled.push(id)),
      this.stopped(id),
    );
  }

  /** Whether job `id` started and has yet to publish or end: one a stop ends with nothing pushed. */
  stoppable(id: string): Effect.Effect<boolean> {
    return Effect.sync(
      () =>
        this.started.includes(id) &&
        !this.published.has(id) &&
        (this.lost || this.completions.some((c) => c.id === id)),
    );
  }

  /** With `stopEnds`, job `id`'s run ended by its stop: its result the stop's error, now. */
  private stopped(id: string): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      if (!self.stopEnds || !(yield* self.stoppable(id))) return;
      const now = yield* Clock.currentTimeMillis;
      const was = self.completions.find((c) => c.id === id);
      self.completions = self.completions.filter((c) => c.id !== id);
      // A stack's run, stopped, tells the queue nothing: its run is cancelled, its layers stopped.
      if (self.stacked.has(id)) return;
      self.completions.push({
        id,
        at: now,
        result: { kind: "error", reason: "the job was stopped", agentUnavailable: null },
        private: was?.private ?? false,
      });
    });
  }

  /** How many stops the sandbox does not take, as one whose call failed. */
  stopsRefused = 0;

  /** Asks job `id` to stop, as `cancel`: whether the sandbox took the ask. */
  stop(id: string): Effect.Effect<boolean> {
    const self = this;
    return Effect.gen(function* () {
      self.cancelled.push(id);
      if (self.stopsRefused > 0) {
        self.stopsRefused -= 1;
        return false;
      }
      yield* self.stopped(id);
      return true;
    });
  }

  private run(job: SandboxJob): JobResult {
    switch (job.task) {
      case "rebase":
        return this.rebase(job, job.conflicts);
      case "fix":
        return this.fix(job, job.layer, job.head);
      case "recheck":
        return this.recheck(job, job.layer, job.head);
    }
  }

  rebase(job: SandboxJob, conflicts: "resolve" | "leave"): JobResult {
    const s = this.gh.state;
    this.rebases += 1;
    const n = this.rebases;
    const layers = job.layers.map((l) => l.number);
    if (n > this.maxRebases)
      throw new Error(`rebased #${job.number} ${n} times: the job is looping`);
    if (this.fail !== undefined) {
      return event({ kind: "RebaseFailed", reason: this.fail, heads: this.gh.fetched(layers) });
    }
    if (this.unavailable !== undefined) {
      return { kind: "error", reason: this.unavailable, agentUnavailable: this.unavailable };
    }
    const [only] = job.layers;
    const fork = !job.stacked && only !== undefined && only.isCrossRepository;
    // Rust's `rebase_and_publish`: a fork's author may have pushed since the queue checked its pin.
    if (fork && s.head(only.number) !== only.headRefOid) return event({ kind: "HeadMoved" });
    if (fork && this.conflictsOn.includes(job.number)) {
      return event({
        kind: "RebaseFailed",
        reason: `a conflict. MergeLoop runs no agent on a PR from a fork, so rebase it onto \`${job.trunk}\` yourself`,
        heads: this.gh.fetched(layers),
      });
    }
    // Rust's `publish_to_fork`: GitHub refuses the push unless the author allows edits. The script
    // publishes a fork on the trunk as the Rust's fake does: only one behind needs the push.
    if (
      fork &&
      s.behind.includes(only.headRefOid) &&
      !(s.prs.get(only.number)?.maintainerCanModify ?? false)
    ) {
      return {
        kind: "error",
        reason: "publishing to the fork failed: permission denied",
        agentUnavailable: null,
      };
    }
    const resolves = conflicts === "resolve" && this.resolvable;
    if (resolves) this.conflictsOn = this.conflictsOn.filter((n) => n !== job.number);
    if (this.conflictsOn.includes(job.number)) {
      return conflicts === "resolve"
        ? event({
            kind: "RebaseFailed",
            reason: "the agent could not resolve it",
            heads: this.gh.fetched(layers),
          })
        : event({ kind: "RebaseConflict", heads: this.gh.fetched(layers) });
    }
    const topLayer = job.layers[job.layers.length - 1];
    if (topLayer === undefined) throw new Error("a job without a layer");
    if (this.rebasesOnce && n > 1) {
      const kept = job.layers.map((l) => s.head(l.number));
      return event({
        kind: "Rebased",
        head: s.head(topLayer.number),
        base: s.trunkOf(job.trunk),
        ...told(job, kept),
      });
    }
    let head = "";
    const heads: Array<string> = [];
    for (const pr of job.layers) {
      head = `${pr.headRefName}-r${n}`;
      heads.push(head);
      this.publishedFrom.set(head, pr.headRefOid);
      this.pushOf(pr.number, head);
      // Its commits replayed anew; its changes those of the head it replays, unless the agent
      // resolved a conflict in them.
      s.history.set(head, [head]);
      if (!resolves) s.sameChanges.set(head, s.sameChanges.get(pr.headRefOid) ?? pr.headRefOid);
      // On the trunk, it conflicts no longer, as GitHub says once it reads the push.
      const ofPr = s.prs.get(pr.number);
      if (resolves && ofPr !== undefined) ofPr.conflicting = false;
      // Rust's `publish_to_fork` waits for the pull ref to show its push.
      if (fork) s.stalePullRefs.delete(pr.number);
    }
    return event({ kind: "Rebased", head, base: s.trunkOf(job.trunk), ...told(job, heads) });
  }

  recheck(job: SandboxJob, layer: number, head: string): JobResult {
    const s = this.gh.state;
    const commit = `${head}-c`;
    const pr = job.layers[layer];
    if (pr === undefined) throw new Error(`no layer ${layer}`);
    // As the adapter: a branch pushed to since the queue read it gets no commit.
    if (s.head(pr.number) !== head) return event({ kind: "HeadMoved" });
    if (this.recheckPushFails > 0) {
      this.recheckPushFails -= 1;
      return {
        kind: "error",
        reason: "the re-check's commit was not pushed",
        agentUnavailable: null,
      };
    }
    s.push(pr.number, commit);
    if (this.recheckPasses) s.checksOn.set(commit, new Map([["ci", "Passed"]]));
    else if (this.recheckSkipped) s.checksOn.set(commit, new Map());
    else if (this.recheckReportsSkipped) {
      s.checksOn.set(commit, new Map([["ci", "Passed"]]));
      s.skippedOn.set(commit, ["ci"]);
    }
    // The layers above go onto the re-check's commit, as onto a fix.
    const heads = [...job.layers.slice(0, layer).map((l) => s.head(l.number)), commit];
    let top = commit;
    for (const above of job.layers.slice(layer + 1)) {
      top = `${s.head(above.number)}-s`;
      s.push(above.number, top);
      heads.push(top);
    }
    return event({ kind: "Fixed", head: top, ...told(job, heads) });
  }

  fix(job: SandboxJob, layer: number, head: string): JobResult {
    // As the adapter, and a stack's run: a bottom layer behind the trunk is brought up to it first,
    // with any layer above, its checks run again; a rebase that fails is the fix's restack's.
    if (layer === 0 && this.gh.state.behind.includes(head)) {
      const rebased = this.rebase(job, "resolve");
      return rebased.kind === "event" && rebased.event.kind === "RebaseFailed"
        ? event({ kind: "RestackFailed", reason: rebased.event.reason, heads: rebased.event.heads })
        : rebased;
    }
    const failures = job.task === "fix" ? job.failures : [];
    this.fixes.push(failures.map((f) => f.name));
    const n = this.fixes.length;
    if (this.fixFails !== undefined) return event({ kind: "FixFailed", reason: this.fixFails });
    if (this.fixGivesUp !== undefined) return event({ kind: "FixGaveUp", reason: this.fixGivesUp });
    if (this.fixRetitles) return event({ kind: "Retitled" });
    const s = this.gh.state;
    const fixed = `${head}-f${n}`;
    const pr = job.layers[layer];
    if (pr === undefined) throw new Error(`no layer ${layer}`);
    s.push(pr.number, fixed);
    if (this.fixWorks) s.checksOn.set(fixed, new Map([["ci", "Passed"]]));
    // The layers above go onto the fix.
    const heads = [...job.layers.slice(0, layer).map((l) => s.head(l.number)), fixed];
    let top = fixed;
    for (const above of job.layers.slice(layer + 1)) {
      top = `${s.head(above.number)}-s${n}`;
      s.push(above.number, top);
      heads.push(top);
    }
    return event({ kind: "Fixed", head: top, ...told(job, heads) });
  }
}
