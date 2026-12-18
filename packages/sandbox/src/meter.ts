// The model proxy's job record, as the runner's object keeps it: one row beside the record, the
// attempt's, holding what the proxy's own record holds (`Kept`), each call one transaction of the
// object, run by the proxy's own rules (`rules`), so what the proxy's tests show of its record
// holds of this one. A call about another attempt than the record's changes nothing; the row is
// purged with its attempt.
//
// What the job's result carries of it is `metered`: read once the job has ended, with every call
// still in flight cut (each spends what it reserved), as the proxy's `summaryOf` gives it; none
// for a job never granted the proxy, which no call could reach.
import type { Metered } from "@mergeloop/core";
import {
  decodeKept,
  encodeKept,
  type Kept,
  type KeptRow,
  KeptUnreadable,
  summaryOf,
} from "@mergeloop/proxy";
import * as P from "./proxyToken.ts";
import type * as R from "./runner.ts";

/** The row: the attempt it is about, and its record, encoded once with the row. */
export interface Row {
  readonly attempt: number;
  readonly kept: KeptRow;
}

/**
 * The record of `attempt`: the row's, read whole, if it is that attempt's; a fresh one for none,
 * or for another attempt's. A row with no attempt, or of no row's shape, is refused
 * (`KeptUnreadable`), never read as a record that spent nothing.
 */
export const keptFor = (row: Row | undefined, attempt: number): Kept => {
  if (row === undefined) return decodeKept(undefined);
  const o = row as unknown;
  if (
    o === null ||
    typeof o !== "object" ||
    Object.keys(o).length !== 2 ||
    typeof (o as Row).attempt !== "number" ||
    !("kept" in o)
  )
    throw new KeptUnreadable("the proxy's record's row cannot be read");
  return decodeKept(row.attempt === attempt ? row.kept : undefined);
};

export const rowOf = (attempt: number, kept: Kept): Row => ({ attempt, kept: encodeKept(kept) });

/**
 * Whether the attempt the record holds has ended, so what it spent can be read: its result is
 * told (`Notifying`, and the states after it), its containers stopped and its calls settled or
 * past their bound. Not while stopping or settling: its calls are still its own to settle, and
 * `metering` counts them.
 */
export const ended = (job: R.Job): boolean =>
  job.phase._tag === "Notifying" ||
  job.phase._tag === "Delivered" ||
  job.phase._tag === "Undeliverable";

/** What the job's result carries of `kept`: its spend, with the grant's model; none if none. */
export const meteredOf = (job: R.Job, kept: Kept): Metered.Summary | undefined =>
  P.granted(job)
    ? summaryOf({ ...kept, access: { model: job.request.settings.model } })
    : undefined;
