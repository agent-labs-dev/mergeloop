// A stack's rebase as a record and its transitions, pure: the Rust's `rebase_layers`
// (`crates/mergepatrol/src/queue.rs`) as one runner job of each layer, bottom to top, each started
// once the one below is delivered. What must be true on GitHub and at the runner follows from the
// record alone (`owed`). The driver (`stackRun.ts`) runs one step of a run at a time, under the
// run's lock: it writes each transition, then makes what the record owes true in order, writing
// each action's completion before the next begins. A step that dies part-way leaves a record that
// owes exactly what is left; the next step of the run (a replay, a delivery, the sweep) finishes it.
//
// - `running`: a layer is to be asked, asked (`inFlight`), or the next is to be found. Each layer
//   a job created has a restack ref the record owes at its commit; a layer kept as it was has one
//   only once a layer above is asked, which goes onto it, made before that layer is asked. Every
//   ref is kept until the run is told, so each commit the run created is held by a ref until the
//   branches move to it; a stack already up to date makes none.
// - `ending`: every layer created, or one failed: the outcome is held and told (`ended`, which
//   moves the branches of a created run) until a telling returned, so at least once. A failed
//   run's refs are owed gone at once: nothing moves to them.
// - `done`: told, every ref owed gone. `cancelled`: the queue no longer waits.
// - A layer owed a stop (`stop`): the runner is asked to stop it until it says it has stopped, or
//   never ran. A cancel owes it; so does an asking that finds the runner holding another request
//   under the layer's name, which is ours from an earlier asking: stopped before the run ends.
//
// A ref owed gone stays owed until GitHub says it is gone. A record is forgotten only with the
// queue's own job row, never because it is settled: a replayed start finds it, and changes nothing.
import type { JobResult } from "@mergeloop/queue";
import type { Delivered } from "./contract.ts";
import { FIRST, type Variant } from "./request.ts";
import { advance, fromBottom, restackAbove, type StackProgress } from "./stack.ts";

/** The layer the run asks the runner for: its place, PR, how it is asked, its digest. */
export interface InFlight {
  readonly index: number;
  readonly layer: number;
  readonly variant: Variant;
  /** The digest of the request, as the runner keys a request: a delivery is of this one. */
  readonly digest: string;
  /** Whether the workspace's credential was a ChatGPT login: kept, so a replay asks the same. */
  readonly onPlan: boolean;
  /** The runner has taken it, or attached to it. */
  readonly asked: boolean;
}

/** A layer's job the runner is to stop, by its name. */
export interface Stop {
  readonly layer: number;
  readonly variant: Variant;
}

/** A restack ref the run owes, at a commit; `made` once GitHub holds it. */
export interface OwedRef {
  readonly ref: string;
  readonly sha: string;
  readonly made: boolean;
}

/**
 * What the run is for: the stack's rebase (`beforeFix`: of the whole stack, as a fix of its
 * bottom behind the trunk is), or a fix or a re-check of layer `index`, then the layers above it
 * restacked onto what it created.
 */
export type StackTask =
  | { readonly kind: "rebase"; readonly beforeFix: boolean }
  | { readonly kind: "fix" | "recheck"; readonly index: number };

export const REBASE: StackTask = { kind: "rebase", beforeFix: false };

/** The commit a fix or a re-check created on layer `index`, held at its restack ref. */
export interface Fixed {
  readonly index: number;
  readonly sha: string;
}

/** How a run ended, for the next step to move the branches or name the failure. */
export type StackOutcome =
  | {
      readonly kind: "created";
      /** The trunk's head the bottom layer went onto. */
      readonly trunkSha: string;
      readonly heads: ReadonlyArray<string>;
      readonly progress: StackProgress;
      /** The layers whose agent resolved a conflict: the Rust's `resolved`, for the approvals. */
      readonly resolved: ReadonlyArray<number>;
      /** A fix's or a re-check's commit, which its layer's branch moves to: none for a rebase. */
      readonly fixed: Fixed | null;
    }
  | {
      readonly kind: "failed";
      readonly index: number;
      readonly heads: ReadonlyArray<string>;
      /** The failing layer's delivery, its report and request; none when there was none. */
      readonly delivery: Delivered | null;
      readonly reason: string;
      /** A fix's or a re-check's commit, which a layer restacked above it failed on. */
      readonly fixed: Fixed | null;
    }
  /** The queue's result, decided before any layer was asked, or of a re-check. */
  | { readonly kind: "result"; readonly result: JobResult };

export type Phase = "running" | "ending" | "done" | "cancelled";

export interface StackRecord {
  /** Each write's own: under the run's lock, a write from another version is a defect. */
  readonly version: number;
  readonly task: StackTask;
  /** What the fix or the re-check created, once it did: the layers above go onto it. */
  readonly fixed: Fixed | null;
  /** The layers' PRs, bottom to top; their heads and the trunk's as the run found them. */
  readonly layers: ReadonlyArray<number>;
  readonly heads: ReadonlyArray<string>;
  readonly trunkSha: string;
  readonly mayMerge: boolean;
  readonly progress: StackProgress;
  /** The layers whose agent resolved a conflict. */
  readonly resolved: ReadonlyArray<number>;
  readonly phase: Phase;
  readonly inFlight: InFlight | null;
  readonly stop: Stop | null;
  readonly refs: { readonly owed: ReadonlyArray<OwedRef>; readonly gone: ReadonlyArray<string> };
  readonly outcome: StackOutcome | null;
  /**
   * Each layer's request asked of the runner whose count may stand and whose run may not be held,
   * by its requester id, as one PR's job row keeps its ask (`asked`): recorded once it is counted,
   * forgotten once its count was taken back, once its delivery is taken, or once the run is over
   * and the runner holds it, or not. Only a public repo's: a private one counts nothing. None: a
   * record from before it was kept.
   */
  readonly asks?: ReadonlyArray<string>;
  /** The alarm's sweeps of it: how many, when the last began, its job then. None: unseen. */
  readonly swept?: Swept;
  /** Given up by the sweep, after `SWEEPS_MAX` sweeps with its job closed: settled, whatever it owes. */
  readonly givenUp?: true;
}

export interface Swept {
  /** Sweeps in a row of its job as it is now, open or closed: 0, seen and not yet swept. */
  readonly count: number;
  readonly at: number;
  /** Its job closed at the last sweep: `count` is of sweeps with it closed. */
  readonly closed?: true;
}

/** First seen by a sweep at `at`: none made yet. */
export const seenAt = (r: StackRecord, at: number): StackRecord =>
  next(r, { swept: { count: 0, at } });

/**
 * A sweep begun at `at`, its job `closed` or open: one more of the same; the first with its job
 * closed counts from 1, as the bound counts only those.
 */
export const sweptAt = (r: StackRecord, at: number, closed: boolean): StackRecord => {
  const same = r.swept !== undefined && (r.swept.closed === true) === closed;
  const count = same ? (r.swept?.count ?? 0) + 1 : 1;
  return next(r, { swept: closed ? { count, at, closed: true } : { count, at } });
};

/**
 * A sweep that met GitHub's rate limit is no sweep: its count and its time as they were `before`
 * it, so it neither counts toward the bound nor moves the run's next sweep out.
 */
export const unswept = (r: StackRecord, before: Swept): StackRecord => next(r, { swept: before });

/** Given up by the sweep: nothing more is asked of it. */
export const givenUp = (r: StackRecord): StackRecord => next(r, { givenUp: true });

/** The ask of `requesterId` recorded, once it is counted: once only. */
export const askRecorded = (r: StackRecord, requesterId: string): StackRecord | undefined =>
  (r.asks ?? []).includes(requesterId)
    ? undefined
    : next(r, { asks: [...(r.asks ?? []), requesterId] });

/** The ask of `requesterId` forgotten: its count taken back, or its run held. */
export const askSettled = (r: StackRecord, requesterId: string): StackRecord | undefined =>
  (r.asks ?? []).includes(requesterId)
    ? next(r, { asks: (r.asks ?? []).filter((a) => a !== requesterId) })
    : undefined;

export const begun = (
  layers: ReadonlyArray<number>,
  heads: ReadonlyArray<string>,
  trunkSha: string,
  mayMerge: boolean,
  task: StackTask = REBASE,
): StackRecord => ({
  version: 1,
  task,
  fixed: null,
  layers,
  heads,
  trunkSha,
  mayMerge,
  // A fix's or a re-check's run: the layers below it as they are.
  progress:
    task.kind === "rebase"
      ? fromBottom
      : { rebased: heads.slice(0, task.index), moved: [], merged: [] },
  resolved: [],
  phase: "running",
  inFlight: null,
  stop: null,
  refs: { owed: [], gone: [] },
  outcome: null,
});

const next = (r: StackRecord, change: Partial<StackRecord>): StackRecord => ({
  ...r,
  ...change,
  version: r.version + 1,
});

/** Every ref the run owes, owed gone. */
const allGone = (r: StackRecord) => ({
  owed: [],
  gone: [...r.refs.gone, ...r.refs.owed.map((o) => o.ref)],
});

/** Layer `index` up to date at `head`: its ref, `ref`, owed at `head`, beside the refs below. */
const upToDate = (r: StackRecord, head: string, ref: string) => ({
  owed: [...r.refs.owed, { ref, sha: head, made: false }],
  gone: r.refs.gone,
});

/** Whether the run waits on no layer and its next is `index`, a layer of the stack. */
const atNext = (r: StackRecord, index: number) =>
  r.phase === "running" &&
  r.inFlight === null &&
  index < r.layers.length &&
  r.progress.rebased.length === index;

/**
 * The next layer already on its base: kept as it is, no job, and no ref yet: its commit is its
 * branch's, and a ref is owed at it only once a layer above is asked (`asking`).
 */
export const kept = (r: StackRecord, index: number, head: string): StackRecord | undefined =>
  atNext(r, index) ? next(r, { progress: advance(r.progress, head, "kept") }) : undefined;

/**
 * The next layer to be asked for: recorded before the runner is asked, with the ref it goes onto
 * (`onto`, none at the bottom) owed if the layer below did not owe it already, as a kept one.
 */
export const asking = (
  r: StackRecord,
  f: Omit<InFlight, "asked">,
  onto: { readonly ref: string; readonly sha: string } | null,
): StackRecord | undefined =>
  atNext(r, f.index) && r.layers[f.index] === f.layer
    ? next(r, {
        inFlight: { ...f, asked: false },
        refs:
          onto === null || r.refs.owed.some((o) => o.ref === onto.ref)
            ? r.refs
            : { owed: [...r.refs.owed, { ...onto, made: false }], gone: r.refs.gone },
      })
    : undefined;

/** The runner took the layer asked, or attached to it. */
export const asked = (r: StackRecord): StackRecord | undefined =>
  r.phase === "running" && r.inFlight !== null && !r.inFlight.asked
    ? next(r, { inFlight: { ...r.inFlight, asked: true } })
    : undefined;

/** GitHub holds `ref` where the record owes it. */
export const made = (r: StackRecord, ref: string): StackRecord | undefined =>
  r.refs.owed.some((o) => o.ref === ref && !o.made)
    ? next(r, {
        refs: {
          owed: r.refs.owed.map((o) => (o.ref === ref ? { ...o, made: true } : o)),
          gone: r.refs.gone,
        },
      })
    : undefined;

/** Whether a delivery of `layer`, `variant` and `digest` is the one the run waits on. */
export const isAwaited = (r: StackRecord, layer: number, variant: Variant, digest: string) =>
  r.phase === "running" &&
  r.inFlight !== null &&
  r.inFlight.layer === layer &&
  r.inFlight.digest === digest &&
  r.inFlight.variant.beforeFix === variant.beforeFix &&
  r.inFlight.variant.merge === variant.merge;

/**
 * The awaited layer delivered. With its created commit (`made`): up to date, merged or replayed,
 * its agent having resolved a conflict or not; `ref` owed at the commit. Without: the run ends, failed, with the delivery.
 */
export const taken = (
  r: StackRecord,
  d: Delivered,
  layer: number,
  variant: Variant,
  created: { readonly sha: string; readonly merged: boolean; readonly resolved: boolean } | null,
  ref: string,
): StackRecord | undefined => {
  if (!isAwaited(r, layer, variant, d.digest)) return undefined;
  const index = (r.inFlight as InFlight).index;
  if (created === null)
    return next(r, {
      phase: "ending",
      inFlight: null,
      refs: allGone(r),
      outcome: {
        kind: "failed",
        index,
        heads: r.heads,
        delivery: d,
        reason: d.ending._tag === "Failure" ? d.ending.reason : "",
        fixed: r.fixed,
      },
    });
  return next(r, {
    inFlight: null,
    progress: advance(r.progress, created.sha, created.merged ? "merged" : "replayed"),
    resolved: created.resolved ? [...r.resolved, index] : r.resolved,
    refs: upToDate(r, created.sha, ref),
  });
};

/**
 * The awaited layer ran out of time as a replay that may merge: it is asked again, the same layer
 * onto the same commits, as `variant` (a merge of its base), its request's digest `digest`.
 */
export const again = (
  r: StackRecord,
  d: Delivered,
  layer: number,
  variant: Variant,
  retry: { readonly variant: Variant; readonly digest: string },
): StackRecord | undefined =>
  isAwaited(r, layer, variant, d.digest)
    ? next(r, {
        inFlight: {
          ...(r.inFlight as InFlight),
          variant: retry.variant,
          digest: retry.digest,
          asked: false,
        },
      })
    : undefined;

/**
 * The fix or the re-check created `sha` on layer `index`, held at its restack ref `ref` (owed, to
 * be made), its branch where the run found it: the layers below as they are, the layers above to
 * go onto it, each from the head it sits on (`restackAbove`). A fix's only while it is in flight.
 */
export const published = (r: StackRecord, sha: string, ref: string): StackRecord | undefined =>
  r.phase === "running" &&
  r.task.kind !== "rebase" &&
  r.fixed === null &&
  (r.task.kind === "fix"
    ? r.inFlight !== null && r.inFlight.index === r.task.index
    : r.inFlight === null)
    ? next(r, {
        inFlight: null,
        fixed: { index: r.task.index, sha },
        progress: restackAbove(r.heads, r.task.index, sha),
        refs: { owed: [...r.refs.owed, { ref, sha, made: false }], gone: r.refs.gone },
      })
    : undefined;

/** The run ends with the queue's `result`, with no layer in flight: every ref owed gone. */
export const concluded = (r: StackRecord, result: JobResult): StackRecord | undefined =>
  r.phase === "running" && r.inFlight === null
    ? next(r, { phase: "ending", refs: allGone(r), outcome: { kind: "result", result } })
    : undefined;

/** Every layer is created: the run ends with what the next step moves. */
export const finished = (r: StackRecord): StackRecord | undefined =>
  r.phase === "running" && r.inFlight === null && r.progress.rebased.length === r.layers.length
    ? next(r, {
        phase: "ending",
        outcome: {
          kind: "created",
          trunkSha: r.trunkSha,
          heads: r.heads,
          progress: r.progress,
          resolved: r.resolved,
          fixed: r.fixed,
        },
      })
    : undefined;

/**
 * The run's next layer, at `index`, cannot be asked: the runner may start none now. The run ends
 * there, failed, saying why, nothing made for that layer; what it noted before goes.
 */
export const refusedAt = (
  r: StackRecord,
  index: number,
  reason: string,
): StackRecord | undefined =>
  r.phase === "running"
    ? next(r, {
        phase: "ending",
        // A ref noted but not yet recorded as made may exist all the same, its step having died
        // after GitHub made it: every ref noted is asked to go, one never made being gone already.
        refs: allGone(r),
        outcome: { kind: "failed", index, heads: r.heads, delivery: null, reason, fixed: r.fixed },
      })
    : undefined;

/**
 * The layer in flight, `layer`, cannot be had: the runner holds another request under its name,
 * ours from an earlier asking, or refuses its request for good. Its job is owed a stop (one never
 * taken is confirmed at once); the run ends, failed, saying why.
 */
export const stopped = (r: StackRecord, layer: number, reason: string): StackRecord | undefined =>
  r.phase === "running" && r.inFlight !== null && r.inFlight.layer === layer
    ? next(r, {
        phase: "ending",
        inFlight: null,
        stop: { layer, variant: r.inFlight.variant },
        refs: allGone(r),
        outcome: {
          kind: "failed",
          index: r.inFlight.index,
          heads: r.heads,
          delivery: null,
          reason,
          fixed: r.fixed,
        },
      })
    : undefined;

/**
 * The outcome as a settled run keeps it: a failed run's delivery, which only its telling reads
 * (`stackEnd.ts`, `failedOf` and `proposedTitle`), dropped; nothing reads a settled record's
 * outcome after.
 */
const spent = (o: StackOutcome | null): StackOutcome | null =>
  o?.kind === "failed" && o.delivery !== null ? { ...o, delivery: null } : o;

/** The queue told of the outcome, and the telling returned: once any stop owed is confirmed. */
export const told = (r: StackRecord): StackRecord | undefined =>
  r.phase === "ending" && r.stop === null
    ? next(r, { phase: "done", refs: allGone(r), outcome: spent(r.outcome) })
    : undefined;

/** The queue no longer waits: the layer in flight owed a stop, every ref owed gone. */
export const cancelled = (r: StackRecord): StackRecord | undefined =>
  r.phase === "running" || r.phase === "ending"
    ? next(r, {
        phase: "cancelled",
        // Never told now: its delivery is read no more.
        outcome: spent(r.outcome),
        inFlight: null,
        stop:
          r.inFlight === null ? r.stop : { layer: r.inFlight.layer, variant: r.inFlight.variant },
        refs: allGone(r),
      })
    : undefined;

/** The runner says the layer owed a stop has stopped, or never ran. */
export const halted = (r: StackRecord): StackRecord | undefined =>
  r.stop !== null ? next(r, { stop: null }) : undefined;

/** GitHub says `ref` is gone: owed no more. */
export const gone = (r: StackRecord, ref: string): StackRecord | undefined =>
  r.refs.gone.includes(ref)
    ? next(r, { refs: { owed: r.refs.owed, gone: r.refs.gone.filter((g) => g !== ref) } })
    : undefined;

/** What the record owes, in order: refs to make, refs to delete, then one action. */
export interface Owed {
  readonly make: ReadonlyArray<OwedRef>;
  readonly gone: ReadonlyArray<string>;
  readonly action:
    | { readonly kind: "halt"; readonly stop: Stop }
    | { readonly kind: "ask"; readonly inFlight: InFlight }
    | { readonly kind: "next" }
    | { readonly kind: "tell"; readonly outcome: StackOutcome }
    | { readonly kind: "wait" };
  /** The asks to settle with the runner and the plan, once the run is over. */
  readonly asks: ReadonlyArray<string>;
}

export const owed = (r: StackRecord): Owed => {
  const make = r.phase === "running" ? r.refs.owed.filter((o) => !o.made) : [];
  const action: Owed["action"] =
    r.stop !== null
      ? { kind: "halt", stop: r.stop }
      : r.phase === "running"
        ? r.inFlight === null
          ? { kind: "next" }
          : r.inFlight.asked
            ? { kind: "wait" }
            : { kind: "ask", inFlight: r.inFlight }
        : r.phase === "ending" && r.outcome !== null
          ? { kind: "tell", outcome: r.outcome }
          : { kind: "wait" };
  const over = r.phase === "done" || r.phase === "cancelled";
  return { make, gone: r.refs.gone, action, asks: over ? (r.asks ?? []) : [] };
};

/**
 * Whether the run is over: done or cancelled, its runner's stop confirmed, no ref owed. What a
 * stop of it waits for: a count still owed back never holds one.
 */
export const runOver = (r: StackRecord): boolean =>
  (r.phase === "done" || r.phase === "cancelled") &&
  r.stop === null &&
  r.refs.owed.length === 0 &&
  r.refs.gone.length === 0;

/** Whether the run owes nothing more: over, and no count owed back; or given up. */
export const settled = (r: StackRecord): boolean =>
  r.givenUp === true || (runOver(r) && (r.asks ?? []).length === 0);

/** The variant a stack's rebase of a layer is first asked as; a merge's retry is `again`'s. */
export const LAYER_VARIANT: Variant = FIRST;
