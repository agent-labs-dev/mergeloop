// A Publisher's run, as its mailbox serves it: each call judged against the record alone, in the
// call's own transaction. A call is served only to the record's attempt, in the phase its props
// name; anything else is refused with a reason, never answered as taken.
//
// | call     | served to                       | when                                     |
// | -------- | ------------------------------- | ---------------------------------------- |
// | spec     | the running Publisher run       | before it has said fetched               |
// | fetched  | the running Publisher run       | once: the machine's own event            |
// | a part   | the running Publisher run       | in publishing, after fetched, before the |
// |          |                                 | report                                   |
// | report   | the running Publisher run       | after fetched, once                      |
// | done     | a Publisher run of the attempt  | always: it changes nothing               |
//
// The spec may be served more than once before fetched: it holds no secret. The bundle's parts
// come only once fetched has closed the Publisher's read window, and only before its report.
import type { Rows } from "@mergeloop/gate";
import * as R from "./runner.ts";

export type Call = "spec" | "fetched" | "report" | "part" | "done";

/** The record's phase a props' phase names; none for a push, which is not run yet. */
const PHASES: Readonly<Record<string, "Preparing" | "Publishing">> = {
  preparing: "Preparing",
  publishing: "Publishing",
};

export type Refusal = {
  readonly _tag: "Refused";
  readonly status: number;
  readonly reason: string;
};
const refused = (status: number, reason: string): Refusal => ({ _tag: "Refused", status, reason });

/** Whether `call` of run `caller`, its props' `phase` named, is served at `now`, or why not. */
export const judge = (
  job: R.Job | undefined,
  caller: { readonly attempt: number; readonly run: number },
  phase: Rows.Phase | undefined,
  call: Call,
  now: number,
): { readonly _tag: "Allowed"; readonly phase: "Preparing" | "Publishing" } | Refusal => {
  const named = phase === undefined ? undefined : PHASES[phase];
  if (named === undefined) return refused(404, "a push is not run yet");
  if (job === undefined || job.attempt !== caller.attempt)
    return refused(404, "not this job's running Publisher");
  // Done changes nothing: a run of the attempt says it after its report, whatever has come since.
  if (call === "done")
    return caller.run >= 1 && caller.run <= job.runs
      ? { _tag: "Allowed", phase: named }
      : refused(404, "not this job's running Publisher");
  const p = job.phase;
  if ((p._tag !== "Preparing" && p._tag !== "Publishing") || p.run !== caller.run)
    return refused(404, "not this job's running Publisher");
  if (p._tag !== named) return refused(409, "not this phase's call");
  if (R.pastDeadline(job, now)) return refused(410, "the run is past its time");
  switch (call) {
    case "spec":
    case "fetched":
      return p.fetched ? refused(409, "the spec was fetched") : { _tag: "Allowed", phase: p._tag };
    case "part":
      if (p._tag !== "Publishing") return refused(404, "no bundle to prepare");
      break;
    case "report":
      break;
  }
  if (!p.fetched) return refused(409, "the spec was not fetched");
  if (p.ending !== undefined) return refused(409, "the report was made");
  return { _tag: "Allowed", phase: p._tag };
};
