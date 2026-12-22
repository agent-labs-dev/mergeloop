// The runner of one job, as a pure machine: `step` takes the job's record, an event and the time,
// and gives the next record and the commands to run. The object commits the record and
// `nextAlarm` in one transaction, then runs the commands.
//
// Time: `now` is the object's own clock when it receives the event. Nothing the container or the
// requester says sets it, and every deadline is checked against it, for every event, before the
// event advances anything: an outcome follows when an event arrived, not whether the alarm or the
// event was taken first. A result recorded before its deadline stands.
//
// Starts: the shell records each execution of a start before it sends it (`sent`), a second as
// much as the first, and each answers "started" or "not started", or never. While one has not
// answered, it may still bring the container up, so "stopped" is not believed: the job asks for
// the run, and any start of it in flight, to be destroyed, and believes only a check issued after
// that answered done.
//
// Evidence: an answer about a container is true only of the moment it was asked. Each check has a
// number, from a count on the record that only grows, and its answer carries it; "stopped" is
// believed only from a check issued after the last thing that could have started the container or
// shown it alive. While a phase boots, its start may be run again at any time, so no "stopped" is
// believed until it no longer can be.
//
// A move: told failed only when every execution of every update this job sent answered with a
// refusal, and the branch reads unmoved after the last of those answers. The shell records each
// execution before it sends it (`sent`), a second send of a command as much as the first, so an
// execution whose answer never comes (lost to an eviction, or never given) leaves the move unknown
// however long it waits, unless the branch reads at the new commit.
//
// Identity: every event from outside names what it is about (the attempt, and a container's run;
// the requester's cancel names the job's digest), and so does every command. An event about
// anything but the current attempt and run changes nothing; `current` tells the object whether a
// command is still the job's to run, and the object asks it of every command before running it:
// a start may land between a step's commit and the commands it queued. Each state accepts only the
// events `ACCEPTS` lists; any other changes nothing.

import { type Derived, derive, type Pr, type Request } from "./job.ts";
import { reached } from "./time.ts";

/** The whole job; also each container's inactivity timeout, which keeps it alive while idle. */
export const JOB_CEILING_MS = 90 * 60_000;
/** From a container's start: by then it must have fetched its spec. */
export const BOOT_MS = 5 * 60_000;
/** From the Publisher's start, as its own timeout counts. */
export const PREPARE_MS = 25 * 60_000;
export const PUBLISH_MS = 20 * 60_000;
/** From the spec's fetch, as the Rust's forty minutes count from the job having its spec. */
export const RUN_MS = 42 * 60_000;
/** From entering `Moving`: by then GitHub must have taken the update; then no more are tried. */
export const MOVE_MS = 10 * 60_000;
/** From the move's deadline: by then the last read must have answered, or the move ends unsure. */
export const CONFIRM_MS = 2 * 60_000;
/** From acceptance: an acceptance not finished by then is rolled back; the requester replays. */
export const STALE_MS = 60_000;
export const TICK_MS = 30_000;
export const STOP_TICK_MS = 5_000;
/**
 * From the last container's stop: by then the attempt's model calls have settled, or the result is
 * told without them. A call loses its client when its container stops, and the proxy ends it then,
 * or at its next poll of the record; one still counted after this has lost its end, and the
 * proxy's record cuts it at what it reserved, as `metered` reads it.
 */
export const SETTLE_MS = 60_000;
/** From the first delivery: then the job gives up telling the requester. */
export const NOTIFY_FOR_MS = 24 * 60 * 60_000;
export const PURGE_AFTER_MS = 7 * 24 * 60 * 60_000;

export type Container = "publisher" | "jobbox";
export type Failure =
  | "NotStarted"
  | "BootFailed"
  | "Lost"
  | "DeadlineExceeded"
  | "Cancelled"
  | "HeadMoved"
  /** Every execution of every update was refused, and the branch then read at its old head. */
  | "MoveFailed"
  /**
   * Whether the branch moved could not be told: an execution's answer never came, or no last read
   * did. Told as such, never as not moved.
   */
  | "MoveUnknown"
  | "Refused"
  | "Conflict"
  | "Rejected"
  /** The job's files failed the checks at done. */
  | "Invalid"
  /**
   * The job's program reported an outcome other than done: its reason. What it reported is
   * delivered beside the result (`delivered.ts`).
   */
  | "Unfinished";
export type Result =
  | { readonly _tag: "Output"; readonly output: string }
  | {
      readonly _tag: "Failure";
      readonly failure: Failure;
      readonly reason: string;
      /** The agent that could not be had, when that is why: the requester says so. */
      readonly agentUnavailable?: string;
    };

export type PrepareReport =
  | { readonly _tag: "Clean"; readonly created: string }
  | { readonly _tag: "Conflict" }
  | { readonly _tag: "Rejected"; readonly reason: string };
export type PublishReport =
  | { readonly _tag: "Created"; readonly created: string }
  | { readonly _tag: "Rejected"; readonly reason: string };

type BoxTag = "Preparing" | "Running" | "Publishing";

/** A phase that runs one container; it leaves once that container is confirmed stopped. */
interface Box {
  /** This phase's container: an answer about any other run changes nothing. */
  readonly run: number;
  readonly bootDeadline: number;
  /** When the phase must be over; for `Running`, none until its spec is fetched. */
  readonly deadline: number | null;
  readonly fetched: boolean;
  /**
   * The check count at the spec's fetch: from then nothing can start the container again, so a
   * "stopped" from any later check stays true. None while its start may still run.
   */
  readonly aliveAt?: number;
  /** What it reported: then it is stopped, and left. Nothing takes it back. */
  readonly ending?: Result | PrepareReport | PublishReport;
  /** Executions of its start sent and not yet answered: while any is, it may still come up. */
  readonly starts: number;
  /**
   * Executions of its start sent in all, answered or not: what paces a start issued again on the
   * platform's later word that it never ran. `starts` cannot, as it falls back as starts answer.
   */
  readonly sent?: number;
  /**
   * Its start's latest send not yet answered as started or not: the platform's later word that it
   * never ran is then about that send, and waits for its answer (`refusedAt`).
   */
  readonly sending?: boolean;
  /** When the platform said, during the latest send, that its start never ran. */
  readonly refusedAt?: number;
  /** The check count when the run, and any start of it in flight, was destroyed, if it was. */
  readonly destroyedAt?: number;
}

export interface Intent {
  readonly ref: string;
  readonly expectedOld: string;
  readonly newSha: string;
}

export type Phase =
  | { readonly _tag: "Accepting"; readonly leased: boolean }
  | ({ readonly _tag: BoxTag } & Box)
  /**
   * `awaiting`: the answer it waits for, the update's or a read's; or the next tick; or, past the
   * move's deadline, the last read's. `deadline`: the move's, then the last read's. `reads`: reads
   * issued, each numbered; `confirmFrom`: the count when reads became last, once every execution
   * sent had answered with a refusal, so a read asked before then never says "not moved".
   * `updates`: updates issued, each numbered, so a refusal of the one awaited is told from
   * another's. `unanswered`: an update's number for each execution of it the shell recorded
   * before sending, until a refusal of it answers; while any is, an execution may still land.
   */
  | {
      readonly _tag: "Moving";
      readonly intent: Intent;
      readonly deadline: number;
      readonly awaiting: "updating" | "waiting" | "reading" | "confirming";
      readonly reads: number;
      readonly confirmFrom?: number;
      readonly updates: number;
      readonly unanswered: ReadonlyArray<number>;
    }
  /**
   * `run`: the container to confirm stopped first, by a check after `aliveAt`. `starts`, as a
   * box's; while any is unanswered, by a check after `destroyedAt`, the check count when the run
   * was destroyed.
   */
  | {
      readonly _tag: "Stopping";
      readonly result: Result;
      readonly run: number;
      readonly aliveAt: number;
      readonly starts: number;
      readonly destroyedAt?: number;
    }
  /**
   * Ended, its containers stopped: the result waits for the attempt's model calls to settle, or
   * for `settleBy`, before it is told. Nothing runs, and nothing is asked of the world.
   */
  | {
      readonly _tag: "Settling";
      readonly result: Result;
      readonly settleBy: number;
    }
  | {
      readonly _tag: "Notifying";
      readonly result: Result;
      readonly firstNotifyAt: number;
      readonly nextNotifyAt: number;
      readonly attempts: number;
    }
  | {
      readonly _tag: "Delivered" | "Undeliverable";
      readonly result: Result;
      readonly purgeAt: number;
    };

export interface Job {
  readonly request: Request;
  readonly digest: string;
  /**
   * This attempt at the job: the object's number for it, higher for each start that begins one,
   * from a count it keeps apart from the record, so a deleted record never reuses one.
   */
  readonly attempt: number;
  readonly acceptedAt: number;
  readonly derived?: Derived;
  /** Containers this record has started: the last is run `runs`. Only grows. */
  readonly runs: number;
  /** Container checks this attempt has issued: the last is check `checks`. Only grows. */
  readonly checks: number;
  /**
   * When the attempt's last container was confirmed stopped; none before any was. Each later stop
   * moves it, on purpose: the bound counts from the last container, even for a call orphaned by an
   * earlier one.
   */
  readonly stoppedAt?: number;
  readonly phase: Phase;
  /**
   * When the machine's alarm is next due: `nextAlarm` as of the step that stored this record or
   * took its tick. The shell's, written as it stores the record; no other event moves it.
   */
  readonly tickAt?: number;
}

export type Reply =
  | { readonly _tag: "Accepted"; readonly acceptedAt: number }
  | { readonly _tag: "Refused"; readonly reason: "AtCapacity" | "GitHubUnavailable" | "Accepting" }
  | { readonly _tag: "IdReused" };

type Of = { readonly attempt: number };
type OfRun = Of & { readonly run: number };

export type Command =
  /** Answers the start being served. */
  | { readonly _tag: "Reply"; readonly reply: Reply }
  | ({ readonly _tag: "AcquireLease"; readonly acceptedAt: number } & Of)
  /** Its stamp is the acquire's: the slots remember the release until no acquire of it can land. */
  | ({ readonly _tag: "ReleaseLease"; readonly acceptedAt: number } & Of)
  | ({ readonly _tag: "ReadPr" | "Revoke" | "Purge" } & Of)
  | ({
      readonly _tag: "StartContainer";
      readonly container: Container;
      readonly inactivityTimeoutMs: number;
      /**
       * Its run's start was sent this many times before: owed as that start's next paced retry,
       * never at once. None: a first start.
       */
      readonly sent?: number;
      /** When the refusal it answers was heard: its pacing counts from then. None: now. */
      readonly after?: number;
    } & OfRun)
  /** Stops the run; issued with check `check`, and wanted only until a later check is. */
  | ({ readonly _tag: "StopContainer"; readonly check: number } & OfRun)
  /**
   * Destroys the run, and any start of it still in flight, and no other run; issued with check
   * `check`, and wanted only until a later check is, or the run is destroyed.
   */
  | ({ readonly _tag: "DestroyRuns"; readonly check: number } & OfRun)
  /**
   * Asks whether the run still runs. Its answer names `check`. With `inactivityTimeoutMs`, a
   * liveness check while the run works: one found running gets that inactivity timeout again.
   * Without, a check that it stopped: it touches nothing.
   */
  | ({
      readonly _tag: "CheckContainer";
      readonly check: number;
      readonly inactivityTimeoutMs?: number;
    } & OfRun)
  /** Updates the branch under the intent; its answer names `update`. */
  | ({ readonly _tag: "UpdateBranch"; readonly intent: Intent; readonly update: number } & Of)
  /** Reads the branch; its answer names `read`. */
  | ({ readonly _tag: "ReadBranch"; readonly ref: string; readonly read: number } & Of)
  /** Hands over the result; the `delivery`th time, wanted only until another is tried. */
  | ({ readonly _tag: "Deliver"; readonly delivery: number } & Of);

export type Event =
  | ({ readonly _tag: "Start"; readonly request: Request; readonly digest: string } & Of)
  | { readonly _tag: "Alarm" }
  | { readonly _tag: "Cancel"; readonly digest: string }
  | ({
      readonly _tag:
        | "LeaseAcquired"
        | "AtCapacity"
        | "GitHubUnavailable"
        | "Ack"
        | "DeliveryFailed";
    } & Of)
  | ({ readonly _tag: "PrRead"; readonly pr: Pr } & Of)
  /**
   * GitHub's answer to an update: it moved the branch, or refused to. An update GitHub did not
   * answer is no event: it may still land.
   */
  | ({ readonly _tag: "BranchUpdated" | "BranchUpdateFailed"; readonly update: number } & Of)
  /** The shell is about to send an execution of `update`: a first, or one again. */
  | ({ readonly _tag: "UpdateSent"; readonly update: number } & Of)
  | ({ readonly _tag: "BranchRead"; readonly read: number; readonly sha: string } & Of)
  /** The JobBox's spec served by the mailbox; the Publisher's word that it has its own. */
  | ({ readonly _tag: "NotStarted" | "SpecFetched" | "PublisherFetched" } & OfRun)
  /**
   * The shell is about to send an execution of the run's start, a first or one again; one of
   * them started it; the run, and any start of it in flight, was destroyed.
   */
  | ({ readonly _tag: "StartSent" | "ContainerStarted" | "RunsDestroyed" } & OfRun)
  /**
   * The platform reported, after a start of the run answered, that the container never ran: its
   * start is issued again while the run boots, bounded by its boot deadline as every start is.
   */
  | ({ readonly _tag: "StartRefused" } & OfRun)
  /** The job's files at done, as checked: its output, or why they were refused. */
  | ({ readonly _tag: "Done"; readonly result: Result } & OfRun)
  | ({ readonly _tag: "Prepared"; readonly report: PrepareReport } & OfRun)
  | ({ readonly _tag: "Published"; readonly report: PublishReport } & OfRun)
  | ({
      readonly _tag: "ContainerStatus";
      readonly check: number;
      readonly running: boolean;
    } & OfRun);

export type State =
  | "Accepting"
  | "Leased"
  | `${BoxTag}:${"booting" | "working" | "ending"}`
  | "Preparing:conflict"
  | `Moving:${"updating" | "waiting" | "reading" | "confirming"}`
  | "Stopping"
  | "Settling"
  | "Notifying"
  | "Delivered"
  | "Undeliverable";

export const stateOf = (job: Job): State => {
  const p = job.phase;
  switch (p._tag) {
    case "Accepting":
      return p.leased ? "Leased" : "Accepting";
    case "Preparing":
    case "Running":
    case "Publishing":
      // A Publisher that found a conflict is stopping before any result: a cancel still counts.
      if (p.ending?._tag === "Conflict") return "Preparing:conflict";
      return `${p._tag}:${p.ending !== undefined ? "ending" : p.fetched ? "working" : "booting"}`;
    case "Moving":
      return `Moving:${p.awaiting}`;
    default:
      return p._tag;
  }
};

type Tag = Event["_tag"];
const box = (
  report: Tag,
  cancel: boolean,
  fetched: Tag,
): Record<"booting" | "working" | "ending", Array<Tag>> => ({
  booting: [
    "StartSent",
    "ContainerStarted",
    "NotStarted",
    "StartRefused",
    fetched,
    "ContainerStatus",
    "Alarm",
    ...(cancel ? ["Cancel" as const] : []),
  ],
  working: [
    report,
    "ContainerStarted",
    "NotStarted",
    "ContainerStatus",
    "Alarm",
    ...(cancel ? ["Cancel" as const] : []),
  ],
  ending: ["ContainerStarted", "NotStarted", "RunsDestroyed", "ContainerStatus", "Alarm"],
});
// A Publisher's word counts only in a Publisher's phase; the JobBox's only from its mailbox.
const PREPARING = box("Prepared", true, "PublisherFetched");
const RUNNING = box("Done", true, "SpecFetched");
const PUBLISHING = box("Published", false, "PublisherFetched");

/**
 * The events each state accepts, besides `Start`, whose rules are its own. A cancel is accepted
 * before the run's result only, from accepting on: not after "done".
 */
export const ACCEPTS: Record<State, ReadonlyArray<Tag>> = {
  Accepting: ["LeaseAcquired", "AtCapacity", "Alarm", "Cancel"],
  Leased: ["PrRead", "GitHubUnavailable", "Alarm", "Cancel"],
  "Preparing:booting": PREPARING.booting,
  "Preparing:working": PREPARING.working,
  "Preparing:ending": PREPARING.ending,
  "Preparing:conflict": [...PREPARING.ending, "Cancel"],
  "Running:booting": RUNNING.booting,
  "Running:working": RUNNING.working,
  "Running:ending": RUNNING.ending,
  "Publishing:booting": PUBLISHING.booting,
  "Publishing:working": PUBLISHING.working,
  "Publishing:ending": PUBLISHING.ending,
  // An update's success is a fact about the branch whenever it arrives.
  "Moving:updating": ["UpdateSent", "BranchUpdated", "BranchUpdateFailed", "Alarm"],
  // Every answer to an update counts, whenever it comes.
  "Moving:waiting": ["BranchUpdated", "BranchUpdateFailed", "Alarm"],
  "Moving:reading": ["BranchUpdated", "BranchUpdateFailed", "BranchRead", "Alarm"],
  "Moving:confirming": ["BranchUpdated", "BranchUpdateFailed", "BranchRead", "Alarm"],
  Stopping: ["ContainerStarted", "NotStarted", "RunsDestroyed", "ContainerStatus", "Alarm"],
  Settling: ["Alarm"],
  Notifying: ["Ack", "DeliveryFailed", "Alarm"],
  Delivered: ["Alarm"],
  Undeliverable: ["Alarm"],
};

/** The container run the job's phase is about, if any. */
/** The phase as a container phase, if it is one. */
const boxOf = (p: Phase): ({ readonly _tag: BoxTag } & Box) | undefined =>
  p._tag === "Preparing" || p._tag === "Running" || p._tag === "Publishing" ? p : undefined;

const runOf = (p: Phase): number | undefined => (p._tag === "Stopping" ? p.run : boxOf(p)?.run);

/** Whether `e` is about this job's current attempt, and its current container. */
const about = (job: Job, e: Event): boolean => {
  if (e._tag === "Alarm") return true;
  if (e._tag === "Cancel") return e.digest === job.digest;
  if (e.attempt !== job.attempt) return false;
  return !("run" in e) || e.run === runOf(job.phase);
};

/**
 * What the shell tells the machine before it sends `c`, in the transaction that finds it current:
 * every send of an update, and of a container's start, a second as much as the first. None for
 * the other commands.
 */
export const sent = (c: Command): Event | undefined =>
  c._tag === "UpdateBranch"
    ? { _tag: "UpdateSent", attempt: c.attempt, update: c.update }
    : c._tag === "StartContainer"
      ? { _tag: "StartSent", attempt: c.attempt, run: c.run }
      : undefined;

/** What makes a command still the job's to send, as `current` reads it. */
export interface Wanted<C> {
  /** The states it is sent in. */
  readonly in: (state: State, c: C) => boolean;
  /** The run and counter it names are the record's latest: an earlier one is superseded. */
  readonly latest: (job: Job, c: C) => boolean;
  /** Sent only before this time: past it, struck. None: no deadline of its own. */
  readonly until: (job: Job, c: C) => number;
}
type Commanded = Exclude<Command["_tag"], "Reply" | "ReleaseLease" | "Revoke" | "Purge">;
type Of_<T extends Commanded> = Extract<Command, { _tag: T }>;
const ALWAYS = () => true;
const NEVER = () => Infinity;
const box_ = (job: Job) => boxOf(job.phase);
const moving_ = (job: Job) => job.phase as Extract<Phase, { _tag: "Moving" }>;
/**
 * Each deadline is one function, which the table, the machine's steps and its alarm all read, each
 * through `reached`: wanted before it, past from it, woken at it.
 */
const ceiling = (job: Job) => job.acceptedAt + JOB_CEILING_MS;
/** An acceptance not leased and read by now is stale. */
const staleAt = (job: Job) => job.acceptedAt + STALE_MS;
/** Delivery is given up from here. */
const notifyEndsAt = (p: Extract<Phase, { _tag: "Notifying" }>) => p.firstNotifyAt + NOTIFY_FOR_MS;
/** The phase's container run, and the check after which a stop of it is issued. */
const sameRun = (job: Job, c: { readonly run: number }) => c.run === runOf(job.phase);
/** The states that stop a container: where a stop, a check that it stopped, or a destroy is sent. */
const stops = (s: State) => s === "Stopping" || s.endsWith(":ending") || s === "Preparing:conflict";
/** The box's container works: booting or working, before its deadlines and the job's ceiling. */
const works = (s: State) => s.endsWith(":booting") || s.endsWith(":working");
/** When the phase's container must be done: the first of its deadlines and the job's ceiling. */
export const boxEndsAt = (job: Job) => {
  const b = box_(job);
  return b === undefined ? -Infinity : boxDeadline(b, ceiling(job));
};
/** The first of a box's boot deadline, until its spec is fetched, its own deadline and `max`. */
const boxDeadline = (b: Box, max: number) =>
  Math.min(b.fetched ? Infinity : b.bootDeadline, b.deadline ?? Infinity, max);

/**
 * Every command's rule: the states it is wanted in, the run and counter that must be the record's
 * latest, and its deadline. `current` is this table and nothing else.
 */
export const WANTED: { readonly [T in Commanded]: Wanted<Of_<T>> } = {
  AcquireLease: {
    in: (s) => s === "Accepting",
    latest: ALWAYS,
    until: staleAt,
  },
  ReadPr: { in: (s) => s === "Leased", latest: ALWAYS, until: staleAt },
  StartContainer: {
    in: (s) => s.endsWith(":booting"),
    latest: sameRun,
    until: boxEndsAt,
  },
  StopContainer: {
    in: stops,
    latest: (job, c) => sameRun(job, c) && c.check === job.checks,
    until: NEVER,
  },
  // A liveness check renews the container's inactivity timeout: only while it works, and never
  // past its deadlines. A check that it stopped touches nothing, and is wanted until answered.
  CheckContainer: {
    in: (s, c) => (c.inactivityTimeoutMs === undefined ? stops(s) : works(s)),
    latest: (job, c) => sameRun(job, c) && c.check === job.checks,
    until: (job, c) => (c.inactivityTimeoutMs === undefined ? Infinity : boxEndsAt(job)),
  },
  DestroyRuns: {
    in: stops,
    latest: (job, c) => {
      const p = job.phase as { readonly destroyedAt?: number };
      return sameRun(job, c) && c.check === job.checks && p.destroyedAt === undefined;
    },
    until: NEVER,
  },
  UpdateBranch: {
    in: (s) => s === "Moving:updating",
    latest: (job, c) => c.update === moving_(job).updates,
    until: (job) => moving_(job).deadline,
  },
  ReadBranch: {
    in: (s) => s === "Moving:reading" || s === "Moving:confirming",
    latest: (job, c) => c.read === moving_(job).reads,
    // A last read is asked only before the confirmation's own deadline.
    until: (job) => (moving_(job).awaiting === "confirming" ? moving_(job).deadline : Infinity),
  },
  Deliver: {
    in: (s) => s === "Notifying",
    latest: (job, c) => {
      const p = job.phase as Extract<Phase, { _tag: "Notifying" }>;
      return c.delivery === p.attempts;
    },
    until: (job) => notifyEndsAt(job.phase as Extract<Phase, { _tag: "Notifying" }>),
  },
};

/**
 * Whether `c` is still the job's to send at `now`: of the record's attempt, in a state `WANTED`
 * gives it, naming the record's latest run and counter, and before its deadline. One that is not
 * is struck, never sent. No clock decides whether one already sent can still land: only its
 * answer, or a read, says that. `ReleaseLease` and `Revoke` are judged by who receives them,
 * against the attempt they name; a purge is the object's own, judged by its attempt as it runs.
 */
export const current = (job: Job | undefined, c: Command, now: number): boolean => {
  if (c._tag === "Reply" || c._tag === "ReleaseLease" || c._tag === "Revoke") return true;
  if (c._tag === "Purge") return false;
  if (job === undefined || c.attempt !== job.attempt) return false;
  const rule = WANTED[c._tag] as Wanted<typeof c>;
  return rule.in(stateOf(job), c) && rule.latest(job, c) && !reached(rule.until(job, c), now);
};

const fail = (failure: Failure, reason: string = failure): Result => ({
  _tag: "Failure",
  failure,
  reason,
});
const backoff = (attempts: number) => TICK_MS * 2 ** Math.min(attempts, 8);

type Out = { readonly job: Job | undefined; readonly effects: ReadonlyArray<Command> };
const out = (job: Job | undefined, ...effects: Array<Command>): Out => ({ job, effects });

/** Checks `run`, stopping it first if `stop`: the check is numbered on the record. */
const check = (job: Job, run: number, stop: boolean): Out => {
  const checks = job.checks + 1;
  const asked: Command = stop
    ? { _tag: "CheckContainer", attempt: job.attempt, run, check: checks }
    : {
        _tag: "CheckContainer",
        attempt: job.attempt,
        run,
        check: checks,
        inactivityTimeoutMs: JOB_CEILING_MS,
      };
  return stop
    ? out(
        { ...job, checks },
        { _tag: "StopContainer", attempt: job.attempt, run, check: checks },
        asked,
      )
    : out({ ...job, checks }, asked);
};
/** Checks after the returned count are the only ones whose "stopped" is believed. */
const since = (job: Job, b: Box): number => b.aliveAt ?? job.checks;
const ending = (job: Job): Array<Command> => [
  { _tag: "Revoke", attempt: job.attempt },
  { _tag: "ReleaseLease", attempt: job.attempt, acceptedAt: job.acceptedAt },
];

const LIMIT: Record<BoxTag, number | null> = {
  Preparing: PREPARE_MS,
  Running: null,
  Publishing: PUBLISH_MS,
};
/** The container each phase of the box runs. */
export const CONTAINER: Record<BoxTag, Container> = {
  Preparing: "publisher",
  Running: "jobbox",
  Publishing: "publisher",
};

const startBox = (job: Job, tag: BoxTag, now: number): Out => {
  const run = job.runs + 1;
  const limit = LIMIT[tag];
  const phase = {
    _tag: tag,
    run,
    bootDeadline: now + BOOT_MS,
    deadline: limit === null ? null : now + limit,
    fetched: false,
    starts: 0,
  };
  return out(
    { ...job, runs: run, phase },
    {
      _tag: "StartContainer",
      attempt: job.attempt,
      run,
      container: CONTAINER[tag],
      inactivityTimeoutMs: JOB_CEILING_MS,
    },
  );
};

const notify = (job: Job, result: Result, now: number): Out =>
  out(
    {
      ...job,
      phase: {
        _tag: "Notifying",
        result,
        firstNotifyAt: now,
        nextNotifyAt: now + backoff(0),
        attempts: 1,
      },
    },
    ...ending(job),
    { _tag: "Deliver", attempt: job.attempt, delivery: 1 },
  );

/**
 * Ended with `result`, its containers stopped: waits in `Settling` for the attempt's calls, its
 * bound from the last container's stop (`stoppedAt`), or from now when none ever ran. Only `step`'s
 * gate leaves it, for `Notifying`.
 */
const settling = (job: Job, result: Result, now: number): Out =>
  out({
    ...job,
    phase: { _tag: "Settling", result, settleBy: (job.stoppedAt ?? now) + SETTLE_MS },
  });

/** Ends with `result`: once the box's container is confirmed stopped, or at once with none. */
const finish = (job: Job, result: Result, now: number, b?: Box): Out =>
  b === undefined
    ? settling(job, result, now)
    : stopping({
        ...job,
        phase: {
          _tag: "Stopping",
          result,
          run: b.run,
          aliveAt: since(job, b),
          starts: b.starts,
        },
      });

/** Stops and checks `run`; with a start unanswered, destroys the run and its starts in flight too. */
const stopRun = (job: Job, run: number, s: { starts: number; destroyedAt?: number }): Out => {
  const stopped = check(job, run, true);
  return s.starts > 0 && s.destroyedAt === undefined
    ? out(stopped.job, ...stopped.effects, {
        _tag: "DestroyRuns",
        attempt: job.attempt,
        run,
        check: (stopped.job as Job).checks,
      })
    : stopped;
};
const stopping = (job: Job): Out => {
  const p = job.phase as Extract<Phase, { _tag: "Stopping" }>;
  return stopRun(job, p.run, p);
};

/**
 * Whether a "stopped" answer is believed: from a check after `from`, and, while a start is
 * unanswered, after the run was destroyed.
 */
const stoppedBy = (
  e: { readonly running: boolean; readonly check: number },
  from: number,
  s: { readonly starts: number; readonly destroyedAt?: number },
): boolean =>
  !e.running &&
  e.check > from &&
  (s.starts === 0 || (s.destroyedAt !== undefined && e.check > s.destroyedAt));

/** What a deadline passed by `now` makes of the job, before the event is taken; else nothing. */
const overdue = (job: Job, now: number): Out | undefined => {
  const p = job.phase;
  if (p._tag === "Accepting")
    // Its lease may have been granted and the answer lost: released by attempt, it is safe.
    return reached(staleAt(job), now) ? out(undefined, ...ending(job)) : undefined;
  // The move's outcome is a fact about the branch, whenever GitHub tells it: its deadline only
  // ends the trying, in its own state.
  const b = boxOf(p);
  if (b === undefined || b.ending !== undefined) return undefined;
  if (pastCeiling(job, now)) return finish(job, fail("DeadlineExceeded", CEILING), now, b);
  if (!b.fetched && reached(b.bootDeadline, now)) return finish(job, fail("BootFailed"), now, b);
  if (b.deadline !== null && reached(b.deadline, now))
    return finish(job, fail("DeadlineExceeded"), now, b);
  return undefined;
};

/** Whether a deadline has passed by `now`: then the job takes nothing but what that makes of it. */
export const pastDeadline = (job: Job, now: number): boolean => overdue(job, now) !== undefined;

const moving = (job: Job, created: string, now: number): Out => {
  // Nothing to move (a PR already on its trunk), as the Rust skips a layer that did not move.
  if (job.request.publishMode === "createOnly" || created === job.request.expectedHead)
    return finish(job, { _tag: "Output", output: created }, now);
  // The push to a fork lands with the fork's own slice.
  if (job.derived?.fork !== false) return finish(job, fail("Refused", "fork push"), now);
  const intent = {
    ref: job.derived.headRef,
    expectedOld: job.request.expectedHead,
    newSha: created,
  };
  return out(
    {
      ...job,
      phase: {
        _tag: "Moving",
        intent,
        deadline: now + MOVE_MS,
        awaiting: "updating",
        reads: 0,
        updates: 1,
        unanswered: [],
      },
    },
    { _tag: "UpdateBranch", attempt: job.attempt, intent, update: 1 },
  );
};

/** The job's own: past it, no phase is begun, and none that runs goes on. */
const pastCeiling = (job: Job, now: number) => reached(ceiling(job), now);
const CEILING = "past the job's ceiling";

/**
 * Whether a container of the job's attempt may run, or still be started: from its acceptance until
 * the machine confirms the last stopped, and moves on to a phase that starts none.
 */
export const containersMay = (job: Job): boolean =>
  job.phase._tag === "Accepting" || job.phase._tag === "Stopping" || boxOf(job.phase) !== undefined;

/** Where a container phase goes once its container is confirmed stopped. */
const leave = (job: Job, tag: BoxTag, b: Box, now: number): Out => {
  const end = b.ending;
  const next = (to: BoxTag) =>
    pastCeiling(job, now)
      ? finish(job, fail("DeadlineExceeded", CEILING), now)
      : startBox(job, to, now);
  if (end === undefined) return finish(job, b.fetched ? fail("Lost") : fail("BootFailed"), now);
  switch (end._tag) {
    case "Clean":
    case "Created":
      return moving(job, end.created, now);
    case "Conflict":
      return job.derived?.agent === true ? next("Running") : finish(job, fail("Conflict"), now);
    case "Rejected":
      return finish(job, fail("Rejected", end.reason), now);
    case "Output":
      return tag === "Running" && (job.request.task === "rebase" || job.request.task === "fix")
        ? next("Publishing")
        : finish(job, end, now);
    case "Failure":
      return finish(job, end, now);
  }
};

const startEvent = (
  job: Job | undefined,
  e: Extract<Event, { _tag: "Start" }>,
  now: number,
): Out => {
  const p = job?.phase;
  const retryable =
    p?._tag === "Delivered" &&
    p.result._tag === "Failure" &&
    (p.result.failure === "NotStarted" || p.result.failure === "BootFailed");
  // A fresh attempt is numbered after the last: an older start, delivered late, begins nothing.
  if (job === undefined || (retryable && job.digest === e.digest && e.attempt > job.attempt)) {
    const fresh: Job = {
      request: e.request,
      digest: e.digest,
      attempt: e.attempt,
      acceptedAt: now,
      runs: job?.runs ?? 0,
      checks: 0,
      phase: { _tag: "Accepting", leased: false },
    };
    // The record it replaces takes its attempt's token and lease with it.
    return out(fresh, ...(job === undefined ? [] : ending(job)), {
      _tag: "AcquireLease",
      attempt: e.attempt,
      acceptedAt: now,
    });
  }
  const reply = (r: Reply) => out(job, { _tag: "Reply", reply: r });
  if (job.digest !== e.digest) return reply({ _tag: "IdReused" });
  if (job.phase._tag === "Accepting") return reply({ _tag: "Refused", reason: "Accepting" });
  return reply({ _tag: "Accepted", acceptedAt: job.acceptedAt });
};

/**
 * What the object reads as it steps, in the step's own transaction, for the machine to judge by:
 * how many of `attempt`'s model calls are in flight then.
 */
export interface Facts {
  readonly attempt: number;
  readonly inFlight: number;
}

/** No calls in flight: what a step is judged by when the object gives no facts. */
export const SETTLED: Facts = { attempt: 0, inFlight: 0 };

/**
 * The machine's step: the event taken, then the one gate to `Notifying`. A job that ends goes to
 * `Settling`, from any path; the result is told from there only once none of the attempt's calls
 * is in flight, by the facts read in this step's transaction, or once its bound has passed.
 */
export const step = (job: Job | undefined, e: Event, now: number, facts = SETTLED): Out => {
  const next = transition(job, e, now);
  const p = next.job?.phase;
  // An event the state does not take changes nothing, the gate included.
  const taken = job === undefined || ACCEPTS[stateOf(job)].includes(e._tag);
  if (!taken || next.job === undefined || p?._tag !== "Settling") return next;
  const inFlight = facts.attempt === next.job.attempt ? facts.inFlight : 0;
  if (inFlight > 0 && !reached(p.settleBy, now)) return next;
  const told = notify(next.job, p.result, now);
  return out(told.job, ...next.effects, ...told.effects);
};

const transition = (job: Job | undefined, e: Event, now: number): Out => {
  if (e._tag === "Start") return startEvent(job, e, now);
  if (job === undefined || !ACCEPTS[stateOf(job)].includes(e._tag) || !about(job, e))
    return out(job);
  // A send the shell records is counted whatever the time: the send is made. Then the deadline.
  if (e._tag === "StartSent") {
    const b = boxOf(job.phase) as Box & { readonly _tag: BoxTag };
    // A send supersedes a refusal heard before it: it is that refusal's start, or a retry owed
    // already, which stands.
    const counted = {
      ...job,
      phase: {
        ...b,
        starts: b.starts + 1,
        sent: (b.sent ?? 0) + 1,
        sending: true,
        refusedAt: undefined,
      },
    };
    return overdue(counted, now) ?? out(counted);
  }
  const late = overdue(job, now);
  if (late !== undefined) return late;
  const p = job.phase;
  const same = out(job);
  const refused = (reason: "AtCapacity" | "GitHubUnavailable"): Command => ({
    _tag: "Reply",
    reply: { _tag: "Refused", reason },
  });
  switch (p._tag) {
    case "Accepting": {
      // Cancelled before any container: the start is answered, and the job ends there, delivered
      // as a cancelled job is, its lease released.
      if (e._tag === "Cancel") {
        const ended = finish(job, fail("Cancelled"), now);
        return out(
          ended.job,
          { _tag: "Reply", reply: { _tag: "Accepted", acceptedAt: job.acceptedAt } },
          ...ended.effects,
        );
      }
      if (!p.leased) {
        // A refusal can outrun the answer of the same acquire sent again, which a freed slot
        // let through: the attempt's lease, if it has one, goes with the record.
        if (e._tag === "AtCapacity") {
          const release: Command = {
            _tag: "ReleaseLease",
            attempt: job.attempt,
            acceptedAt: job.acceptedAt,
          };
          return out(undefined, release, refused("AtCapacity"));
        }
        if (e._tag === "LeaseAcquired") {
          return out(
            { ...job, phase: { _tag: "Accepting", leased: true } },
            { _tag: "ReadPr", attempt: job.attempt },
          );
        }
        return same;
      }
      if (e._tag === "GitHubUnavailable")
        return out(undefined, ...ending(job), refused("GitHubUnavailable"));
      if (e._tag !== "PrRead") return same;
      const accepted: Command = {
        _tag: "Reply",
        reply: { _tag: "Accepted", acceptedAt: job.acceptedAt },
      };
      const d = derive(job.request, e.pr);
      const next =
        d._tag === "Refused"
          ? finish(job, fail(d.reason === "head moved" ? "HeadMoved" : "Refused", d.reason), now)
          : startBox(
              { ...job, derived: d.job },
              job.request.task === "rebase" ? "Preparing" : "Running",
              now,
            );
      return out(next.job, accepted, ...next.effects);
    }
    case "Preparing":
    case "Running":
    case "Publishing": {
      const at = (b: Partial<Box>) => out({ ...job, phase: { ...p, ...b } });
      const answered = {
        ...p,
        starts: Math.max(0, p.starts - 1),
        sending: false,
        refusedAt: undefined,
      };
      /** The run's start issued again, paced from `at`, as its next retry would be. */
      const again = (at: number): Command => ({
        _tag: "StartContainer",
        attempt: job.attempt,
        run: p.run,
        container: CONTAINER[p._tag],
        inactivityTimeoutMs: JOB_CEILING_MS,
        sent: Math.max(1, p.sent ?? 0),
        after: at,
      });
      // Up when it answered: a check asked before then proves nothing of it. While it boots, none
      // is believed at all. Refused meanwhile, while it still boots: started again, paced.
      if (e._tag === "ContainerStarted") {
        if (p.fetched || p.ending !== undefined)
          return out({ ...job, phase: { ...answered, aliveAt: job.checks } });
        const refused = p.refusedAt;
        return out({ ...job, phase: answered }, ...(refused === undefined ? [] : [again(refused)]));
      }
      if (e._tag === "Cancel") return finish(job, fail("Cancelled"), now, p);
      // Taken only while it boots: its spec not fetched, its run not ending. During a send, it is
      // that send's: kept with the run until the send is answered. Else the start is issued again.
      if (e._tag === "StartRefused")
        return p.sending === true ? at({ refusedAt: p.refusedAt ?? now }) : out(job, again(now));
      if (e._tag === "NotStarted")
        return p.fetched || p.ending !== undefined
          ? out({ ...job, phase: answered })
          : finish(job, fail("NotStarted"), now, answered);
      if (e._tag === "SpecFetched" || e._tag === "PublisherFetched")
        return at({ fetched: true, deadline: p.deadline ?? now + RUN_MS, aliveAt: job.checks });
      if (e._tag === "Done")
        return stopRun({ ...job, phase: { ...p, ending: e.result } }, p.run, p);
      if (e._tag === "Prepared" || e._tag === "Published")
        return stopRun({ ...job, phase: { ...p, ending: e.report } }, p.run, p);
      if (e._tag === "RunsDestroyed")
        return p.destroyedAt === undefined ? at({ destroyedAt: job.checks }) : same;
      // While a start is unanswered, it may still bring the container up: not stopped.
      if (e._tag === "ContainerStatus")
        return stoppedBy(e, since(job, p), p)
          ? leave({ ...job, stoppedAt: now }, p._tag, p, now)
          : same;
      // The alarm.
      return p.ending !== undefined ? stopRun(job, p.run, p) : check(job, p.run, false);
    }
    case "Moving": {
      const done = finish(job, { _tag: "Output", output: p.intent.newSha }, now);
      const confirming = p.awaiting === "confirming";
      /** Past the move's deadline no update is tried: the branch is read, one last time. */
      const past = !confirming && reached(p.deadline, now);
      /** Every execution sent has answered with a refusal: from now, a read is the last. */
      const last = (q: typeof p) =>
        q.confirmFrom === undefined && q.unanswered.length === 0
          ? { ...q, confirmFrom: p.reads }
          : q;
      const read = (q: typeof p): Out => {
        const reads = q.reads + 1;
        return out(
          { ...job, phase: { ...q, reads } },
          { _tag: "ReadBranch", attempt: job.attempt, ref: q.intent.ref, read: reads },
        );
      };
      const confirm = (q: typeof p) =>
        read(last({ ...q, awaiting: "confirming", deadline: now + CONFIRM_MS }));
      if (e._tag === "UpdateSent")
        return out({ ...job, phase: { ...p, unanswered: [...p.unanswered, e.update] } });
      if (e._tag === "BranchUpdated") return done;
      if (e._tag === "BranchUpdateFailed") {
        // One execution of it answered: one of its sends, if any is still unanswered.
        const at = p.unanswered.indexOf(e.update);
        const q = at < 0 ? p : { ...p, unanswered: p.unanswered.toSpliced(at, 1) };
        if (confirming) return out({ ...job, phase: last(q) });
        // The update awaited was refused: read again on the next tick, not at once.
        if (p.awaiting === "updating" && e.update === p.updates)
          return past ? confirm(q) : out({ ...job, phase: { ...q, awaiting: "waiting" } });
        return q === p ? same : out({ ...job, phase: q });
      }
      if (e._tag === "Alarm") {
        if (!confirming) return past ? confirm(p) : read({ ...p, awaiting: "reading" });
        return reached(p.deadline, now)
          ? finish(job, fail("MoveUnknown", "could not tell whether the branch moved"), now)
          : read(p);
      }
      if (e._tag !== "BranchRead") return same;
      if (e.sha === p.intent.newSha) return done;
      if (confirming) {
        // A read asked while an execution could still land proves nothing.
        if (p.confirmFrom === undefined || e.read <= p.confirmFrom) return same;
        return e.sha === p.intent.expectedOld
          ? finish(job, fail("MoveFailed", "GitHub refused the update"), now)
          : finish(job, fail("HeadMoved"), now);
      }
      if (past) return confirm(p);
      if (e.sha === p.intent.expectedOld) {
        const update = p.updates + 1;
        return out(
          { ...job, phase: { ...p, awaiting: "updating", updates: update } },
          { _tag: "UpdateBranch", attempt: job.attempt, intent: p.intent, update },
        );
      }
      return finish(job, fail("HeadMoved"), now);
    }
    case "Stopping": {
      if (e._tag === "ContainerStarted" || e._tag === "NotStarted") {
        const starts = Math.max(0, p.starts - 1);
        // Up when it answered: a check asked before then proves nothing of it.
        const aliveAt = e._tag === "ContainerStarted" ? job.checks : p.aliveAt;
        return out({ ...job, phase: { ...p, starts, aliveAt } });
      }
      if (e._tag === "RunsDestroyed")
        return p.destroyedAt === undefined
          ? out({ ...job, phase: { ...p, destroyedAt: job.checks } })
          : same;
      if (e._tag === "ContainerStatus")
        return stoppedBy(e, p.aliveAt, p)
          ? settling({ ...job, stoppedAt: now }, p.result, now)
          : same;
      return stopping(job);
    }
    // Only the tick: `step`'s gate tells the result once the calls have settled, or at the bound.
    case "Settling":
      return same;
    case "Notifying": {
      const giveUp = reached(notifyEndsAt(p), now);
      if (e._tag === "Ack")
        return out({
          ...job,
          phase: { _tag: "Delivered", result: p.result, purgeAt: now + PURGE_AFTER_MS },
        });
      if (giveUp) {
        return out(
          {
            ...job,
            phase: { _tag: "Undeliverable", result: p.result, purgeAt: now + PURGE_AFTER_MS },
          },
          ...ending(job),
        );
      }
      // A failure waits for the retry its delivery scheduled, on the alarm.
      if (e._tag === "DeliveryFailed") return same;
      if (!reached(p.nextNotifyAt, now)) return same;
      return out(
        {
          ...job,
          phase: { ...p, attempts: p.attempts + 1, nextNotifyAt: now + backoff(p.attempts) },
        },
        ...ending(job),
        { _tag: "Deliver", attempt: job.attempt, delivery: p.attempts + 1 },
      );
    }
    case "Delivered":
    case "Undeliverable":
      return reached(p.purgeAt, now)
        ? out(undefined, ...ending(job), { _tag: "Purge", attempt: job.attempt })
        : same;
  }
};

/** When the job's alarm next fires: never before `now`, and never at `now` twice in a row. */
export const nextAlarm = (job: Job, now: number): number => {
  const p = job.phase;
  const at = (() => {
    switch (p._tag) {
      case "Accepting":
        return staleAt(job);
      case "Preparing":
      case "Running":
      case "Publishing":
        if (p.ending !== undefined) return now + STOP_TICK_MS;
        return boxDeadline(p, Math.min(ceiling(job), now + TICK_MS));
      case "Moving":
        return Math.min(p.deadline, now + TICK_MS);
      case "Stopping":
        return now + STOP_TICK_MS;
      case "Settling":
        return Math.min(now + STOP_TICK_MS, p.settleBy);
      case "Notifying":
        return Math.min(p.nextNotifyAt, notifyEndsAt(p));
      case "Delivered":
      case "Undeliverable":
        return p.purgeAt;
    }
  })();
  return Math.max(now, at);
};
