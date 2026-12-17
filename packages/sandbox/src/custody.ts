// The runner's custody of its runs' tokens: the gate's custody record of each run (`@mergeloop/gate`'s
// `Custody`), kept beside the runner's record, written only by the shell. The machine does not know
// of it: a container's start mints the tokens its run's windows need, one at a time, keeps each here
// as it comes, then starts the container, so no container starts before its tokens are in the
// record (`JobRunner.ts`).
//
// One rule holds after every transaction: a token in the ledger that the record's live run does not
// hold in an open window is owed a revoke, by a `Revoke` owed in that same transaction, with the
// alarm armed by it (`owes`, `JobRunner.ts`'s `keep`). The live run is the record's container phase
// before its report: once a container has reported, or its phase has left, its tokens are owed.
//
// The one gap is the design's: a token minted, and not yet written here, is lost with the instance
// that minted it, and lives out its hour unrevoked. It spans one mint, of one credential: each is
// written before the next is asked for. A mint that answers after its start gave up on it is
// written here when it answers, and owed a revoke then.
import { Custody, type Rows } from "@mergeloop/gate";
import * as R from "./runner.ts";

export type Credential = Rows.Credential;
export type Tokens = Partial<Readonly<Record<Credential, Custody.Token>>>;
type Start = Extract<R.Command, { readonly _tag: "StartContainer" }>;

/** One run's custody: its windows, its tokens, and the revokes they owe. */
export interface Kept {
  readonly attempt: number;
  readonly run: number;
  readonly state: Custody.State;
}

/** Tokens minted for a run's start that has not yet begun: its container does not run yet. */
export interface Pending {
  readonly attempt: number;
  readonly run: number;
  readonly tokens: Tokens;
}

/**
 * Every run's custody; tokens minted for a start not yet begun; tokens of no run, each owed a revoke;
 * and whether a `Revoke` is owed that will read this ledger after its last change.
 */
export interface Ledger {
  readonly runs: ReadonlyArray<Kept>;
  readonly pending: ReadonlyArray<Pending>;
  readonly loose: ReadonlyArray<Custody.Token>;
  readonly owing: boolean;
}

export const EMPTY: Ledger = { runs: [], pending: [], loose: [], owing: false };

/** A run, by its attempt and number. */
export interface Of {
  readonly attempt: number;
  readonly run: number;
}

const same = (a: Of, b: Of) => a.attempt === b.attempt && a.run === b.run;

/**
 * The record's live run at `now`: its container phase's, before that container reported and within
 * the phase's deadlines, as the machine judges them at that time.
 */
export const live = (job: R.Job | undefined, now: number): Of | undefined => {
  const p = job?.phase;
  if (job === undefined || p === undefined) return undefined;
  if (p._tag !== "Preparing" && p._tag !== "Running" && p._tag !== "Publishing") return undefined;
  return p.ending === undefined && !R.pastDeadline(job, now)
    ? { attempt: job.attempt, run: p.run }
    : undefined;
};

/** Whether `of` is the record's live run at `now`. */
export const isLive = (job: R.Job | undefined, of: Of, now: number): boolean => {
  const alive = live(job, now);
  return alive !== undefined && same(alive, of);
};

/** The gate's props of the run `start` begins, from the record it was found current against. */
export const propsOf = (job: R.Job, start: Start): Rows.Props => {
  const d = job.derived;
  if (d === undefined) throw new Error("no custody before the PR is read");
  const base = {
    key: job.digest,
    // The run's own: `<attempt>/<run>`, as the mailbox reads its caller from it.
    nonce: `${start.attempt}/${start.run}`,
    host: "",
    repo: d.repo,
    agent: d.agent,
  };
  if (start.container === "jobbox") return { ...base, role: "job" };
  return {
    ...base,
    role: "publisher",
    phase: job.phase._tag === "Preparing" ? "preparing" : "publishing",
  };
};

/**
 * When the run's windows close at the latest: its phase's deadline as the record holds it, and
 * never past the job's ceiling. A JobBox's deadline is set once its spec is fetched, before its boot
 * deadline: the latest it can be is that boot deadline and its run's time.
 */
export const deadlineOf = (job: R.Job): number => {
  const ceiling = job.acceptedAt + R.JOB_CEILING_MS;
  const p = job.phase;
  if (p._tag === "Running") return Math.min(p.deadline ?? p.bootDeadline + R.RUN_MS, ceiling);
  if (p._tag === "Preparing" || p._tag === "Publishing")
    return Math.min(p.deadline ?? ceiling, ceiling);
  throw new Error(`no custody in ${p._tag}`);
};

/** The credentials the run's windows need. */
export const needs = (job: R.Job, start: Start) => Custody.needs(propsOf(job, start));

/** Whether the run's custody has begun: its container may start. */
export const has = (l: Ledger, of: Of) => l.runs.some((k) => same(k, of));

/** What is minted so far for the run's start. */
export const pendingOf = (l: Ledger, of: Of): Tokens =>
  l.pending.find((p) => same(p, of))?.tokens ?? {};

/** The ledger with `token` minted for the run's start, as `credential`. */
export const minted = (
  l: Ledger,
  of: Of,
  credential: Credential,
  token: Custody.Token,
): Ledger => ({
  ...l,
  pending: [
    ...l.pending.filter((p) => !same(p, of)),
    { attempt: of.attempt, run: of.run, tokens: { ...pendingOf(l, of), [credential]: token } },
  ],
});

/** The ledger with the run's start given up: what it minted is owed a revoke. */
export const abandoned = (l: Ledger, of: Of): Ledger => ({
  ...l,
  pending: l.pending.filter((p) => !same(p, of)),
  loose: [...l.loose, ...tokensOf(pendingOf(l, of))],
});

const tokensOf = (tokens: Tokens) => Object.values(tokens).filter((t) => t !== undefined);

/**
 * The ledger with the run's custody begun at `now`, with what was minted for it. Throws for a token
 * it cannot take: one missing, or one that expires before its window closes.
 */
export const started = (l: Ledger, job: R.Job, start: Start, now: number): Ledger => {
  const of = { attempt: start.attempt, run: start.run };
  const state = Custody.start(propsOf(job, start), now, deadlineOf(job), pendingOf(l, of));
  return {
    ...l,
    pending: l.pending.filter((p) => !same(p, of)),
    runs: [...l.runs, { ...of, state }],
  };
};

/** The ledger with tokens minted for no run any more, each owed a revoke. */
export const orphaned = (l: Ledger, tokens: Tokens): Ledger => ({
  ...l,
  loose: [...l.loose, ...tokensOf(tokens)],
});

const kept = (k: Kept) =>
  k.state.owed.length > 0 || Object.values(k.state.creds).some((c) => c?._tag === "Held");

/**
 * The ledger at `now` with the live run `alive` alone left open: every other run's windows closed,
 * and the start of every other run given up, their tokens owed; tokens past their expiry owed no more.
 */
export const ended = (l: Ledger, alive: Of | undefined, now: number): Ledger => {
  const left = l.pending.filter((p) => alive !== undefined && same(p, alive));
  const gone = l.pending.filter((p) => !(alive !== undefined && same(p, alive)));
  return {
    ...l,
    pending: left,
    loose: [...l.loose, ...gone.flatMap((p) => tokensOf(p.tokens))].filter(
      (t) => t.expiresAt > now,
    ),
    runs: l.runs
      .map((k) => {
        const open =
          alive !== undefined && same(k, alive)
            ? k.state
            : Custody.step(k.state, { _tag: "End" }).state;
        return { ...k, state: Custody.step(open, { _tag: "Tick", now }).state };
      })
      .filter(kept),
  };
};

/** The tokens owed a revoke that GitHub still takes at `now`, in a ledger `ended` at `now`. */
export const owed = (l: Ledger, now: number): ReadonlyArray<string> => [
  ...l.runs.flatMap((k) => Custody.owed(k.state, now)),
  ...l.loose.map((t) => t.token),
];

/**
 * Whether a revoke is owed: a token GitHub still takes at `now` that the live run does not hold in
 * an open window, among the runs, the starts and the loose.
 */
export const owes = (l: Ledger, alive: Of | undefined, now: number): boolean =>
  owed(ended(l, alive, now), now).length > 0;

/** The ledger with `token` revoked: owed no more, and a run with nothing left to keep let go. */
export const revoked = (l: Ledger, token: string): Ledger => ({
  ...l,
  loose: l.loose.filter((t) => t.token !== token),
  runs: l.runs
    .map((k) => ({ ...k, state: Custody.step(k.state, { _tag: "Revoked", token }).state }))
    .filter(kept),
});
