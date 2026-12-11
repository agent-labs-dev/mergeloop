// The runner of one job, as a pure machine: `step` takes the job's record, an event and the time,
// and gives the next record and the commands to run. The object commits the record and
// `nextAlarm` in one transaction, then runs the commands.
//
// Time: `now` is the object's own clock when it receives the event. Nothing the container or the
// requester says sets it, and every deadline is checked against it, for every event, before the
// event advances anything: an outcome follows when an event arrived, not whether the alarm or the
// event was taken first. A result recorded before its deadline stands.
//
// Evidence: an answer about a container is true only of the moment it was asked. Each check has a
// number, from a count on the record that only grows, and its answer carries it; "stopped" is
// believed only from a check issued after the last thing that could have started the container or
// shown it alive. While a phase boots, its start may be run again at any time, so no "stopped" is
// believed until it no longer can be.
//
// Identity: every event from outside names what it is about (the attempt, and a container's run;
// the requester's cancel names the job's digest), and so does every command. An event about
// anything but the current attempt and run changes nothing; `current` tells the object whether a
// command is still the job's to run, and the object asks it of every command before running it:
// a start may land between a step's commit and the commands it queued. Each state accepts only the
// events `ACCEPTS` lists; any other changes nothing.
import { type Derived, derive, type Pr, type Request } from "./job.ts";

/** The whole job; also each container's inactivity timeout, which keeps it alive while idle. */
export const JOB_CEILING_MS = 90 * 60_000;
/** From a container's start: by then it must have fetched its spec. */
export const BOOT_MS = 5 * 60_000;
/** From the spec's fetch, as the Rust's forty minutes count from the job having its spec. */
export const RUN_MS = 42 * 60_000;
/** From acceptance: an acceptance not finished by then is rolled back; the requester replays. */
export const STALE_MS = 60_000;
export const TICK_MS = 30_000;
export const STOP_TICK_MS = 5_000;
/** From the first delivery: then the job gives up telling the requester. */
export const NOTIFY_FOR_MS = 24 * 60 * 60_000;
export const PURGE_AFTER_MS = 7 * 24 * 60 * 60_000;

export type Container = "jobbox";
export type Failure =
  | "NotStarted"
  | "BootFailed"
  | "Lost"
  | "DeadlineExceeded"
  | "Cancelled"
  | "HeadMoved"
  | "Refused";
export type Result =
  | { readonly _tag: "Output"; readonly output: string }
  | { readonly _tag: "Failure"; readonly failure: Failure; readonly reason: string };

type BoxTag = "Running";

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
  readonly ending?: Result;
}

export type Phase =
  | { readonly _tag: "Accepting"; readonly leased: boolean }
  | ({ readonly _tag: BoxTag } & Box)
  /** `run`: the container to confirm stopped first, by a check after `aliveAt`. */
  | {
      readonly _tag: "Stopping";
      readonly result: Result;
      readonly run: number;
      readonly aliveAt: number;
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
  readonly phase: Phase;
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
  | ({ readonly _tag: "ReleaseLease" | "ReadPr" | "Revoke" | "Purge" } & Of)
  | ({
      readonly _tag: "StartContainer";
      readonly container: Container;
      readonly inactivityTimeoutMs: number;
    } & OfRun)
  | ({ readonly _tag: "StopContainer" } & OfRun)
  /**
   * Asks whether the run still runs; one found running gets its inactivity timeout again. Its
   * answer names `check`.
   */
  | ({
      readonly _tag: "CheckContainer";
      readonly check: number;
      readonly inactivityTimeoutMs: number;
    } & OfRun)
  | ({ readonly _tag: "Deliver"; readonly result: Result } & Of);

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
  | ({ readonly _tag: "NotStarted" | "SpecFetched" } & OfRun)
  | ({ readonly _tag: "Done"; readonly output: string } & OfRun)
  | ({
      readonly _tag: "ContainerStatus";
      readonly check: number;
      readonly running: boolean;
    } & OfRun);

export type State =
  | "Accepting"
  | "Leased"
  | `${BoxTag}:${"booting" | "working" | "ending"}`
  | "Stopping"
  | "Notifying"
  | "Delivered"
  | "Undeliverable";

export const stateOf = (job: Job): State => {
  const p = job.phase;
  switch (p._tag) {
    case "Accepting":
      return p.leased ? "Leased" : "Accepting";
    case "Running":
      return `${p._tag}:${p.ending !== undefined ? "ending" : p.fetched ? "working" : "booting"}`;
    default:
      return p._tag;
  }
};

type Tag = Event["_tag"];
const box = (
  report: Tag,
  cancel: boolean,
): Record<"booting" | "working" | "ending", Array<Tag>> => ({
  booting: [
    "NotStarted",
    "SpecFetched",
    "ContainerStatus",
    "Alarm",
    ...(cancel ? ["Cancel" as const] : []),
  ],
  working: [report, "ContainerStatus", "Alarm", ...(cancel ? ["Cancel" as const] : [])],
  ending: ["ContainerStatus", "Alarm"],
});
const RUNNING = box("Done", true);

/**
 * The events each state accepts, besides `Start`, whose rules are its own. A cancel is accepted
 * before the run's result only: not while accepting, nor after "done".
 */
export const ACCEPTS: Record<State, ReadonlyArray<Tag>> = {
  Accepting: ["LeaseAcquired", "AtCapacity", "Alarm"],
  Leased: ["PrRead", "GitHubUnavailable", "Alarm"],
  "Running:booting": RUNNING.booting,
  "Running:working": RUNNING.working,
  "Running:ending": RUNNING.ending,
  Stopping: ["ContainerStatus", "Alarm"],
  Notifying: ["Ack", "DeliveryFailed", "Alarm"],
  Delivered: ["Alarm"],
  Undeliverable: ["Alarm"],
};

/** The container run the job's phase is about, if any. */
const runOf = (p: Phase): number | undefined =>
  p._tag === "Running" || p._tag === "Stopping" ? p.run : undefined;

/** Whether `e` is about this job's current attempt, and its current container. */
const about = (job: Job, e: Event): boolean => {
  if (e._tag === "Alarm") return true;
  if (e._tag === "Cancel") return e.digest === job.digest;
  if (e.attempt !== job.attempt) return false;
  return !("run" in e) || e.run === runOf(job.phase);
};

/** Whether a command is still the job's to run: the object checks before running a late one. */
export const current = (job: Job | undefined, c: Command): boolean => {
  if (c._tag === "Reply") return true;
  // Each is checked by who receives it, against the attempt it names.
  if (c._tag === "ReleaseLease" || c._tag === "Revoke") return true;
  // A purge deletes the record: never while any attempt lives.
  if (c._tag === "Purge") return job === undefined;
  if (job === undefined || c.attempt !== job.attempt) return false;
  const state = stateOf(job);
  switch (c._tag) {
    case "AcquireLease":
      return state === "Accepting";
    case "ReadPr":
      return state === "Leased";
    case "StartContainer":
      return state.endsWith(":booting") && c.run === runOf(job.phase);
    case "StopContainer":
    case "CheckContainer":
      return c.run === runOf(job.phase);
    case "Deliver":
      return state === "Notifying";
  }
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
  const asked: Command = {
    _tag: "CheckContainer",
    attempt: job.attempt,
    run,
    check: checks,
    inactivityTimeoutMs: JOB_CEILING_MS,
  };
  return stop
    ? out({ ...job, checks }, { _tag: "StopContainer", attempt: job.attempt, run }, asked)
    : out({ ...job, checks }, asked);
};
/** Checks after the returned count are the only ones whose "stopped" is believed. */
const since = (job: Job, b: Box): number => b.aliveAt ?? job.checks;
const ending = (job: Job, attempt = job.attempt): Array<Command> => [
  { _tag: "Revoke", attempt },
  { _tag: "ReleaseLease", attempt },
];

const LIMIT: Record<BoxTag, number | null> = { Running: null };
const CONTAINER: Record<BoxTag, Container> = { Running: "jobbox" };

const startBox = (job: Job, tag: BoxTag, now: number): Out => {
  const run = job.runs + 1;
  const limit = LIMIT[tag];
  const phase = {
    _tag: tag,
    run,
    bootDeadline: now + BOOT_MS,
    deadline: limit === null ? null : now + limit,
    fetched: false,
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
    { _tag: "Deliver", attempt: job.attempt, result },
  );

/** Ends with `result`: once the box's container is confirmed stopped, or at once with none. */
const finish = (job: Job, result: Result, now: number, b?: Box): Out =>
  b === undefined
    ? notify(job, result, now)
    : check(
        { ...job, phase: { _tag: "Stopping", result, run: b.run, aliveAt: since(job, b) } },
        b.run,
        true,
      );

/** What a deadline passed by `now` makes of the job, before the event is taken; else nothing. */
const overdue = (job: Job, now: number): Out | undefined => {
  const p = job.phase;
  if (p._tag === "Accepting")
    // Its lease may have been granted and the answer lost: released by attempt, it is safe.
    return now >= job.acceptedAt + STALE_MS ? out(undefined, ...ending(job)) : undefined;
  if (p._tag !== "Running" || p.ending !== undefined) return undefined;
  if (!p.fetched && now >= p.bootDeadline) return finish(job, fail("BootFailed"), now, p);
  if (p.deadline !== null && now >= p.deadline)
    return finish(job, fail("DeadlineExceeded"), now, p);
  return undefined;
};

/** Publishing, and moving the PR's branch, land in the slice above this one. */
const unpublished = (job: Job, now: number): Out =>
  finish(job, fail("Refused", "publishing is not in this slice"), now);

/** Where a container phase goes once its container is confirmed stopped. */
const leave = (job: Job, tag: BoxTag, b: Box, now: number): Out => {
  const end = b.ending;
  if (end === undefined) return finish(job, b.fetched ? fail("Lost") : fail("BootFailed"), now);
  switch (end._tag) {
    case "Output":
      return tag === "Running" && (job.request.task === "rebase" || job.request.task === "fix")
        ? unpublished(job, now)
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

export const step = (job: Job | undefined, e: Event, now: number): Out => {
  if (e._tag === "Start") return startEvent(job, e, now);
  if (job === undefined || !ACCEPTS[stateOf(job)].includes(e._tag) || !about(job, e))
    return out(job);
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
      if (!p.leased) {
        // A refusal can outrun the answer of the same acquire sent again, which a freed slot
        // let through: the attempt's lease, if it has one, goes with the record.
        if (e._tag === "AtCapacity") {
          const release: Command = { _tag: "ReleaseLease", attempt: job.attempt };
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
          : job.request.task === "rebase"
            ? unpublished(job, now)
            : startBox({ ...job, derived: d.job }, "Running", now);
      return out(next.job, accepted, ...next.effects);
    }
    case "Running": {
      const at = (b: Partial<Box>) => out({ ...job, phase: { ...p, ...b } });
      if (e._tag === "Cancel") return finish(job, fail("Cancelled"), now, p);
      if (e._tag === "NotStarted") return finish(job, fail("NotStarted"), now, p);
      if (e._tag === "SpecFetched")
        return at({ fetched: true, deadline: p.deadline ?? now + RUN_MS, aliveAt: job.checks });
      if (e._tag === "Done")
        return check(
          {
            ...job,
            phase: { ...p, ending: { _tag: "Output", output: e.output } },
          },
          p.run,
          true,
        );
      if (e._tag === "ContainerStatus")
        return !e.running && e.check > since(job, p) ? leave(job, p._tag, p, now) : same;
      // The alarm.
      return check(job, p.run, p.ending !== undefined);
    }
    case "Stopping":
      if (e._tag === "ContainerStatus")
        return !e.running && e.check > p.aliveAt ? notify(job, p.result, now) : same;
      return check(job, p.run, true);
    case "Notifying": {
      const giveUp = now >= p.firstNotifyAt + NOTIFY_FOR_MS;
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
      if (now < p.nextNotifyAt) return same;
      return out(
        {
          ...job,
          phase: { ...p, attempts: p.attempts + 1, nextNotifyAt: now + backoff(p.attempts) },
        },
        ...ending(job),
        { _tag: "Deliver", attempt: job.attempt, result: p.result },
      );
    }
    case "Delivered":
    case "Undeliverable":
      return now >= p.purgeAt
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
        return job.acceptedAt + STALE_MS;
      case "Running":
        if (p.ending !== undefined) return now + STOP_TICK_MS;
        return Math.min(
          p.fetched ? Infinity : p.bootDeadline,
          p.deadline ?? Infinity,
          now + TICK_MS,
        );
      case "Stopping":
        return now + STOP_TICK_MS;
      case "Notifying":
        return Math.min(p.nextNotifyAt, p.firstNotifyAt + NOTIFY_FOR_MS);
      case "Delivered":
      case "Undeliverable":
        return p.purgeAt;
    }
  })();
  return Math.max(now, at);
};
