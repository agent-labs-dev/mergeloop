// What the properties want sent, stated from the machine's phases and deadlines, apart from its
// table (`WANTED` in `runner.ts`): the tests judge `current` against this, never against itself.
import * as R from "../../src/runner.ts";

/**
 * Whether `c` is wanted sent at `now`, by `job`:
 * - a reply, a release of the lease and a revoke of the tokens: always, each judged by who
 *   receives it against the attempt it names; a purge: never, it is the object's own;
 * - every other command only of the record's attempt, and:
 *   - an acquire while accepting, and the PR's read while leased, until the start goes stale;
 *   - a start while its box boots, of the box's run, until its boot deadline, the box's deadline
 *     or the job's ceiling;
 *   - a liveness check (one that renews the inactivity timeout) of the box's run, the latest
 *     check, while it boots or works, until the boot deadline if its spec is not fetched, the
 *     box's deadline, or the job's ceiling;
 *   - a stop, and a check that it stopped, of the run being stopped, the latest check, while a
 *     container is stopped: in `Stopping`, a box's ending, or a conflict; no deadline;
 *   - a destroy as a stop, and only until the run is recorded destroyed;
 *   - an update while updating, the latest, until the move's deadline;
 *   - a read while reading or confirming, the latest, a confirming one until the move's deadline;
 *   - a delivery while notifying, the latest try, until 24 hours after the first.
 */
export const wanted = (job: R.Job | undefined, c: R.Command, now: number): boolean => {
  if (c._tag === "Reply" || c._tag === "ReleaseLease" || c._tag === "Revoke") return true;
  if (c._tag === "Purge" || job === undefined || c.attempt !== job.attempt) return false;
  const state = R.stateOf(job);
  const p = job.phase as Partial<{
    run: number;
    bootDeadline: number;
    deadline: number | null;
    fetched: boolean;
    destroyedAt: number;
    updates: number;
    reads: number;
    awaiting: string;
    attempts: number;
    firstNotifyAt: number;
  }>;
  const ceiling = job.acceptedAt + R.JOB_CEILING_MS;
  const ofRun = "run" in c && p.run !== undefined && c.run === p.run;
  const lastCheck = "check" in c && c.check === job.checks;
  const stopping =
    state === "Stopping" || state.endsWith(":ending") || state === "Preparing:conflict";
  const working = state.endsWith(":booting") || state.endsWith(":working");
  switch (c._tag) {
    case "AcquireLease":
      return state === "Accepting" && now < job.acceptedAt + R.STALE_MS;
    case "ReadPr":
      return state === "Leased" && now < job.acceptedAt + R.STALE_MS;
    case "StartContainer":
      return (
        state.endsWith(":booting") &&
        ofRun &&
        now < Math.min(p.bootDeadline ?? -Infinity, p.deadline ?? Infinity, ceiling)
      );
    case "CheckContainer":
      if (c.inactivityTimeoutMs === undefined) return stopping && ofRun && lastCheck;
      return (
        working &&
        ofRun &&
        lastCheck &&
        now <
          Math.min(
            p.fetched === true ? Infinity : (p.bootDeadline ?? -Infinity),
            p.deadline ?? Infinity,
            ceiling,
          )
      );
    case "StopContainer":
      return stopping && ofRun && lastCheck;
    case "DestroyRuns":
      return stopping && ofRun && lastCheck && p.destroyedAt === undefined;
    case "UpdateBranch":
      return (
        state === "Moving:updating" && c.update === p.updates && now < (p.deadline ?? -Infinity)
      );
    case "ReadBranch":
      return (
        (state === "Moving:reading" || state === "Moving:confirming") &&
        c.read === p.reads &&
        (p.awaiting !== "confirming" || now < (p.deadline ?? -Infinity))
      );
    case "Deliver":
      return (
        state === "Notifying" &&
        c.delivery === p.attempts &&
        now < (p.firstNotifyAt ?? -Infinity) + R.NOTIFY_FOR_MS
      );
  }
};
