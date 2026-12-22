// The single-PR state machine the queue drives: (job, event) → transition. Ported from
// `crates/core/src/job.rs`. `Phase`, `EjectReason` and `Job` serialize as serde's default,
// externally tagged form: a unit variant is its name, any other `{"Name": payload}`.
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import type { Hold } from "./hold.ts";
import { PrNumber } from "./pr.ts";
import { U8, U32, U64 } from "./serde.ts";

const Strings = Schema.Array(Schema.String);

// serde's externally tagged variants, as serde_json reads and writes them.

/** Written `"Name"`; serde_json also reads `{"Name":null}`. */
const unitVariant = <const K extends string>(kind: K): Schema.Codec<{ readonly kind: K }, K> =>
  Schema.Union([Schema.Literal(kind), Schema.Struct({ [kind]: Schema.Null })]).pipe(
    Schema.decodeTo(Schema.Struct({ kind: Schema.Literal(kind) }), {
      decode: SchemaGetter.transform(() => ({ kind })),
      encode: SchemaGetter.transform(() => kind),
    }),
  ) as unknown as Schema.Codec<{ readonly kind: K }, K>;

/** Written `{"Name":value}`, for a variant with one unnamed field, kept under `field`. */
const newtypeVariant = <T extends { readonly kind: string }, E>(
  kind: T["kind"],
  field: Exclude<keyof T, "kind">,
  value: Schema.Top,
): Schema.Codec<T, E> =>
  Schema.Struct({ [kind]: value }).pipe(
    Schema.decodeTo(Schema.Struct({ kind: Schema.Literal(kind), [field]: Schema.toType(value) }), {
      decode: SchemaGetter.transform((o: { readonly [k: string]: unknown }) => ({
        kind,
        [field]: o[kind],
      })),
      encode: SchemaGetter.transform((t: { readonly [k: string]: unknown }) => ({
        [kind]: t[field as string],
      })),
    }),
  ) as unknown as Schema.Codec<T, E>;

/**
 * A struct as serde reads it: an object of its fields, or, as serde_json also accepts, an array
 * of their values in declaration order. Written as the object. `keys` are the object's keys in
 * declaration order.
 */
const mapOrSeq = <S extends Schema.Top>(struct: S, keys: ReadonlyArray<string>): Schema.Top => {
  const seq = Schema.Array(Schema.Unknown)
    .check(
      Schema.makeFilter((a: ReadonlyArray<unknown>) =>
        a.length === keys.length
          ? undefined
          : `invalid length ${a.length}, expected ${keys.length} elements`,
      ),
    )
    .pipe(
      Schema.decodeTo(struct as unknown as Schema.Codec<unknown, unknown>, {
        decode: SchemaGetter.transform((a: ReadonlyArray<unknown>) =>
          Object.fromEntries(keys.map((k, i) => [k, a[i]])),
        ),
        encode: SchemaGetter.transform((o: unknown) =>
          keys.map((k) => (o as { readonly [k: string]: unknown })[k]),
        ),
      }),
    );
  return Schema.Union([struct, seq]);
};

/** Written `{"Name":{fields…}}`, its fields in declaration order. */
const structVariant = <T extends { readonly kind: string }, E>(
  kind: T["kind"],
  fields: Schema.Struct.Fields,
): Schema.Codec<T, E> =>
  Schema.Struct({ [kind]: mapOrSeq(Schema.Struct(fields), Object.keys(fields)) }).pipe(
    Schema.decodeTo(Schema.toType(Schema.Struct({ kind: Schema.Literal(kind), ...fields })), {
      decode: SchemaGetter.transform((o: { readonly [k: string]: unknown }) => ({
        kind,
        ...(o[kind] as object),
      })),
      encode: SchemaGetter.transform(({ kind: _, ...rest }: { readonly [k: string]: unknown }) => ({
        [kind]: rest,
      })),
    }),
  ) as unknown as Schema.Codec<T, E>;

/** Where a job is. */
export type Phase =
  | { readonly kind: "Rebasing" }
  /** `head` is the SHA we published. `base` is the trunk SHA it sits on. */
  | { readonly kind: "AwaitingChecks"; readonly head: string; readonly base: string }
  /** The required checks `failed` on `head`: the agent commits a fix on top of it. */
  | {
      readonly kind: "Fixing";
      readonly head: string;
      readonly base: string;
      readonly failed: ReadonlyArray<string>;
    }
  /**
   * The required checks `failed` on `head`, and GitHub Actions runs their failed jobs again once,
   * in the workflow runs `runs`, before a fix: a check may fail on what its next run does not
   * meet, as a dropped network request.
   */
  | {
      readonly kind: "Rerunning";
      readonly head: string;
      readonly base: string;
      readonly failed: ReadonlyArray<string>;
      readonly runs: ReadonlyArray<number>;
    }
  /**
   * The agent gave up on the checks `failed` on `head`, as not the PR's to fix: they run again, on
   * a new commit of the same files. The failure may be a flaky test, or a check that read a PR
   * title since changed.
   */
  | {
      readonly kind: "Rechecking";
      readonly head: string;
      readonly base: string;
      readonly failed: ReadonlyArray<string>;
    }
  | { readonly kind: "Merging"; readonly head: string; readonly base: string };

type PhaseOf<K extends Phase["kind"]> = Extract<Phase, { readonly kind: K }>;
type Payload<T> = { readonly [P in Exclude<keyof T, "kind">]: T[P] };

/** The JSON form of `Phase`. */
export type PhaseEncoded =
  | "Rebasing"
  | { readonly AwaitingChecks: Payload<PhaseOf<"AwaitingChecks">> }
  | { readonly Fixing: Payload<PhaseOf<"Fixing">> }
  | { readonly Rerunning: Payload<PhaseOf<"Rerunning">> }
  | { readonly Rechecking: Payload<PhaseOf<"Rechecking">> }
  | { readonly Merging: Payload<PhaseOf<"Merging">> };

export const Phase: Schema.Codec<Phase, PhaseEncoded> = Schema.Union([
  unitVariant("Rebasing"),
  structVariant<
    PhaseOf<"AwaitingChecks">,
    { readonly AwaitingChecks: Payload<PhaseOf<"AwaitingChecks">> }
  >("AwaitingChecks", { head: Schema.String, base: Schema.String }),
  structVariant<PhaseOf<"Fixing">, { readonly Fixing: Payload<PhaseOf<"Fixing">> }>("Fixing", {
    head: Schema.String,
    base: Schema.String,
    failed: Strings,
  }),
  structVariant<PhaseOf<"Rerunning">, { readonly Rerunning: Payload<PhaseOf<"Rerunning">> }>(
    "Rerunning",
    { head: Schema.String, base: Schema.String, failed: Strings, runs: Schema.Array(U64) },
  ),
  structVariant<PhaseOf<"Rechecking">, { readonly Rechecking: Payload<PhaseOf<"Rechecking">> }>(
    "Rechecking",
    { head: Schema.String, base: Schema.String, failed: Strings },
  ),
  structVariant<PhaseOf<"Merging">, { readonly Merging: Payload<PhaseOf<"Merging">> }>("Merging", {
    head: Schema.String,
    base: Schema.String,
  }),
]);

/**
 * Why the queue ejected a PR. Its JSON and its `display` text are what history rows hold and
 * users read.
 */
export type EjectReason =
  | { readonly kind: "RebaseFailed"; readonly reason: string }
  /** `fixes` is how many fixes were tried before. */
  | { readonly kind: "ChecksFailed"; readonly names: ReadonlyArray<string>; readonly fixes: number }
  | { readonly kind: "FixFailed"; readonly checks: ReadonlyArray<string>; readonly reason: string }
  /** The trunk moved twice while the PR was in flight. Someone merges outside the queue. */
  | { readonly kind: "BaseMovedOutsideQueue" }
  | { readonly kind: "MergeRejected"; readonly reason: string }
  /** These required checks had not finished `CHECKS_TIMEOUT` after the publish. */
  | { readonly kind: "ChecksTimedOut"; readonly names: ReadonlyArray<string> }
  /**
   * These required checks never reported on the PR's head, `CHECKS_MISSING_FOR` after every check
   * that did had finished: CI does not run them, as when the PR renames one.
   */
  | { readonly kind: "ChecksMissing"; readonly names: ReadonlyArray<string> }
  /**
   * A PR's required checks never reported, and GitHub still shows the PR at `seen`: it did not
   * follow the commit `published` that MergeLoop pushed to its branch, so no run started.
   */
  | {
      readonly kind: "HeadNotFollowed";
      readonly number: PrNumber;
      readonly published: string;
      readonly seen: string;
    }
  /**
   * A PR's required checks never reported on `published`, which MergeLoop pushed to it and GitHub
   * shows as its head, because GitHub started no `pull_request` workflow run for it, though one
   * ran on the PR's head before.
   */
  | {
      readonly kind: "NoRunStarted";
      readonly number: PrNumber;
      readonly published: string;
      readonly checks: ReadonlyArray<string>;
    }
  /** What the queue would have to do to a fork PR, it may not. */
  | { readonly kind: "Fork"; readonly reason: string }
  /**
   * The model provider would not run the agent the PR's job needed, for as long as the queue runs
   * a job again on errors outside the PR: its key had no credit or was refused, or the provider
   * was over its limit or down.
   */
  | { readonly kind: "AgentUnavailable"; readonly reason: string }
  /**
   * Not the Rust's: the job came to a step the TypeScript queue has yet to port, as a fix of
   * failed checks. `what` says what MergeLoop cannot yet do.
   */
  | { readonly kind: "NotPorted"; readonly what: string };

type ReasonOf<K extends EjectReason["kind"]> = Extract<EjectReason, { readonly kind: K }>;

/** The JSON form of `EjectReason`. */
export type EjectReasonEncoded =
  | { readonly RebaseFailed: string }
  | { readonly ChecksFailed: Payload<ReasonOf<"ChecksFailed">> }
  | { readonly FixFailed: Payload<ReasonOf<"FixFailed">> }
  | "BaseMovedOutsideQueue"
  | { readonly MergeRejected: string }
  | { readonly ChecksTimedOut: ReadonlyArray<string> }
  | { readonly ChecksMissing: ReadonlyArray<string> }
  | { readonly HeadNotFollowed: Payload<ReasonOf<"HeadNotFollowed">> }
  | { readonly NoRunStarted: Payload<ReasonOf<"NoRunStarted">> }
  | { readonly Fork: string }
  | { readonly AgentUnavailable: string }
  | { readonly NotPorted: string };

export const EjectReason: Schema.Codec<EjectReason, EjectReasonEncoded> = Schema.Union([
  newtypeVariant<ReasonOf<"RebaseFailed">, { readonly RebaseFailed: string }>(
    "RebaseFailed",
    "reason",
    Schema.String,
  ),
  structVariant<
    ReasonOf<"ChecksFailed">,
    { readonly ChecksFailed: Payload<ReasonOf<"ChecksFailed">> }
  >("ChecksFailed", { names: Strings, fixes: U32 }),
  structVariant<ReasonOf<"FixFailed">, { readonly FixFailed: Payload<ReasonOf<"FixFailed">> }>(
    "FixFailed",
    { checks: Strings, reason: Schema.String },
  ),
  unitVariant("BaseMovedOutsideQueue"),
  newtypeVariant<ReasonOf<"MergeRejected">, { readonly MergeRejected: string }>(
    "MergeRejected",
    "reason",
    Schema.String,
  ),
  newtypeVariant<ReasonOf<"ChecksTimedOut">, { readonly ChecksTimedOut: ReadonlyArray<string> }>(
    "ChecksTimedOut",
    "names",
    Strings,
  ),
  newtypeVariant<ReasonOf<"ChecksMissing">, { readonly ChecksMissing: ReadonlyArray<string> }>(
    "ChecksMissing",
    "names",
    Strings,
  ),
  structVariant<
    ReasonOf<"HeadNotFollowed">,
    { readonly HeadNotFollowed: Payload<ReasonOf<"HeadNotFollowed">> }
  >("HeadNotFollowed", { number: PrNumber, published: Schema.String, seen: Schema.String }),
  structVariant<
    ReasonOf<"NoRunStarted">,
    { readonly NoRunStarted: Payload<ReasonOf<"NoRunStarted">> }
  >("NoRunStarted", { number: PrNumber, published: Schema.String, checks: Strings }),
  newtypeVariant<ReasonOf<"Fork">, { readonly Fork: string }>("Fork", "reason", Schema.String),
  newtypeVariant<ReasonOf<"AgentUnavailable">, { readonly AgentUnavailable: string }>(
    "AgentUnavailable",
    "reason",
    Schema.String,
  ),
  newtypeVariant<ReasonOf<"NotPorted">, { readonly NotPorted: string }>(
    "NotPorted",
    "what",
    Schema.String,
  ),
]);

/**
 * How long a PR's required checks may take, after a publish. A check that never finishes would
 * otherwise hold the queue forever. One that never reports at all goes sooner, by
 * `CHECKS_MISSING_FOR`.
 */
export const CHECKS_TIMEOUT: Duration.Duration = Duration.hours(3);

/**
 * How long a required check may go without reporting at all on a PR's head while no other check
 * runs: long enough for a CI that creates its checks late, but not for the head of the queue to
 * wait out `CHECKS_TIMEOUT` for a check that no workflow runs anymore.
 */
export const CHECKS_MISSING_FOR: Duration.Duration = Duration.minutes(30);

/** Rust's `Duration::as_secs`: whole seconds. */
const asSecs = (d: Duration.Duration): number => Math.floor(Duration.toSeconds(d));

/** Rust's `EjectReason::kind`: what kind of reason it is, for analytics. */
export const reasonKind = (reason: EjectReason): string => {
  switch (reason.kind) {
    case "RebaseFailed":
      return "rebase-failed";
    case "ChecksFailed":
      return "checks-failed";
    case "FixFailed":
      return "fix-failed";
    case "BaseMovedOutsideQueue":
      return "base-moved";
    case "MergeRejected":
      return "merge-rejected";
    case "ChecksTimedOut":
      return "checks-timed-out";
    case "ChecksMissing":
      return "checks-missing";
    case "HeadNotFollowed":
      return "head-not-followed";
    case "NoRunStarted":
      return "no-run-started";
    case "Fork":
      return "fork";
    case "AgentUnavailable":
      return "agent-unavailable";
    case "NotPorted":
      return "not-ported";
  }
};

/** Whether the queue ejected the PR over what it read of its checks. */
export const judgedChecks = (reason: EjectReason): boolean => {
  switch (reason.kind) {
    case "ChecksFailed":
    case "FixFailed":
    case "MergeRejected":
    case "ChecksTimedOut":
    case "ChecksMissing":
    case "HeadNotFollowed":
    case "NoRunStarted":
      return true;
    case "RebaseFailed":
    case "AgentUnavailable":
    case "BaseMovedOutsideQueue":
    case "Fork":
    case "NotPorted":
      return false;
  }
};

/** Rust's `Display`: what the PR's comment and its history say. */
export const display = (reason: EjectReason): string => {
  switch (reason.kind) {
    case "RebaseFailed":
      return `the rebase failed: ${reason.reason}`;
    case "ChecksFailed": {
      const failed = `required checks failed: ${reason.names.join(", ")}`;
      if (reason.fixes === 0) return failed;
      if (reason.fixes === 1) return `${failed}, after a fix`;
      return `${failed}, after ${reason.fixes} fixes`;
    }
    case "FixFailed":
      return `required checks failed: ${reason.checks.join(", ")}, and the fix failed: ${reason.reason}`;
    case "BaseMovedOutsideQueue":
      return "the base branch moved outside the queue twice while this PR was in flight";
    case "MergeRejected":
      return `GitHub rejected the merge: ${reason.reason}`;
    case "ChecksTimedOut":
      return `required checks did not finish within ${Math.floor(asSecs(CHECKS_TIMEOUT) / 3600)} hours: ${reason.names.join(", ")}`;
    case "ChecksMissing":
      return `required checks never reported, ${Math.floor(asSecs(CHECKS_MISSING_FOR) / 60)} minutes after every other check finished: ${reason.names.join(", ")}. Does a workflow still run them under that name?`;
    case "HeadNotFollowed":
      return `GitHub did not move #${reason.number} to ${reason.published}, which MergeLoop pushed to its branch: it still shows ${reason.seen}, so its checks never ran. Push to the branch to make GitHub follow it`;
    case "NoRunStarted":
      return `GitHub started no pull_request workflow run on ${reason.published}, which MergeLoop pushed to #${reason.number}, so its required checks never ran: ${reason.checks.join(", ")}. Push to the branch to make GitHub run CI`;
    case "Fork":
      return reason.reason;
    case "AgentUnavailable":
      return `the model provider would not run MergeLoop's agent (${reason.reason}), so the job never reached the branch. Nothing in the PR is at fault: queue it again once the provider is back, or its key has credit and works`;
    case "NotPorted":
      return `MergeLoop cannot yet ${reason.what}`;
  }
};

/** What happened to a job. Not serialized. */
export type Event =
  /** Published at `head`, on `base`; a stack's, at `heads`, every layer's, bottom to top. */
  | {
      readonly kind: "Rebased";
      readonly head: string;
      readonly base: string;
      readonly heads?: ReadonlyArray<string>;
    }
  /** The rebase failed for `reason`, on the layers' branch `heads` the sandbox fetched. */
  | {
      readonly kind: "RebaseFailed";
      readonly reason: string;
      readonly heads: ReadonlyArray<string>;
    }
  /**
   * It conflicts with the trunk, and the lane left that for off the lane: on the layers' branch
   * `heads` the rebase read, bottom to top, where the sandbox says them.
   */
  | { readonly kind: "RebaseConflict"; readonly heads?: ReadonlyArray<string> }
  | { readonly kind: "ChecksPassed" }
  | { readonly kind: "ChecksFailed"; readonly failed: ReadonlyArray<string> }
  /** These required checks failed, and the workflow runs `runs` can run their failed jobs again. */
  | {
      readonly kind: "ChecksRerunnable";
      readonly failed: ReadonlyArray<string>;
      readonly runs: ReadonlyArray<number>;
    }
  /** The failed jobs run again. */
  | { readonly kind: "ChecksRerun" }
  /** GitHub would not run the failed jobs again, and said why. */
  | { readonly kind: "RerunFailed"; readonly reason: string }
  /** These required checks are still pending, `CHECKS_TIMEOUT` after the publish. */
  | { readonly kind: "ChecksTimedOut"; readonly names: ReadonlyArray<string> }
  /** These required checks never reported on the head, `CHECKS_MISSING_FOR` after the others finished. */
  | { readonly kind: "ChecksMissing"; readonly names: ReadonlyArray<string> }
  /**
   * The fix is published: `head` is the new PR head, on the same base; a stack's, at `heads`,
   * every layer's, bottom to top.
   */
  | { readonly kind: "Fixed"; readonly head: string; readonly heads?: ReadonlyArray<string> }
  /** `heads`: the layers' branch heads the fix read, bottom to top, where the sandbox says them. */
  | {
      readonly kind: "FixFailed";
      readonly reason: string;
      readonly heads?: ReadonlyArray<string>;
    }
  /**
   * The fix is published on its layer, and the layers above could not go onto it: why, and the
   * layers' heads the restack fetched, which include the fix.
   */
  | {
      readonly kind: "RestackFailed";
      readonly reason: string;
      readonly heads: ReadonlyArray<string>;
    }
  /** The agent found nothing in the code to fix, and said why. */
  | {
      readonly kind: "FixGaveUp";
      readonly reason: string;
      readonly heads?: ReadonlyArray<string>;
    }
  /** What failed was the PR's title, which the agent's new title now replaces. */
  | { readonly kind: "Retitled"; readonly heads?: ReadonlyArray<string> }
  /** The PR head is no longer the SHA we published: the author pushed. */
  | { readonly kind: "HeadMoved" }
  /** The trunk is no longer the SHA we rebased onto. */
  | { readonly kind: "BaseMoved" }
  /** GitHub would not merge the PR yet, for this reason: a draft, or a review is missing. */
  | { readonly kind: "OnHold"; readonly hold: Hold }
  | { readonly kind: "Merged" }
  | { readonly kind: "MergeRejected"; readonly reason: string }
  /**
   * GitHub refused the merge because checks on the head run again, as a second workflow run that
   * was not listed when they passed: it waits for them.
   */
  | { readonly kind: "ChecksRestarted" };

/** One PR's way through the queue. */
export interface Job {
  readonly number: PrNumber;
  readonly phase: Phase;
  /** Rust's `u8`. */
  readonly baseMoves: number;
  /** How many times failed checks may be fixed. 0 ejects on the first failure. */
  readonly fixAttempts: number;
  /** The fixes tried since the author last pushed. */
  readonly fixes: number;
  /** The checks ran again since the author last pushed: a failure now is the PR's. */
  readonly rechecked: boolean;
}

/** The JSON form of `Job`, serde's field names in declaration order. */
export interface JobEncoded {
  readonly number: number;
  readonly phase: PhaseEncoded;
  readonly base_moves: number;
  readonly fix_attempts: number;
  readonly fixes: number;
  readonly rechecked: boolean;
}

const JobStruct = Schema.Struct({
  number: PrNumber,
  phase: Phase,
  baseMoves: U8,
  fixAttempts: U32,
  fixes: U32,
  rechecked: Schema.Boolean,
}).pipe(Schema.encodeKeys({ baseMoves: "base_moves", fixAttempts: "fix_attempts" }));

export const Job: Schema.Codec<Job, JobEncoded> = mapOrSeq(JobStruct, [
  "number",
  "phase",
  "base_moves",
  "fix_attempts",
  "fixes",
  "rechecked",
]) as unknown as Schema.Codec<Job, JobEncoded>;

/** What a step leads to. */
export type Transition =
  | { readonly kind: "Continue"; readonly job: Job }
  | { readonly kind: "Merged" }
  | { readonly kind: "Ejected"; readonly reason: EjectReason }
  /** Stop, keep the place in the lane, and wait until GitHub says the PR is eligible again. */
  | { readonly kind: "Held"; readonly hold: Hold };

export const start = (number: PrNumber, fixAttempts: number): Job => ({
  number,
  phase: { kind: "Rebasing" },
  baseMoves: 0,
  fixAttempts,
  fixes: 0,
  rechecked: false,
});

/** Whether failed checks may still be fixed. */
export const canFix = (job: Job): boolean => job.fixes < job.fixAttempts && !job.rechecked;

const proceed = (job: Job): Transition => ({ kind: "Continue", job });
const ejected = (reason: EjectReason): Transition => ({ kind: "Ejected", reason });
const held = (hold: Hold): Transition => ({ kind: "Held", hold });
const withPhase = (job: Job, phase: Phase): Transition => proceed({ ...job, phase });

/**
 * The required checks `failed` on `head`, the head the job waits for, or ran again: a fix while
 * one is left, or else the PR is ejected.
 */
const checksFailed = (
  job: Job,
  head: string,
  base: string,
  failed: ReadonlyArray<string>,
): Transition => {
  if (!canFix(job)) return ejected({ kind: "ChecksFailed", names: failed, fixes: job.fixes });
  return proceed({ ...job, phase: { kind: "Fixing", head, base, failed }, fixes: job.fixes + 1 });
};

// Rust's `{:?}`, for the message of an event a phase cannot take.
const debugValue = (v: unknown): string =>
  typeof v === "string"
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? `[${v.map(debugValue).join(", ")}]`
      : String(v);
const debugStruct = ({ kind, ...fields }: { readonly kind: string }): string => {
  const entries = Object.entries(fields);
  return entries.length === 0
    ? kind
    : `${kind} { ${entries.map(([k, v]) => `${k}: ${debugValue(v)}`).join(", ")} }`;
};
const STRUCT_EVENTS: ReadonlySet<Event["kind"]> = new Set(["Rebased", "ChecksRerunnable", "Fixed"]);
const debugEvent = (event: Event): string => {
  const { kind, ...fields } = event;
  const values = Object.values(fields);
  return STRUCT_EVENTS.has(kind) || values.length === 0
    ? debugStruct(event)
    : `${kind}(${values.map(debugValue).join(", ")})`;
};

/**
 * Throws, as the Rust panics, on an event the queue never sends the phase. Every phase takes
 * `HeadMoved`, `BaseMoved` and `OnHold`.
 */
const invalid = (job: Job, event: Event): never => {
  throw new Error(`event ${debugEvent(event)} is not valid in phase ${debugStruct(job.phase)}`);
};

/**
 * The job after `event`. The input job is not changed: the next one is in the transition.
 *
 * Throws if `event` cannot happen in the job's phase, such as `Merged` while it rebases. The
 * queue sends a phase only the events of the work it started, and the `HeadMoved`, `BaseMoved`
 * and `OnHold` that any phase takes.
 */
export const step = (job: Job, event: Event): Transition => {
  const phase = job.phase;
  switch (event.kind) {
    case "Rebased":
      if (phase.kind === "Rebasing") {
        return withPhase(job, { kind: "AwaitingChecks", head: event.head, base: event.base });
      }
      // The branch was behind the trunk, so the job rebased it where a fix was to go: that spent
      // no fix. Never below 0. (The Rust underflowed there: a release build wrapped to `u32::MAX`,
      // and the job could never fix again.)
      if (phase.kind === "Fixing") {
        return withPhase(
          { ...job, fixes: Math.max(job.fixes - 1, 0) },
          { kind: "AwaitingChecks", head: event.head, base: event.base },
        );
      }
      return invalid(job, event);
    case "RebaseFailed":
      if (phase.kind === "Rebasing") return ejected({ kind: "RebaseFailed", reason: event.reason });
      return invalid(job, event);
    case "RebaseConflict":
      if (phase.kind === "Rebasing") return held({ kind: "prep_rebasing" });
      return invalid(job, event);
    case "ChecksPassed":
      if (phase.kind === "AwaitingChecks") {
        return withPhase(job, { kind: "Merging", head: phase.head, base: phase.base });
      }
      return invalid(job, event);
    case "ChecksRerunnable":
      if (phase.kind === "AwaitingChecks") {
        const { head, base } = phase;
        return withPhase(job, {
          kind: "Rerunning",
          head,
          base,
          failed: event.failed,
          runs: event.runs,
        });
      }
      return invalid(job, event);
    case "ChecksRerun":
      if (phase.kind === "Rerunning") {
        return withPhase(job, { kind: "AwaitingChecks", head: phase.head, base: phase.base });
      }
      return invalid(job, event);
    case "RerunFailed":
      if (phase.kind === "Rerunning")
        return checksFailed(job, phase.head, phase.base, phase.failed);
      return invalid(job, event);
    case "ChecksFailed":
      if (phase.kind === "AwaitingChecks")
        return checksFailed(job, phase.head, phase.base, event.failed);
      return invalid(job, event);
    case "ChecksTimedOut":
      if (phase.kind === "AwaitingChecks")
        return ejected({ kind: "ChecksTimedOut", names: event.names });
      return invalid(job, event);
    case "ChecksMissing":
      if (phase.kind === "AwaitingChecks")
        return ejected({ kind: "ChecksMissing", names: event.names });
      return invalid(job, event);
    case "Fixed":
      if (phase.kind === "Fixing" || phase.kind === "Rechecking") {
        return withPhase(job, { kind: "AwaitingChecks", head: event.head, base: phase.base });
      }
      return invalid(job, event);
    case "FixFailed":
    case "RestackFailed":
      if (phase.kind === "Fixing" || phase.kind === "Rechecking") {
        return ejected({ kind: "FixFailed", checks: phase.failed, reason: event.reason });
      }
      return invalid(job, event);
    case "FixGaveUp":
    case "Retitled":
      if (phase.kind === "Fixing") {
        const { head, base, failed } = phase;
        return proceed({
          ...job,
          phase: { kind: "Rechecking", head, base, failed },
          rechecked: true,
        });
      }
      return invalid(job, event);
    case "Merged":
      if (phase.kind === "Merging") return { kind: "Merged" };
      return invalid(job, event);
    case "MergeRejected":
      if (phase.kind === "Merging") return ejected({ kind: "MergeRejected", reason: event.reason });
      return invalid(job, event);
    case "ChecksRestarted":
      if (phase.kind === "Merging") {
        return withPhase(job, { kind: "AwaitingChecks", head: phase.head, base: phase.base });
      }
      return invalid(job, event);
    // New code from the author earns new fixes.
    case "HeadMoved":
      return proceed({ ...job, phase: { kind: "Rebasing" }, fixes: 0, rechecked: false });
    case "BaseMoved":
      if (job.baseMoves >= 1) return ejected({ kind: "BaseMovedOutsideQueue" });
      return proceed({ ...job, phase: { kind: "Rebasing" }, baseMoves: job.baseMoves + 1 });
    case "OnHold":
      return held(event.hold);
  }
};
