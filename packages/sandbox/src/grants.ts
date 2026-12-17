// What the gate asks the runner for each request a container sends, and for the job's budgets: the
// run's custody step, with the attempt's budget of external requests, in one transaction of the
// record (`JobRunner.ts`); leases of response bytes; and the record of what the gate refused.
//
// A grant comes only from custody: a token is injected only as the run's custody record says, for
// the run the platform bound to the container's intercept, and only while that run is the record's
// live run: before its report, within its deadlines, at the transaction's own clock. A run that is
// not live gets no token and no external request, and its call changes nothing: no budget of the
// attempt's is read or written for it. What it asks of an internal host with no token goes on, as
// a done after its report: the mailbox judges its caller itself. A live run with no custody left
// (each token let go) is answered as a run with no window: no token, and what needs none goes on.
//
// The budgets are the attempt's, kept in one row beside the record, purged with it: external
// requests (`EXTERNAL_REQUESTS`), response bytes (`RESPONSE_BYTES`), and denials (`DENIED_REQUESTS`).
// What is kept of the denials is bounded so the row is: at most `DENIAL_KEYS` host-and-reason
// entries, each with its count and first paths (`Gate.recordDenial`); past them, only the count.
import { Budgets, Custody, Gate } from "@mergeloop/gate";
import type * as C from "./custody.ts";

/** The custody of a run with no window: what a live run holds once each of its tokens is let go. */
const NO_WINDOWS: Custody.State = { run: { role: "job", windows: [] }, creds: {}, owed: [] };

/** How many host-and-reason entries of the denials are kept, each up to its paths. */
export const DENIAL_KEYS = 32;

/** An attempt's budgets, as spent so far. */
export interface Spent {
  readonly attempt: number;
  readonly requests: number;
  readonly bytes: number;
  readonly denials: number;
  /** The denials kept, by host and reason: `Gate.Denials` as entries. */
  readonly denied: ReadonlyArray<readonly [string, Gate.Denied]>;
}

export const none = (attempt: number): Spent => ({
  attempt,
  requests: 0,
  bytes: 0,
  denials: 0,
  denied: [],
});

/** The attempt's budgets: those kept, if they are this attempt's, else none spent. */
export const spentOf = (kept: Spent | undefined, attempt: number): Spent =>
  kept?.attempt === attempt ? kept : none(attempt);

/**
 * The grant for one request of run `of`, and what it leaves: its custody stepped, and its
 * external request counted when it goes out. `live`: whether `of` is the record's live run.
 */
export const grant = (
  ledger: C.Ledger,
  spent: Spent,
  of: C.Of,
  live: boolean,
  decision: Gate.Decision,
  external: boolean,
  now: number,
): { readonly ledger: C.Ledger; readonly spent: Spent; readonly grant: Custody.Grant } => {
  // A run no longer live changes nothing. What it asks of an internal host, where no row carries a
  // token, goes on, counted against nothing: the mailbox judges its caller itself. Anything else
  // is refused.
  if (!live)
    return {
      ledger,
      spent,
      grant: !external && decision._tag === "Allow" ? { _tag: "Pass" } : { _tag: "Refused" },
    };
  const k = ledger.runs.find((r) => r.attempt === of.attempt && r.run === of.run);
  const over = external && spent.requests >= Budgets.EXTERNAL_REQUESTS;
  // A live run whose tokens are all let go (its windows closed, each revoked) holds no custody:
  // it is answered as a run with no window, so no token goes on, and what needs none goes on.
  const stepped = Custody.step(k?.state ?? NO_WINDOWS, {
    _tag: "Request",
    decision,
    now,
    spent: over,
  });
  const goes =
    external &&
    decision._tag === "Allow" &&
    stepped.answer._tag !== "OverBudget" &&
    stepped.answer._tag !== "Refused";
  return {
    ledger:
      k === undefined
        ? ledger
        : {
            ...ledger,
            runs: ledger.runs.map((r) => (r === k ? { ...r, state: stepped.state } : r)),
          },
    spent: goes ? { ...spent, requests: spent.requests + 1 } : spent,
    grant: stepped.answer,
  };
};

/** A lease of `bytes` of response bytes: taken while the budget holds it, else refused. */
export const lease = (
  spent: Spent,
  bytes: number,
): { readonly spent: Spent; readonly ok: boolean } =>
  // A whole number of bytes, from one to a lease's size: nothing else is a lease.
  !Number.isSafeInteger(bytes) ||
  bytes < 1 ||
  bytes > Budgets.RESPONSE_LEASE ||
  spent.bytes + bytes > Budgets.RESPONSE_BYTES
    ? { spent, ok: false }
    : { spent: { ...spent, bytes: spent.bytes + bytes }, ok: true };

/**
 * A denial recorded: counted, and kept by host and reason while fewer than `DENIAL_KEYS` are, or
 * its entry already is. False once the budget of denials is spent: then nothing more is kept, and
 * the gate answers every refusal itself.
 */
export const denied = (
  spent: Spent,
  denial: Gate.Denial,
): { readonly spent: Spent; readonly ok: boolean } => {
  if (spent.denials >= Budgets.DENIED_REQUESTS) return { spent, ok: false };
  const before = new Map(spent.denied);
  const after = Gate.recordDenial(before, denial);
  const kept = after.size <= DENIAL_KEYS ? after : before;
  return {
    spent: { ...spent, denials: spent.denials + 1, denied: [...kept.entries()] },
    ok: true,
  };
};
