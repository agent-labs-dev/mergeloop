// What one step writes, held until it commits. A step reads GitHub and the store, decides, and
// commits everything it decided in one transaction: the lanes, the runs, the jobs, the events and
// exits, the GitHub writes to make, the next wakeups, and its failures. Nothing a step writes to
// the database goes around it. GitHub is never awaited inside the transaction, as a Durable
// Object's input gate requires. Reads of what the step itself wrote go through here, so it sees
// its own writes before they commit.
import { Lane, type PrNumber } from "@mergeloop/core";
import {
  type Baseline,
  type JobRecord,
  type LabelEffect,
  QueueStore,
  RepoStore,
  type StoreError,
} from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Reads } from "./Labels.ts";
import { limitUntil, metaNumber } from "./Meta.ts";
import type { Op } from "./Outbox.ts";
import { Analytics } from "./Seams.ts";

type Logged =
  | {
      readonly kind: "event";
      readonly pr: PrNumber;
      readonly event: string;
      readonly message: string;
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
      /** Whether it ends the PR's enqueue, the one open as it commits: not for one never queued. */
      readonly ends: boolean;
    };

type JobWrite =
  | {
      readonly kind: "add";
      readonly job: Parameters<QueueStore["Service"]["addJob"]>[0];
    }
  | { readonly kind: "started"; readonly id: string }
  | { readonly kind: "finish"; readonly id: string; readonly result: unknown };

type LabelWrite = Extract<Op, { op: "label" }>;

/** Whether `o`, a write of the step's or a stored one, is a label write of `label` on `pr`. */
const isWrite = (o: { readonly op: string }, pr: number, label: string): boolean =>
  o.op === "label" && (o as LabelWrite).pr === pr && (o as LabelWrite).label === label;

/** The queue's stored writes of `label` on `pr`, in order. */
const writesOf = (effects: ReadonlyArray<LabelEffect>, pr: number, label: string) =>
  effects
    .filter((e) => isWrite(e.op as { readonly op: string }, pr, label))
    .sort((a, b) => a.seq - b.seq);

const encodeLane = Schema.encodeSync(Lane.Lane);
const encodeEntry = Schema.encodeSync(Lane.Entry);
const encodeMerge = Schema.encodeSync(Lane.PendingMerge);

/** The PRs of a run as stored (`Run.ts`'s `LaneRun`, encoded): its unit's layers, or its merge's. */
export const runPrs = (run: unknown): ReadonlyArray<number> => {
  const r = run as
    | {
        readonly unit?: {
          readonly number?: number;
          readonly layers?: ReadonlyArray<{ readonly number: number }>;
        };
        readonly merge?: { readonly number?: number; readonly prs?: ReadonlyArray<number> };
      }
    | null
    | undefined;
  return [
    ...(r?.unit?.number === undefined ? [] : [r.unit.number]),
    ...(r?.unit?.layers?.map((l) => l.number) ?? []),
    ...(r?.merge?.number === undefined ? [] : [r.merge.number]),
    ...(r?.merge?.prs ?? []),
  ];
};

/** Whether two lanes are the same, as the Rust's derived `PartialEq`. */
export const sameLane = (a: Lane.Lane, b: Lane.Lane): boolean =>
  JSON.stringify(encodeLane(a)) === JSON.stringify(encodeLane(b));

/**
 * A commit refused for what its step decided of `prs`: a check of the commit (`check`) found it
 * wrong. The step is done again without them (`Pending.aside`): they stay as they were this time,
 * their events say why, and every other PR goes on. Only a step that fails so again fails.
 */
export class SetAside extends Schema.TaggedError<SetAside>()("SetAside", {
  prs: Schema.Array(Schema.Number),
  check: Schema.String,
}) {
  override get message(): string {
    return `${this.prs.map((n) => `#${n}`).join(", ")} set aside: ${this.check}`;
  }
  /** `more` after `before`: every PR either named, and each check. */
  static joined(before: SetAside | undefined, more: SetAside): SetAside {
    if (before === undefined) return more;
    return new SetAside({
      prs: [...new Set([...before.prs, ...more.prs])],
      check: `${before.check}; ${more.check}`,
    });
  }
}

/** How much longer than the steps' own records a PR's count of label events is kept. */
export const LABEL_COUNTS_LONGER = 29 * 24 * 60 * 60 * 1000;

export class Pending {
  private readonly lanes = new Map<string, Lane.Lane | null>();
  private readonly runs = new Map<string, unknown>();
  private readonly log: Array<Logged> = [];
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
  private readonly metas: Array<readonly [string, string]> = [];
  /** The meta key and value the wakeup is taken only at: none came since the step read it. */
  private consumeAt: Option.Option<readonly [string, number]> = Option.none();
  private pruneBefore: Option.Option<number> = Option.none();

  /** Each label write's baseline, by the write: where its PR's history stood when it was decided. */
  private readonly baselines = new Map<Op, Baseline | undefined>();

  constructor(
    /** What the effect keys of its events start with: the same for a replay of the step. */
    readonly key: string,
    readonly now: number,
    /** What the step's reads showed of each PR's label history: where its label writes stand. */
    readonly reads: Reads = new Reads(),
    /**
     * The PRs a check set aside (`SetAside`): the step decides nothing of them, and each lane
     * entry holding one stays as it was (`Loop.withheld`).
     */
    readonly aside: ReadonlySet<number> = new Set(),
  ) {}

  /** This step is `refused`'s again, without its PRs: each one's events say which check. */
  setAsideFor(refused: SetAside): void {
    for (const n of refused.prs) {
      this.record(n as PrNumber, "set-aside", `left as it was this time: ${refused.check}`);
    }
  }

  /** The PRs this step's read held out (`Loop.withheld`): nothing of them may commit. */
  private readonly heldOut = new Set<number>();
  /** This step's read held `prs` out. */
  hold(prs: Iterable<number>): void {
    for (const n of prs) this.heldOut.add(n);
  }
  /** Whether nothing of PR `n` may be decided in this step: held out by its read, or set aside. */
  off(n: number): boolean {
    return this.heldOut.has(n) || this.aside.has(n);
  }

  /**
   * Nothing of a PR held out or set aside commits: no event (but a set-aside's own), exit, label
   * write, comment, count, head, failure, spend, wait, merge, job, entry or run of it changes.
   * Any otherwise sets those PRs aside, as a check of the commit does (`SetAside`): the step that
   * decided them too early is refused.
   */
  private untouched(): Effect.Effect<void, StoreError | SetAside, RepoStore | QueueStore> {
    const self = this;
    return Effect.gen(function* () {
      const off = (n: number | undefined) => n !== undefined && self.off(n);
      const touched = new Set<number>();
      const mark = (n: number | undefined) => {
        if (n !== undefined && off(n)) touched.add(n);
      };
      for (const l of self.log) {
        if (l.kind === "event" && l.event === "set-aside" && self.aside.has(l.pr)) continue;
        mark(l.pr);
      }
      for (const op of self.ops) {
        mark(op.pr);
        mark((op as { readonly layer?: number }).layer);
      }
      for (const [pr] of self.labelHeads) mark(pr);
      // An entry's error time runs while it is held out (`Loop.failingFor`): a note is no
      // decision about it; clearing it is one.
      for (const [, pr, on] of self.failing) if (!on) mark(pr);
      for (const [pr] of self.spends) mark(pr);
      for (const [pr] of self.merges) mark(pr);
      for (const w of self.waits) if (w.kind !== "keep") mark(w.pr);
      for (const j of self.jobs) if (j.kind === "add") mark(j.job.pr);
      if (self.heldOut.size + self.aside.size > 0) {
        const store = yield* RepoStore;
        const q = yield* QueueStore;
        const entryOf = (lane: Lane.Lane | null, n: number) =>
          JSON.stringify(
            Option.map(
              Option.fromUndefinedOr(
                lane?.entries.find((e) => e.number === n || Lane.prs(e).includes(n)),
              ),
              (e) => encodeEntry(e),
            ),
          );
        for (const [trunk, lane] of self.lanes) {
          const before = yield* store.loadLane(trunk);
          for (const n of [...self.heldOut, ...self.aside]) {
            if (off(n) && entryOf(before, n) !== entryOf(lane, n)) touched.add(n);
          }
          const merging = (l: Lane.Lane | null) =>
            JSON.stringify(
              Option.getOrUndefined(Option.map(l?.merging ?? Option.none(), encodeMerge)),
            );
          if (merging(before) !== merging(lane)) {
            for (const l of [before, lane]) {
              for (const m of Option.toArray(l?.merging ?? Option.none())) {
                for (const n of [m.number, ...m.prs]) mark(n);
              }
            }
          }
        }
        for (const [trunk, run] of self.runs) {
          const stored = Option.getOrUndefined(yield* q.run(trunk));
          if (JSON.stringify(stored) === JSON.stringify(run)) continue;
          for (const n of [...runPrs(stored), ...runPrs(run)]) mark(n);
        }
      }
      if (touched.size > 0) {
        return yield* new SetAside({
          prs: [...touched],
          check: "a decision about a PR this step held out",
        });
      }
    });
  }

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
  /** Takes the step's wakeup only if meta `key` is still `value` as it commits. */
  consumeOnlyAt(key: string, value: number): void {
    this.consumeAt = Option.some([key, value]);
  }

  record(pr: PrNumber, event: string, message: string): void {
    this.log.push({ kind: "event", pr, event, message });
  }
  /** The PRs whose merge GitHub has yet to confirm: each leaves its lane, its enqueue open. */
  private readonly unsettled = new Set<PrNumber>();
  /** PR `pr` leaves its lane merged, unconfirmed: the tick ends its enqueue once GitHub says. */
  settling(pr: PrNumber): void {
    this.unsettled.add(pr);
  }
  /** Whether the step recorded an exit of PR `pr`. */
  ended(pr: PrNumber): boolean {
    return this.log.some((l) => l.kind === "exit" && l.pr === pr);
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
  /**
   * A label of `pr` to put on or take off once the step has committed (`Outbox.ts`), decided from
   * the step's last read of it: its baseline.
   */
  label(pr: PrNumber, change: "add" | "remove", label: string): void {
    const op: Op = { op: "label", pr, change, label };
    this.ops.push(op);
    this.baselines.set(op, this.reads.baseline(pr));
  }
  /** The label writes this step queued, in order: what its own later reads are shown. */
  get labelWrites(): ReadonlyArray<Extract<Op, { op: "label" }>> {
    return this.ops.filter((o): o is Extract<Op, { op: "label" }> => o.op === "label");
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
  jobStarted(id: string): void {
    this.jobs.push({ kind: "started", id });
  }
  /** The job `id` ends with `result`, which any later report of the job cannot replace. */
  finishJob(id: string, result: unknown): void {
    this.jobs.push({ kind: "finish", id, result });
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
    for (const [trunk, lane] of other.lanes) this.lanes.set(trunk, lane);
    for (const [trunk, run] of other.runs) this.runs.set(trunk, run);
    for (const x of other.log) this.log.push(x);
    for (const x of other.labelHeads) this.labelHeads.push(x);
    for (const x of other.ops) this.ops.push(x);
    for (const [op, after] of other.baselines) this.baselines.set(op, after);
    for (const n of other.unsettled) this.unsettled.add(n);
    for (const n of other.heldOut) this.heldOut.add(n);
    for (const x of other.merges) this.merges.push(x);
    for (const x of other.waits) this.waits.push(x);
    this.limit = Math.max(this.limit, other.limit);
    for (const x of other.arms) this.arms.push(x);
    for (const x of other.jobs) this.jobs.push(x);
    for (const x of other.failing) this.failing.push(x);
    for (const x of other.spends) this.spends.push(x);
    for (const x of other.metas) this.metas.push(x);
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
   * Every ending is whole, checked as the step commits, once its exits and lanes are written: a
   * PR of a lane it writes is in no other entry of any lane; a PR whose enqueue the step ended is
   * in no lane's entry; and each PR it took out of a lane (`before`, its lanes as they were) has
   * no enqueue left open. Any otherwise sets aside the PRs it names (`SetAside`): nothing of the
   * step is stored, and it is done again without them.
   */
  private wholeEndings(
    before: ReadonlyMap<string, Lane.Lane>,
  ): Effect.Effect<void, StoreError | SetAside, RepoStore> {
    const log = this.log;
    const unsettled = this.unsettled;
    return Effect.gen(function* () {
      if (before.size === 0 && !log.some((l) => l.kind === "exit")) return;
      const store = yield* RepoStore;
      const lanes = yield* store.lanes;
      const held = new Set(lanes.flatMap((l) => l.lane.entries.flatMap((e) => Lane.prs(e))));
      const wrong: Array<readonly [PrNumber, string]> = [];
      // A PR is in one entry of one lane: no lane this step writes holds one another entry holds.
      const holders = new Map<PrNumber, Array<string>>();
      for (const l of lanes) {
        for (const e of l.lane.entries) {
          for (const n of Lane.prs(e)) {
            holders.set(n, [...(holders.get(n) ?? []), `${l.trunk}:${e.number}`]);
          }
        }
      }
      for (const l of lanes.filter((l) => before.has(l.trunk))) {
        for (const n of l.lane.entries.flatMap((e) => Lane.prs(e))) {
          const of = holders.get(n) ?? [];
          if (of.length > 1) {
            wrong.push([n, `#${n} in ${of.join(" and ")}: a PR is in one entry of one lane`]);
          }
        }
      }
      for (const [i, l] of log.entries()) {
        // A PR may join again in the step that ended it, as a layer gone from its stack: then
        // the entry it is in is of its new enqueue.
        const again = log.some(
          (o, j) => j > i && o.kind === "event" && o.pr === l.pr && o.event === "enqueued",
        );
        if (l.kind === "exit" && l.ends && held.has(l.pr) && !again) {
          wrong.push([
            l.pr,
            `#${l.pr} ${l.outcome}, and still in a lane: an ending left its entry`,
          ]);
        }
      }
      for (const [trunk, lane] of before) {
        for (const n of lane.entries.flatMap((e) => Lane.prs(e))) {
          if (held.has(n) || unsettled.has(n) || Option.isNone(yield* store.openEnqueue(n))) {
            continue;
          }
          wrong.push([
            n,
            `#${n} out of the ${trunk} lane with no exit: an entry left without its end`,
          ]);
        }
      }
      if (wrong.length > 0) {
        return yield* new SetAside({
          prs: [...new Set(wrong.map(([n]) => n))],
          check: [...new Set(wrong.map(([, why]) => why))].join("; "),
        });
      }
    });
  }

  /**
   * Where the step takes label `op.label` off PR `op.pr`, the queue's own writes putting it on that
   * are not made yet go too, the step's earlier ones and the stored ones: one on its way never lands
   * after the step took it off, as on main, where it was on already and came off.
   */
  private retireBehind(
    op: LabelWrite,
    effects: ReadonlyArray<LabelEffect>,
  ): Effect.Effect<void, StoreError, QueueStore> {
    const self = this;
    return Effect.gen(function* () {
      const at = self.ops.indexOf(op);
      for (let i = at - 1; i >= 0; i--) {
        const o = self.ops[i] as { readonly op: string };
        if (isWrite(o, op.pr, op.label) && (o as LabelWrite).change === "add")
          self.ops.splice(i, 1);
      }
      const unmade = writesOf(effects, op.pr, op.label).filter(
        (e) =>
          (e.op as LabelWrite).change === "add" &&
          Option.isNone(e.delivered) &&
          Option.isNone(e.settled),
      );
      yield* (yield* QueueStore).settle(
        unmade.map((e) => e.seq),
        self.now,
      );
    });
  }

  /**
   * Commits it all in one transaction, taking the wakeup the step ran for if it is still set for
   * `consumed`, then tells analytics.
   */
  commit(
    consumed: Option.Option<readonly [string, number]>,
  ): Effect.Effect<void, StoreError | SetAside, RepoStore | QueueStore | Analytics> {
    const self = this;
    return Effect.gen(function* () {
      const store = yield* RepoStore;
      const q = yield* QueueStore;
      const analytics = yield* Analytics;
      yield* store.transaction(
        Effect.gen(function* () {
          yield* self.untouched();
          const unchanged = yield* Option.match(self.consumeAt, {
            onNone: () => Effect.succeed(true),
            onSome: ([key, value]) => Effect.map(metaNumber(key), (now) => now === value),
          });
          if (Option.isSome(consumed) && unchanged) yield* q.consume(...consumed.value);
          // The events first: an enqueue's `enqueued` event, which its exit will name, before any
          // exit of the step names the enqueue it ends.
          let i = 0;
          for (const l of self.log) {
            // A standing condition is said once: a `set-aside` that says what the PR's last one
            // said is not said again, tick after tick.
            if (l.kind === "event") {
              const key = `set-aside:${l.pr}`;
              const said = yield* store.meta(key);
              if (l.event === "set-aside") {
                if (Option.contains(said, l.message)) continue;
                yield* store.setMeta(key, l.message);
              } else if (Option.exists(said, (m) => m !== "")) {
                // Anything else said of it ends the condition: said again if it comes back.
                yield* store.setMeta(key, "");
              }
            }
            if (l.kind === "event") {
              yield* store.record(l.pr, l.event, l.message, self.now, `${self.key}:${i++}`);
            } else {
              // An exit that ends an enqueue names its open one. With none open, its last has its
              // exit already: a second sets the PR aside (`recordExit` refuses one too). A PR with
              // no enqueue at all (a lane kept from before enqueues were recorded) names none.
              const open = l.ends ? yield* store.openEnqueue(l.pr) : Option.none<number>();
              const named = l.ends && Option.isNone(open) ? yield* store.lastEnqueue(l.pr) : open;
              if (l.ends && Option.isNone(open) && Option.isSome(named)) {
                return yield* new SetAside({
                  prs: [l.pr],
                  check: `#${l.pr} ${l.outcome}: a second exit of the enqueue it ends`,
                });
              }
              yield* store.recordExit(
                l.trunk,
                l.pr,
                l.outcome,
                l.detail,
                l.head,
                l.summary,
                self.now,
                named,
              );
            }
          }
          const before = new Map<string, Lane.Lane>();
          for (const [trunk] of self.lanes) before.set(trunk, yield* store.loadLane(trunk));
          for (const [trunk, lane] of self.lanes) {
            if (lane === null) yield* store.deleteLane(trunk);
            else yield* store.saveLane(trunk, lane);
          }
          yield* self.wholeEndings(before);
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
              case "finish":
                yield* q.finishJob(j.id, j.result, self.now);
                break;
            }
          }
          for (const [pr, label, head] of self.labelHeads) {
            yield* Option.match(head, {
              onNone: () => store.clearLabelHead(pr, label),
              onSome: ([sha, at]) => store.setLabelHead(pr, label, sha, Option.getOrUndefined(at)),
            });
          }
          // A label the step takes off retires the queue's own on its way (`retireBehind`).
          const effects = yield* q.labelEffects;
          for (const op of self.labelWrites) {
            if (op.change === "remove") yield* self.retireBehind(op, effects);
          }
          // The billing counts after the GitHub writes: nothing waits on them.
          const ordered = [
            ...self.ops.filter((o) => o.op !== "billing"),
            ...self.ops.filter((o) => o.op === "billing"),
          ];
          const known = yield* q.labelReads([
            ...new Set(
              self.labelWrites
                .filter((op) => self.baselines.get(op) === undefined)
                .map((o) => o.pr),
            ),
          ]);
          for (const op of ordered) {
            switch (op.op) {
              // A status comment shows its last write only: one GitHub refused gives way to the next.
              case "comment":
                yield* q.enqueue({ pr: op.pr, op, replaces: "comment" }, self.now);
                break;
              // A label write is the step's decision, placed by the read it was decided from; one
              // decided with no read of its PR in this step, by the queue's last read of it. With
              // neither, the step decides no write of that PR: it is set aside.
              case "label": {
                const after = self.baselines.get(op) ?? known.get(op.pr);
                if (after === undefined) {
                  return yield* new SetAside({
                    prs: [op.pr],
                    check: `#${op.pr}'s label write has no count of its label history to stand on`,
                  });
                }
                yield* q.enqueue({ pr: op.pr, op, label: { decided: self.now, after } }, self.now);
                break;
              }
              // A count of an enqueue this commit made.
              case "billing":
                yield* q.enqueue({ pr: op.pr, op }, self.now);
                break;
            }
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
          if (Option.isSome(self.pruneBefore)) {
            yield* q.pruneJobs(self.pruneBefore.value);
            yield* q.pruneFailing(self.pruneBefore.value);
            yield* q.pruneLabelWrites(self.pruneBefore.value);
            // A PR's count of label events goes once no read has seen it for a month: every PR the
            // queue holds or decides of is read each tick.
            yield* q.pruneLabelReads(self.pruneBefore.value - LABEL_COUNTS_LONGER);
          }
          if (Option.isSome(self.stickyBefore))
            yield* q.pruneStickyComments(self.stickyBefore.value);
        }),
      );
      for (const l of self.log) {
        if (l.kind === "event") yield* analytics.queueEvent(l.pr, l.event);
        else yield* analytics.queueExit(l.pr, l.outcome, l.reason);
      }
    });
  }
}
