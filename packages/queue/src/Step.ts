// What one step writes, held until it commits. A step reads GitHub and the store, decides, and
// commits everything it decided in one transaction: the lanes, the runs, the events and exits,
// the GitHub writes to make, and the next wakeups. GitHub is never awaited inside the
// transaction, as a Durable Object's input gate requires. Reads of what the step itself wrote go
// through here, so it sees its own writes before they commit.
import { Lane, type PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore, type StoreError } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Op } from "./Outbox.ts";
import { Analytics, RepoStatus } from "./Seams.ts";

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
    };

const encodeLane = Schema.encodeSync(Lane.Lane);

/** Whether two lanes are the same, as the Rust's derived `PartialEq`. */
export const sameLane = (a: Lane.Lane, b: Lane.Lane): boolean =>
  JSON.stringify(encodeLane(a)) === JSON.stringify(encodeLane(b));

export class Pending {
  private readonly lanes = new Map<string, Lane.Lane | null>();
  private readonly runs = new Map<string, unknown>();
  private readonly log: Array<Logged> = [];
  private readonly labelHeads: Array<readonly [PrNumber, string, string]> = [];
  private readonly ops: Array<Op> = [];
  private readonly arms: Array<readonly [string, number]> = [];
  private readonly failingCleared: Array<readonly [string, PrNumber]> = [];
  private configError: Option.Option<Option.Option<string>> = Option.none();
  private readonly metas: Array<readonly [string, string]> = [];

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

  readonly labelHead = (
    pr: PrNumber,
    label: string,
  ): Effect.Effect<Option.Option<string>, StoreError, RepoStore> => {
    const own = this.labelHeads.findLast(([n, l]) => n === pr && l === label);
    if (own !== undefined) return Effect.succeedSome(own[2]);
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
  record(pr: PrNumber, event: string, message: string): void {
    this.log.push({ kind: "event", pr, event, message });
  }
  /** The exit itself; its event is `record`ed before it, as the Rust's `exit` logs it. */
  exit(exit: Omit<Extract<Logged, { kind: "exit" }>, "kind">): void {
    this.log.push({ kind: "exit", ...exit });
  }
  setLabelHead(pr: PrNumber, label: string, head: string): void {
    this.labelHeads.push([pr, label, head]);
  }
  write(op: Op): void {
    this.ops.push(op);
  }
  /** Wakes `key` at `at`, or sooner if something set it sooner. */
  arm(key: string, at: number): void {
    this.arms.push([key, at]);
  }
  clearFailing(trunk: string, pr: PrNumber): void {
    this.failingCleared.push([trunk, pr]);
  }
  setMeta(key: string, value: string): void {
    this.metas.push([key, value]);
  }
  setConfigError(error: Option.Option<string>): void {
    this.configError = Option.some(error);
  }

  /** The kinds of the events of `pr` this step recorded, in order. */
  recorded(pr: PrNumber): ReadonlyArray<string> {
    return this.log.flatMap((l) => (l.pr === pr && l.kind === "event" ? [l.event] : []));
  }

  /**
   * Commits it all in one transaction, taking the wakeup the step ran for if it is still set for
   * `consumed`, then tells analytics. Whether the outbox has writes to make.
   */
  commit(
    consumed: Option.Option<readonly [string, number]>,
  ): Effect.Effect<boolean, StoreError, RepoStore | QueueStore | RepoStatus | Analytics> {
    const self = this;
    return Effect.gen(function* () {
      const store = yield* RepoStore;
      const q = yield* QueueStore;
      const status = yield* RepoStatus;
      const analytics = yield* Analytics;
      yield* store.transaction(
        Effect.gen(function* () {
          if (Option.isSome(consumed)) yield* q.consume(...consumed.value);
          for (const [trunk, lane] of self.lanes) {
            if (lane === null) yield* store.deleteLane(trunk);
            else yield* store.saveLane(trunk, lane);
          }
          for (const [trunk, run] of self.runs) {
            if (run === null) yield* q.deleteRun(trunk);
            else yield* q.saveRun(trunk, run);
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
          for (const [pr, label, head] of self.labelHeads)
            yield* store.setLabelHead(pr, label, head);
          for (const op of self.ops) yield* q.enqueue(op, self.now);
          for (const [key, at] of self.arms) yield* q.armBy(key, at);
          for (const [trunk, pr] of self.failingCleared) yield* q.clearFailing(trunk, pr);
          for (const [key, value] of self.metas) yield* store.setMeta(key, value);
          if (Option.isSome(self.configError)) yield* status.setConfigError(self.configError.value);
        }),
      );
      for (const l of self.log) {
        if (l.kind === "event") yield* analytics.queueEvent(l.pr, l.event);
        else yield* analytics.queueExit(l.pr, l.outcome, l.reason);
      }
      return self.ops.length > 0;
    });
  }
}
