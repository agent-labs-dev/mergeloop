// The runner's custody of its runs' tokens: the gate's custody record of each run (`@mergeloop/gate`'s
// `Custody`), kept beside the runner's record, written only by the shell. The machine does not know
// of it: a container's start mints the tokens its run's windows need, keeps them here, then starts
// the container, so no container starts before its tokens are in the record (`JobRunner.ts`).
//
// The one gap is the design's: a token minted, and not yet written here, is lost with the instance
// that minted it, and lives out its hour unrevoked. A mint that answers after its start gave up on
// it is written here as owed a revoke, not left loose.
import { Custody, type Rows } from "@mergeloop/gate";
import type * as R from "./runner.ts";
import { BOOT_MS, PREPARE_MS, PUBLISH_MS, RUN_MS } from "./runner.ts";

export type Credential = Rows.Credential;
export type Tokens = Partial<Readonly<Record<Credential, Custody.Token>>>;
type Start = Extract<R.Command, { readonly _tag: "StartContainer" }>;

/** One run's custody: its windows, its tokens, and the revokes they owe. */
export interface Kept {
  readonly attempt: number;
  readonly run: number;
  readonly state: Custody.State;
}

/** Every run's custody, and tokens minted for a start no longer current: each owed a revoke. */
export interface Ledger {
  readonly runs: ReadonlyArray<Kept>;
  readonly loose: ReadonlyArray<Custody.Token>;
}

export const EMPTY: Ledger = { runs: [], loose: [] };

/** The gate's props of the run `start` begins, from the record it was found current against. */
export const propsOf = (job: R.Job, start: Start): Rows.Props => {
  const d = job.derived;
  if (d === undefined) throw new Error("no custody before the PR is read");
  const base = {
    key: job.digest,
    nonce: String(start.attempt),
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

/** The latest the run's phase ends, from its start: its boot, then its own time. */
const deadlineOf = (job: R.Job, start: Start, now: number) =>
  now +
  BOOT_MS +
  (start.container === "jobbox"
    ? RUN_MS
    : job.phase._tag === "Preparing"
      ? PREPARE_MS
      : PUBLISH_MS);

/** The credentials the run's windows need. */
export const needs = (job: R.Job, start: Start) => Custody.needs(propsOf(job, start));

export const has = (l: Ledger, attempt: number, run: number) =>
  l.runs.some((k) => k.attempt === attempt && k.run === run);

/** The ledger with the run's custody begun at `now` with `tokens`. Throws for a token it cannot take. */
export const started = (
  l: Ledger,
  job: R.Job,
  start: Start,
  tokens: Tokens,
  now: number,
): Ledger => ({
  ...l,
  runs: [
    ...l.runs,
    {
      attempt: start.attempt,
      run: start.run,
      state: Custody.start(propsOf(job, start), now, deadlineOf(job, start, now), tokens),
    },
  ],
});

/** The ledger with tokens minted for a start no longer current, each owed a revoke. */
export const orphaned = (l: Ledger, tokens: Tokens): Ledger => ({
  ...l,
  loose: [...l.loose, ...Object.values(tokens).filter((t) => t !== undefined)],
});

/** Every window of the attempt, and of each before it, closed at `now`: their tokens owed. */
export const ended = (l: Ledger, attempt: number, now: number): Ledger => ({
  ...l,
  runs: l.runs.map((k) =>
    k.attempt > attempt
      ? k
      : {
          ...k,
          state: Custody.step(Custody.step(k.state, { _tag: "End" }).state, { _tag: "Tick", now })
            .state,
        },
  ),
});

/** The tokens owed a revoke that GitHub still takes at `now`. */
export const owed = (l: Ledger, now: number): ReadonlyArray<string> => [
  ...l.runs.flatMap((k) => Custody.owed(k.state, now)),
  ...l.loose.filter((t) => t.expiresAt > now).map((t) => t.token),
];

/** The ledger with `token` revoked: owed no more, and a run with nothing left to keep let go. */
export const revoked = (l: Ledger, token: string): Ledger => ({
  loose: l.loose.filter((t) => t.token !== token),
  runs: l.runs
    .map((k) => ({ ...k, state: Custody.step(k.state, { _tag: "Revoked", token }).state }))
    .filter(
      (k) =>
        k.state.owed.length > 0 || Object.values(k.state.creds).some((c) => c?._tag === "Held"),
    ),
});

/** The ledger as of `now`: tokens past their expiry owed no more. */
export const expired = (l: Ledger, now: number): Ledger => ({
  loose: l.loose.filter((t) => t.expiresAt > now),
  runs: l.runs
    .map((k) => ({ ...k, state: Custody.step(k.state, { _tag: "Tick", now }).state }))
    .filter(
      (k) =>
        k.state.owed.length > 0 || Object.values(k.state.creds).some((c) => c?._tag === "Held"),
    ),
});
