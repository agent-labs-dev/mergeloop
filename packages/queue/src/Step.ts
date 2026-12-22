// What one step writes, held until it commits. A step reads GitHub and the store, decides, and
// commits everything it decided in one transaction: the lanes, the runs, the jobs, the events and
// exits, the GitHub writes to make, the next wakeups, and its failures. Nothing a step writes to
// the database goes around it. GitHub is never awaited inside the transaction, as a Durable
// Object's input gate requires. Reads of what the step itself wrote go through here, so it sees
// its own writes before they commit.
import { Lane, type PrNumber } from "@mergeloop/core";
import type { GitHub, GitHubRateLimited } from "@mergeloop/github";
import {
  type Flake,
  type FlakeKind,
  type JobRecord,
  type PrepMark,
  type PrepMarkKind,
  QueueStore,
  RepoStore,
  type StoreError,
} from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { limitUntil, metaNumber } from "./Meta.ts";
import type { Op } from "./Outbox.ts";
import type { Enqueues } from "./Run.ts";
import { Sandbox } from "./Sandbox.ts";
import { Analytics, type GateStep } from "./Seams.ts";

type Logged =
  | {
      readonly kind: "event";
      readonly pr: PrNumber;
      readonly event: string;
      readonly message: string;
      /** Of the review gate's decision for `pr`: a later decision for `pr` discards it. */
      readonly gate?: true;
    }
  | {
      readonly kind: "exit";
      readonly trunk: string;
      readonly pr: PrNumber;
      readonly outcome: string;
      readonly detail: string;
      readonly head: Option.Option<string>;
      readonly summary: Lane.PrSummary;
      readonly reason: Option.Option<string>;
    };

type JobWrite =
  | {
      readonly kind: "add";
      readonly job: Parameters<QueueStore["Service"]["addJob"]>[0];
    }
  | { readonly kind: "started"; readonly id: string }
  /** Job `id` gives way to `job`, which takes `id`'s deadline as it is when this commits. */
  | {
      readonly kind: "replace";
      readonly id: string;
      readonly job: Omit<Parameters<QueueStore["Service"]["addJob"]>[0], "deadline">;
    }
  /** `unwaited`: its run ended without it, which asks the sandbox to stop it once committed. */
  | {
      readonly kind: "finish";
      readonly id: string;
      readonly result: unknown;
      readonly unwaited: boolean;
    }
  /** Its row is forgotten: a job beside the lane whose result was taken, or an ask replaced. */
  | { readonly kind: "drop"; readonly id: string };

const encodeLane = Schema.encodeSync(Lane.Lane);

/** Whether two lanes are the same, as the Rust's derived `PartialEq`. */
export const sameLane = (a: Lane.Lane, b: Lane.Lane): boolean =>
  JSON.stringify(encodeLane(a)) === JSON.stringify(encodeLane(b));

export class Pending {
  /** Whether its commit stood: false before it, and for one its guard on a job did not let stand. */
  stood = false;
  private readonly lanes = new Map<string, Lane.Lane | null>();
  private readonly runs = new Map<string, unknown>();
  private log: Array<Logged> = [];
  /** Each head written under a label, with when, or `None` where one is cleared, in order. */
  private readonly labelHeads: Array<
    readonly [PrNumber, string, Option.Option<readonly [string, Option.Option<number>]>]
  > = [];
  private readonly ops: Array<Op> = [];
  private readonly merges: Array<readonly [PrNumber, number]> = [];
  private readonly waits: Array<
    | { readonly kind: "start"; readonly pr: PrNumber; readonly since: number }
    | { readonly kind: "end"; readonly pr: PrNumber }
    | { readonly kind: "keep"; readonly labeled: ReadonlyArray<PrNumber> }
  > = [];
  private mergesBefore: Option.Option<number> = Option.none();
  private limit = 0;
  private stickyBefore: Option.Option<number> = Option.none();
  private readonly arms: Array<readonly [string, number]> = [];
  private readonly jobs: Array<JobWrite> = [];
  private readonly failing: Array<readonly [string, PrNumber, boolean]> = [];
  private readonly spends: Array<readonly [PrNumber, Option.Option<number>, number]> = [];
  /** Getting ready's marks the step sets, or forgets (`None`), in order. */
  private readonly marks: Array<readonly [PrNumber, PrepMarkKind, Option.Option<PrepMark>]> = [];
  /** The flakes the step sets, forgets (`drop`), or forgets of a PR (`forget`), in order. */
  private readonly flakeWrites: Array<
    | { readonly kind: "set"; readonly flake: Flake }
    | {
        readonly kind: "drop";
        readonly pr: PrNumber;
        readonly head: string;
        readonly of: FlakeKind;
      }
    | { readonly kind: "forget"; readonly pr: PrNumber }
  > = [];
  private readonly metas: Array<readonly [string, string]> = [];
  /** The meta key and value the wakeup is taken only at: none came since the step read it. */
  private consumeAt: Option.Option<readonly [string, number]> = Option.none();
  private readonly due: Array<readonly [string, number | undefined]> = [];
  /** The review gate's rows, each of a PR's decision, made inside the step's transaction. */
  private writes: Array<{
    readonly pr: PrNumber;
    readonly write: Effect.Effect<void, StoreError>;
  }> = [];
  /** What the review gate writes on GitHub about which PRs, by key, once the step has committed. */
  private after: Array<{
    readonly prs: ReadonlyArray<PrNumber>;
    readonly write: Effect.Effect<void, GitHubRateLimited, GitHub>;
  }> = [];
  /** The review gate's decision each PR's writes are of, by its key. */
  private current = new Map<PrNumber, string>();
  /** The PRs the step refused: nothing it held for after its commit is said of them. */
  private readonly dropped = new Set<PrNumber>();
  /** Whatever the review gate filed for `pr`, of a decision that no longer stands. */
  private supersede(pr: PrNumber): void {
    this.writes = this.writes.filter((w) => w.pr !== pr);
    this.after = this.after.filter((a) => !a.prs.includes(pr));
    this.log = this.log.filter((l) => !(l.kind === "event" && l.gate === true && l.pr === pr));
  }
  /**
   * What the review gate is let write: every write filed under the PR whose decision it is of.
   * The rule, enforced here alone:
   * 1. At commit, the gate's writes for a PR (its rows, its events, what GitHub is shown after)
   *    are those of the last decision the step made for that PR, none of an earlier one.
   * 2. What GitHub is shown of a PR is the last thing filed about it: a later filing replaces it.
   * 3. GitHub is shown nothing before the commit, and nothing of a PR the step refused or ended,
   *    but what `showNow` shows, for a merge whose PRs have no rows to commit.
   */
  readonly gate: GateStep = {
    decide: (pr, key) => {
      if (this.current.get(pr) === key) return false;
      this.current.set(pr, key);
      this.supersede(pr);
      return true;
    },
    record: (pr, event, message) =>
      void this.log.push({ kind: "event", pr, event, message, gate: true }),
    writeRows: (pr, write) => void this.writes.push({ pr, write }),
    afterCommit: (prs, write) => {
      this.after = [
        ...this.after.filter((a) => !a.prs.some((pr) => prs.includes(pr))),
        { prs, write },
      ];
    },
  };
  private pruneBefore: Option.Option<number> = Option.none();

  constructor(
    /** What the effect keys of its events start with: the same for a replay of the step. */
    readonly key: string,
    readonly now: number,
  ) {}

  // Reads, through what the step wrote.

  readonly loadLane = (trunk: string): Effect.Effect<Lane.Lane, StoreError, RepoStore> => {
    const own = this.lanes.get(trunk);
    if (own !== undefined) return Effect.succeed(own ?? Lane.emptyLane);
    return Effect.flatMap(RepoStore, (s) => s.loadLane(trunk));
  };

  /** The repo's lanes, one per trunk, by trunk. */
  get allLanes(): Effect.Effect<
    ReadonlyArray<readonly [string, Lane.Lane]>,
    StoreError,
    RepoStore
  > {
    const own = this.lanes;
    return Effect.gen(function* () {
      const store = yield* RepoStore;
      const saved = new Map((yield* store.lanes).map((l) => [l.trunk, l.lane] as const));
      for (const [trunk, lane] of own) {
        if (lane === null) saved.delete(trunk);
        else saved.set(trunk, lane);
      }
      return [...saved].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    });
  }

  readonly run = (trunk: string): Effect.Effect<Option.Option<unknown>, StoreError, QueueStore> => {
    if (this.runs.has(trunk)) return Effect.succeed(Option.fromNullishOr(this.runs.get(trunk)));
    return Effect.flatMap(QueueStore, (q) => q.run(trunk));
  };

  /** Since when the queue has waited for fork PR `pr`'s pin, with the step's own writes. */
  readonly forkWait = (
    pr: PrNumber,
  ): Effect.Effect<Option.Option<number>, StoreError, QueueStore> => {
    const waits = this.waits;
    return Effect.map(
      Effect.flatMap(QueueStore, (q) => q.forkWait(pr)),
      (stored) => {
        let since = stored;
        for (const w of waits) {
          if (w.kind === "start" && w.pr === pr && Option.isNone(since))
            since = Option.some(w.since);
          else if (w.kind === "end" && w.pr === pr) since = Option.none();
          else if (w.kind === "keep" && !w.labeled.includes(pr)) since = Option.none();
        }
        return since;
      },
    );
  };

  /**
   * The job `id` ends with its run, with `result`: the sandbox is asked to stop it once committed,
   * unless it has reported already.
   */
  readonly endJob = (id: string, result: unknown): Effect.Effect<void, StoreError, QueueStore> =>
    Effect.map(this.job(id), (record) =>
      this.finishJob(
        id,
        result,
        Option.match(record, { onNone: () => true, onSome: (r) => Option.isNone(r.result) }),
      ),
    );

  /** Getting ready's marks, by PR and kind, as the store has them: the step's own are not read back. */
  readonly prepMarks = (): Effect.Effect<
    ReadonlyMap<PrNumber, ReadonlyMap<PrepMarkKind, PrepMark>>,
    StoreError,
    QueueStore
  > =>
    Effect.map(
      Effect.flatMap(QueueStore, (q) => q.prepMarks),
      (stored) => {
        const by = new Map<PrNumber, Map<PrepMarkKind, PrepMark>>();
        for (const m of stored) {
          const of = by.get(m.pr as PrNumber) ?? new Map<PrepMarkKind, PrepMark>();
          of.set(m.kind, m);
          by.set(m.pr as PrNumber, of);
        }
        return by;
      },
    );

  /** PR `pr`'s flakes, by head and kind: the store's, with the step's own writes over them. */
  readonly flakesOf = (
    pr: PrNumber,
  ): Effect.Effect<ReadonlyArray<Flake>, StoreError, QueueStore> => {
    const writes = this.flakeWrites;
    return Effect.map(
      Effect.flatMap(QueueStore, (q) => q.flakesOf(pr)),
      (stored) => {
        let rows = [...stored];
        for (const w of writes) {
          if (w.kind === "set" && w.flake.pr === pr) {
            const f = w.flake;
            rows = [...rows.filter((r) => !(r.head === f.head && r.kind === f.kind)), f];
          } else if (w.kind === "drop" && w.pr === pr) {
            rows = rows.filter((r) => !(r.head === w.head && r.kind === w.of));
          } else if (w.kind === "forget" && w.pr === pr) {
            rows = rows.filter((r) => r.kind === "refused");
          }
        }
        return rows.sort((a, b) =>
          a.head === b.head ? (a.kind < b.kind ? -1 : 1) : a.head < b.head ? -1 : 1,
        );
      },
    );
  };

  /** The job `id` as the store has it: the step's own job writes are not read back. */
  readonly job = (id: string): Effect.Effect<Option.Option<JobRecord>, StoreError, QueueStore> =>
    Effect.flatMap(QueueStore, (q) => q.job(id));

  /** Rust's `has_left`, with the step's own events and exits after the store's. */
  readonly hasLeft = (pr: PrNumber): Effect.Effect<boolean, StoreError, RepoStore> => {
    const log = this.log;
    return Effect.gen(function* () {
      const store = yield* RepoStore;
      let left = yield* store.hasLeft(pr);
      let joined = Option.isSome(yield* store.lastEnqueued(pr));
      for (const l of log) {
        if (l.pr !== pr) continue;
        if (l.kind === "event" && l.event === "enqueued") {
          joined = true;
          left = false;
        } else if (l.kind === "exit" && joined) {
          left = true;
        }
      }
      return left;
    });
  };

  /** PR `pr`'s head under `label` and when that labelling was, with the step's own writes. */
  readonly labelling = (
    pr: PrNumber,
    label: string,
  ): Effect.Effect<
    Option.Option<{ readonly head: string; readonly at: Option.Option<number> }>,
    StoreError,
    RepoStore
  > => {
    const own = this.labelHeads.findLast(([n, l]) => n === pr && l === label);
    if (own !== undefined) {
      return Effect.succeed(Option.map(own[2], ([head, at]) => ({ head, at })));
    }
    return Effect.flatMap(RepoStore, (s) => s.labelling(pr, label));
  };

  readonly labelHead = (
    pr: PrNumber,
    label: string,
  ): Effect.Effect<Option.Option<string>, StoreError, RepoStore> => {
    const own = this.labelHeads.findLast(([n, l]) => n === pr && l === label);
    if (own !== undefined) return Effect.succeed(Option.map(own[2], ([head]) => head));
    return Effect.flatMap(RepoStore, (s) => s.labelHead(pr, label));
  };

  // Writes, made as the step commits.

  saveLane(trunk: string, lane: Lane.Lane): void {
    this.lanes.set(trunk, lane);
  }
  deleteLane(trunk: string): void {
    this.lanes.set(trunk, null);
  }
  saveRun(trunk: string, run: unknown): void {
    this.runs.set(trunk, run);
  }
  deleteRun(trunk: string): void {
    this.runs.set(trunk, null);
  }
  /**
   * Commits nothing unless job `id` is still as the step found it, unreported and past `deadline`:
   * a job given more time meanwhile (`Queue.jobExtended`), or that reported, has not timed out.
   */
  whileDue(id: string, deadline: number): void {
    this.due.push([id, deadline]);
  }
  /**
   * Commits nothing if job `id` has reported by the time this commits: a result that came while
   * the step was out asking stands, for the step to take as it is.
   */
  whileUnfinished(id: string): void {
    this.due.push([id, undefined]);
  }

  /** Takes the step's wakeup only if meta `key` is still `value` as it commits. */
  consumeOnlyAt(key: string, value: number): void {
    this.consumeAt = Option.some([key, value]);
  }

  /** Whether the review gate has rows yet to commit with this. */
  rowsPending(prs: ReadonlyArray<PrNumber>): boolean {
    return this.writes.some((w) => prs.includes(w.pr));
  }

  /**
   * Shows GitHub now what the gate filed about `prs`, for a merge about to be asked: only once
   * their rows, if any, are committed, which `rowsPending` says. Shown, it is not shown again.
   */
  showNow(prs: ReadonlyArray<PrNumber>): Effect.Effect<void, GitHubRateLimited, GitHub> {
    const now = this.after.filter((a) => a.prs.some((pr) => prs.includes(pr)));
    // Every PR a write shows, not only `prs`: a stack's pass covers each of its layers.
    if (this.rowsPending(prs) || now.some((a) => this.rowsPending(a.prs))) {
      return Effect.die(new Error("the gate's writes shown before their rows committed"));
    }
    this.after = this.after.filter((a) => !now.includes(a));
    return Effect.forEach(now, (a) => a.write, { discard: true });
  }

  /** The step refused `prs`: nothing held for after its commit is said of them. */
  drop(prs: ReadonlyArray<PrNumber>): void {
    for (const pr of prs) this.dropped.add(pr);
  }

  record(pr: PrNumber, event: string, message: string): void {
    this.log.push({ kind: "event", pr, event, message });
  }
  /** The exit itself; its event is `record`ed before it, as the Rust's `exit` logs it. */
  exit(exit: Omit<Extract<Logged, { kind: "exit" }>, "kind">): void {
    this.log.push({ kind: "exit", ...exit });
  }
  /** `head` under `label`, of a labelling at `labelledAt`: none for a retry mark. */
  setLabelHead(pr: PrNumber, label: string, head: string, labelledAt?: number): void {
    this.labelHeads.push([pr, label, Option.some([head, Option.fromUndefinedOr(labelledAt)])]);
  }
  clearLabelHead(pr: PrNumber, label: string): void {
    this.labelHeads.push([pr, label, Option.none()]);
  }
  /** A GitHub write no step reads back, to make once this commits, after its PR's earlier ones. */
  write(op: Op): void {
    this.ops.push(op);
  }
  /** The queue waits for fork PR `pr`'s pin from `since`, unless it waits already. */
  startForkWait(pr: PrNumber, since: number): void {
    this.waits.push({ kind: "start", pr, since });
  }
  endForkWait(pr: PrNumber): void {
    this.waits.push({ kind: "end", pr });
  }
  /** Ends the waits of the PRs no longer labeled: a new label waits afresh. */
  keepForkWaits(labeled: ReadonlyArray<PrNumber>): void {
    this.waits.push({ kind: "keep", labeled });
  }
  /** The queue merged `pr`: no read takes it in a lane before `until`. */
  rememberMerged(pr: PrNumber, until: number): void {
    this.merges.push([pr, until]);
  }
  /** Forgets the merges remembered until before `now`. */
  forgetMerged(now: number): void {
    this.mergesBefore = Option.some(now);
  }
  /** GitHub's rate limit is used up until `until`: committed with what the step decided. */
  limitUntil(until: number): void {
    this.limit = Math.max(this.limit, until);
  }
  /** Wakes `key` at `at`, or sooner if something set it sooner. */
  arm(key: string, at: number): void {
    this.arms.push([key, at]);
  }
  addJob(job: Parameters<QueueStore["Service"]["addJob"]>[0]): void {
    this.jobs.push({ kind: "add", job });
  }
  /**
   * Job `id` gives way to `job`, which takes the deadline `id` has as this commits: a later one a
   * delivery gave it since the step read it is kept. With `id` gone, nothing is added.
   */
  replaceJob(
    id: string,
    job: Omit<Parameters<QueueStore["Service"]["addJob"]>[0], "deadline">,
  ): void {
    this.jobs.push({ kind: "replace", id, job });
  }
  jobStarted(id: string): void {
    this.jobs.push({ kind: "started", id });
  }
  /**
   * The job `id` ends with `result`, which any later report of the job cannot replace. `unwaited`
   * (the default): its run ended without it, and the sandbox is asked to stop it; else the
   * sandbox answered it at its start.
   */
  finishJob(id: string, result: unknown, unwaited = true): void {
    this.jobs.push({ kind: "finish", id, result, unwaited });
  }
  dropJob(id: string): void {
    this.jobs.push({ kind: "drop", id });
  }
  /** PR `pr`'s job failed now: its first failure, unless one is recorded. */
  noteFailing(trunk: string, pr: PrNumber): void {
    this.failing.push([trunk, pr, true]);
  }
  clearFailing(trunk: string, pr: PrNumber): void {
    this.failing.push([trunk, pr, false]);
  }
  /** Fork PR `pr` spends `n` of the queue: `QueueStore.spendFork`. */
  spendFork(pr: PrNumber, labelled: Option.Option<number>, n: number): void {
    this.spends.push([pr, labelled, n]);
  }
  setMeta(key: string, value: string): void {
    this.metas.push([key, value]);
  }
  /** Sets getting ready's mark of its PR and kind, in place of the one it had. */
  setPrepMark(mark: PrepMark): void {
    this.marks.push([mark.pr as PrNumber, mark.kind, Option.some(mark)]);
  }
  /** Forgets PR `pr`'s mark of `kind`. */
  dropPrepMark(pr: PrNumber, kind: PrepMarkKind): void {
    this.marks.push([pr, kind, Option.none()]);
  }
  /** Sets PR `pr`'s flake of its head and kind, in place of the one it had. */
  setFlake(flake: Flake): void {
    this.flakeWrites.push({ kind: "set", flake });
  }
  /** Forgets PR `pr`'s flake of `head` and kind `of`. */
  dropFlake(pr: PrNumber, head: string, of: FlakeKind): void {
    this.flakeWrites.push({ kind: "drop", pr, head, of });
  }
  /** Forgets what ran again on PR `pr`, and its notes; its refusals stay, being of a head. */
  forgetFlakes(pr: PrNumber): void {
    this.flakeWrites.push({ kind: "forget", pr });
  }
  /** Deletes finished jobs and failures older than `before`. */
  prune(before: number): void {
    this.pruneBefore = Option.some(before);
  }
  /** Lets go the status comment ids of PRs that left the queue before `before`. */
  pruneStickyComments(before: number): void {
    this.stickyBefore = Option.some(before);
  }

  /** Takes in all that `other` holds, as if this had written it: a part that succeeded. */
  absorb(other: Pending): void {
    // The gate's rule holds across the two: a decision of `other`'s for a PR is the later one, and
    // the same decision made in both has its rows and events filed once, as this one filed them.
    // What GitHub is shown of a PR is always the last filed: `other`'s, whatever its key.
    const same = new Set<PrNumber>();
    for (const [pr, key] of other.current) {
      if (this.current.get(pr) === key) same.add(pr);
      else this.supersede(pr);
      this.current.set(pr, key);
    }
    for (const [trunk, lane] of other.lanes) this.lanes.set(trunk, lane);
    for (const [trunk, run] of other.runs) this.runs.set(trunk, run);
    for (const l of other.log) {
      if (!(l.kind === "event" && l.gate === true && same.has(l.pr))) this.log.push(l);
    }
    this.labelHeads.push(...other.labelHeads);
    this.ops.push(...other.ops);
    this.merges.push(...other.merges);
    this.waits.push(...other.waits);
    this.limit = Math.max(this.limit, other.limit);
    this.arms.push(...other.arms);
    this.jobs.push(...other.jobs);
    this.failing.push(...other.failing);
    this.spends.push(...other.spends);
    this.metas.push(...other.metas);
    this.marks.push(...other.marks);
    this.flakeWrites.push(...other.flakeWrites);
    for (const w of other.writes) if (!same.has(w.pr)) this.writes.push(w);
    for (const a of other.after) {
      this.after = [...this.after.filter((b) => !b.prs.some((pr) => a.prs.includes(pr))), a];
    }
    for (const pr of other.dropped) this.dropped.add(pr);
    const later = (a: Option.Option<number>, b: Option.Option<number>) =>
      Option.isNone(b)
        ? a
        : Option.some(
            Math.max(
              Option.getOrElse(a, () => 0),
              b.value,
            ),
          );
    this.mergesBefore = later(this.mergesBefore, other.mergesBefore);
    this.pruneBefore = later(this.pruneBefore, other.pruneBefore);
    this.stickyBefore = later(this.stickyBefore, other.stickyBefore);
  }

  /**
   * Commits it all in one transaction, taking the wakeup the step ran for if it is still set for
   * `consumed`, then tells analytics, and asks the sandbox to stop each job a run ended without.
   */
  commit(
    consumed: Option.Option<readonly [string, number]>,
  ): Effect.Effect<
    Option.Option<number>,
    StoreError,
    RepoStore | QueueStore | Analytics | GitHub | Sandbox
  > {
    const self = this;
    return Effect.gen(function* () {
      const store = yield* RepoStore;
      const q = yield* QueueStore;
      const analytics = yield* Analytics;
      /** The jobs this commit ended, which their runs ended without. */
      let stopped: Array<string> = [];
      const stood = yield* store.transaction(
        Effect.gen(function* () {
          stopped = [];
          // A time-out, or an ending of the step's own, stands only while its job is as the step
          // read it: one given more time since, or that has reported, is read again, and a result
          // is taken before a deadline or a step's own.
          for (const [id, deadline] of self.due) {
            const job = yield* q.job(id);
            if (
              Option.exists(
                job,
                (r) =>
                  Option.isSome(r.result) || (deadline !== undefined && r.deadline !== deadline),
              )
            )
              return false;
          }
          const unchanged = yield* Option.match(self.consumeAt, {
            onNone: () => Effect.succeed(true),
            onSome: ([key, value]) => Effect.map(metaNumber(key), (now) => now === value),
          });
          if (Option.isSome(consumed) && unchanged) yield* q.consume(...consumed.value);
          for (const w of self.writes) yield* w.write;
          for (const [trunk, lane] of self.lanes) {
            if (lane === null) yield* store.deleteLane(trunk);
            else yield* store.saveLane(trunk, lane);
          }
          for (const [trunk, run] of self.runs) {
            if (run === null) yield* q.deleteRun(trunk);
            else yield* q.saveRun(trunk, run);
          }
          for (const j of self.jobs) {
            switch (j.kind) {
              case "add":
                yield* q.addJob(j.job);
                break;
              case "started":
                yield* q.jobStarted(j.id);
                break;
              case "replace": {
                const was = yield* q.job(j.id);
                if (Option.isNone(was)) break;
                yield* q.addJob({ ...j.job, deadline: was.value.deadline });
                yield* q.deleteJob(j.id);
                break;
              }
              case "finish":
                // Asked to stop only if this commit ended it: one that reported first keeps its result.
                if ((yield* q.finishJob(j.id, j.result, self.now)) && j.unwaited)
                  stopped.push(j.id);
                break;
              case "drop":
                yield* q.deleteJob(j.id);
                break;
            }
          }
          let i = 0;
          for (const l of self.log) {
            if (l.kind === "event") {
              yield* store.record(l.pr, l.event, l.message, self.now, `${self.key}:${i++}`);
            } else {
              yield* store.recordExit(
                l.trunk,
                l.pr,
                l.outcome,
                l.detail,
                l.head,
                l.summary,
                self.now,
              );
            }
          }
          // A run this commit starts acts for each PR's enqueue standing now, unless it ended:
          // the records above may hold either (`Enqueues`).
          for (const [trunk, run] of self.runs) {
            const enqueues = (run as { enqueues?: Enqueues } | null)?.enqueues;
            if (enqueues === undefined || !enqueues.some(([, seq]) => seq === null)) continue;
            const standing: Array<readonly [PrNumber, number | null]> = [];
            for (const [pr, seq] of enqueues) {
              const now = seq ?? Option.getOrNull(yield* store.enqueueSeq(pr));
              const open = now !== null && !(yield* store.enqueueEnded(pr, now));
              standing.push([pr, open ? now : null]);
            }
            yield* q.saveRun(trunk, { ...(run as object), enqueues: standing });
          }
          for (const [pr, label, head] of self.labelHeads) {
            yield* Option.match(head, {
              onNone: () => store.clearLabelHead(pr, label),
              onSome: ([sha, at]) => store.setLabelHead(pr, label, sha, Option.getOrUndefined(at)),
            });
          }
          // A status comment shows its last write only: one GitHub refused gives way to the next.
          for (const op of self.ops) {
            yield* q.enqueue({ pr: op.pr, op, replaces: "comment" }, self.now);
          }
          for (const w of self.waits) {
            if (w.kind === "start") yield* q.startForkWait(w.pr, w.since);
            else if (w.kind === "end") yield* q.endForkWait(w.pr);
            else yield* q.keepForkWaits(w.labeled);
          }
          for (const [pr, until] of self.merges) yield* q.rememberMerged(pr, until);
          if (Option.isSome(self.mergesBefore)) yield* q.forgetMerged(self.mergesBefore.value);
          if (self.limit > 0) yield* limitUntil(self.limit);
          for (const [key, at] of self.arms) yield* q.armBy(key, at);
          // The writes go out after the commit; their wakeup sees them out if that is cut short.
          if (self.ops.length > 0) yield* q.armBy("outbox", self.now);
          for (const [trunk, pr, on] of self.failing) {
            if (on) yield* q.noteFailing(trunk, pr, self.now);
            else yield* q.clearFailing(trunk, pr);
          }
          for (const [pr, labelled, n] of self.spends) yield* q.spendFork(pr, labelled, n);
          for (const [key, value] of self.metas) yield* store.setMeta(key, value);
          for (const [pr, kind, mark] of self.marks) {
            if (Option.isSome(mark)) yield* q.setPrepMark(mark.value);
            else yield* q.deletePrepMark(pr, kind);
          }
          for (const w of self.flakeWrites) {
            if (w.kind === "set") yield* q.setFlake(w.flake);
            else if (w.kind === "drop") yield* q.deleteFlake(w.pr, w.head, w.of);
            else yield* q.forgetFlakes(w.pr);
          }
          // A PR that leaves the queue, whichever way, takes what ran again on it and its notes
          // with it: read, as a merge's comment reads them, before now.
          for (const l of self.log) if (l.kind === "exit") yield* q.forgetFlakes(l.pr);
          if (Option.isSome(self.pruneBefore)) {
            yield* q.pruneJobs(self.pruneBefore.value);
            yield* q.pruneFailing(self.pruneBefore.value);
          }
          if (Option.isSome(self.stickyBefore))
            yield* q.pruneStickyComments(self.stickyBefore.value);
          return true;
        }),
      );
      self.stood = stood;
      // Nothing of it was written: the lane's wakeup stays due, and its next step reads the job again.
      if (!stood) return Option.none();
      for (const l of self.log) {
        if (l.kind === "event") yield* analytics.queueEvent(l.pr, l.event);
        else yield* analytics.queueExit(l.pr, l.outcome, l.reason);
      }
      // The jobs a run ended without, now the ending stands.
      if (stopped.length > 0) {
        const sandbox = yield* Sandbox;
        for (const id of stopped) yield* sandbox.cancel(id);
      }
      // The review gate's writes on GitHub: only now, after what they show has committed, and
      // none of a PR the step refused, or ended: ejected, let go or merged.
      const ended = new Set<PrNumber>(self.dropped);
      for (const l of self.log) if (l.kind === "exit") ended.add(l.pr);
      for (const { prs, write } of self.after) {
        if (prs.some((pr) => ended.has(pr))) continue;
        const made = yield* Effect.result(write);
        if (made._tag === "Failure") {
          const until = DateTime.toEpochMillis(made.failure.until);
          yield* store.transaction(limitUntil(until));
          return Option.some(until);
        }
      }
      return Option.none();
    });
  }
}
