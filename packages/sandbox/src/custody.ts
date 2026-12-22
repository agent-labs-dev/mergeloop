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
//
// The record's own calls to GitHub hold tokens here too, one for each stretch of the record that
// makes them (`Stretch`), written before the first call uses it, reused while good, and owed a
// revoke once the record leaves the stretch: by the same rule, the same `Revoke` and the same
// alarm. A token the runner will not use (`refused`) goes straight to the loose, owed.
import { Custody, type Rows } from "@mergeloop/gate";
import * as R from "./runner.ts";

export type Credential = Rows.Credential;

/**
 * A stretch of the record that calls GitHub, and holds one token while it lasts:
 * - `pr`: reading the PR, while the attempt is accepted, leased and waits on it (`Leased`);
 * - `branch`: reading the branch, while the record is `Moving`;
 * - `move`: moving the branch, while the record is `Moving`.
 */
export type Stretch = "pr" | "branch" | "move";

/** What a token is minted for: a run's window, by its credential, or a stretch. */
export type Need = Credential | Stretch;

export type Permissions = { readonly [permission: string]: "read" | "write" };

/**
 * The one permission a need's token asks for, of the job's repository alone: the one place it is
 * decided, from what the runner knows of the job (where `workflows: write` will be added for a
 * job whose own changes touch workflow files).
 */
export const permissionsOf = (need: Need, _job: R.Job): Permissions =>
  need === "pr"
    ? { pull_requests: "read" }
    : need === "write" || need === "move"
      ? { contents: "write" }
      : { contents: "read" };

/** A stretch's token, held while the record is in it. */
export interface Held {
  readonly attempt: number;
  readonly stretch: Stretch;
  readonly token: Custody.Token;
}

/** How long before its expiry a stretch's token is let go of and another minted. */
export const RENEW_MS = 300_000;

/**
 * How long GitHub takes a token it minted. A token owed a revoke is owed for at least this long
 * from when it is owed, whatever expiry it carries: this clock is no proof GitHub no longer takes
 * it, and a revoke of one it no longer takes is answered at once.
 */
export const TOKEN_LIFE_MS = Custody.OWED_FOR_MS;

/** `t` owed from `now`: its expiry no earlier than `TOKEN_LIFE_MS` on. */
const owedFrom = (t: Custody.Token, now: number): Custody.Token => ({
  ...t,
  expiresAt: Math.max(t.expiresAt, now + TOKEN_LIFE_MS),
});

/** The stretches the record is in, of its attempt. */
export const stretchesOf = (job: R.Job | undefined): ReadonlyArray<Stretch> => {
  const p = job?.phase;
  if (p?._tag === "Accepting" && p.leased) return ["pr"];
  if (p?._tag === "Moving") return ["branch", "move"];
  return [];
};

/** What the record holds open at `now`: its live run, and its stretches. */
export interface Live {
  readonly run: Of | undefined;
  readonly attempt: number | undefined;
  readonly stretches: ReadonlyArray<Stretch>;
}

export const liveOf = (job: R.Job | undefined, now: number): Live => ({
  run: live(job, now),
  attempt: job?.attempt,
  stretches: stretchesOf(job),
});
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
  /** The stretches' tokens. None in a ledger written before stretches held any: read as empty. */
  readonly held?: ReadonlyArray<Held>;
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

/**
 * The gate's props of the run `start` begins, from the record it was found current against. `key`
 * is the runner object's name, `J.keyOf` of the record's request: the platform names the object by
 * it, so the gate reaches this object by it.
 */
export const propsOf = (job: R.Job, start: Start, key: string): Rows.Props => {
  const d = job.derived;
  if (d === undefined) throw new Error("no custody before the PR is read");
  return {
    key,
    // The run's own: `<attempt>/<run>`, as the mailbox reads its caller from it.
    nonce: `${start.attempt}/${start.run}`,
    host: "",
    repo: d.repo,
    agent: d.agent,
    ...runOf(job, start),
  };
};

/**
 * What the run `start` begins is, as its windows read it: its role, and a Publisher's phase. Only
 * the pairs a run is begun in: a JobBox while running, a Publisher while preparing or publishing.
 * Throws for any other, as a record that has moved on begins no run.
 */
export const runOf = (job: R.Job, start: Start): Rows.RunOf => {
  const p = job.phase._tag;
  if (start.container === "jobbox" && p === "Running") return { role: "job" };
  if (start.container === "publisher" && p === "Preparing")
    return { role: "publisher", phase: "preparing" };
  if (start.container === "publisher" && p === "Publishing")
    return { role: "publisher", phase: "publishing" };
  throw new Error(`no ${start.container} run in ${p}`);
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
export const needs = (job: R.Job, start: Start) => {
  if (job.derived === undefined) throw new Error("no custody before the PR is read");
  return Custody.needs(runOf(job, start));
};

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

/** The ledger with the run's start given up at `now`: what it minted is owed a revoke. */
export const abandoned = (l: Ledger, of: Of, now: number): Ledger => ({
  ...l,
  pending: l.pending.filter((p) => !same(p, of)),
  loose: [...l.loose, ...tokensOf(pendingOf(l, of)).map((t) => owedFrom(t, now))],
});

const tokensOf = (tokens: Tokens) => Object.values(tokens).filter((t) => t !== undefined);

const heldIn = (l: Ledger): ReadonlyArray<Held> => l.held ?? [];
const isOf = (h: Held, attempt: number, stretch: Stretch) =>
  h.attempt === attempt && h.stretch === stretch;

/** The stretch's token, if one is held. */
export const heldOf = (l: Ledger, attempt: number, stretch: Stretch): Custody.Token | undefined =>
  heldIn(l).find((h) => isOf(h, attempt, stretch))?.token;

/** Whether a stretch's token is good to use at `now`: not within `RENEW_MS` of its expiry. */
export const good = (t: Custody.Token, now: number) => t.expiresAt > now + RENEW_MS;

/** The ledger at `now` with the stretch's token let go of, if one is held: owed a revoke. */
export const letGo = (l: Ledger, attempt: number, stretch: Stretch, now: number): Ledger => {
  const gone = heldIn(l).filter((h) => isOf(h, attempt, stretch));
  return {
    ...l,
    held: heldIn(l).filter((h) => !isOf(h, attempt, stretch)),
    loose: [...l.loose, ...gone.map((h) => owedFrom(h.token, now))],
  };
};

/** The ledger at `now` holding `token` for the stretch, any it held before owed a revoke. */
export const hold = (
  l: Ledger,
  attempt: number,
  stretch: Stretch,
  token: Custody.Token,
  now: number,
): Ledger => {
  const let_ = letGo(l, attempt, stretch, now);
  return { ...let_, held: [...heldIn(let_), { attempt, stretch, token }] };
};

/** The ledger at `now` with `token`, which no run or stretch will use, owed a revoke. */
export const owe = (l: Ledger, token: Custody.Token, now: number): Ledger => ({
  ...l,
  loose: [...l.loose, owedFrom(token, now)],
});

/**
 * The ledger with the run's custody begun at `now`, with what was minted for it. Throws for a token
 * it cannot take: one missing, or one that expires before its window closes.
 */
export const started = (l: Ledger, job: R.Job, start: Start, now: number): Ledger => {
  const of = { attempt: start.attempt, run: start.run };
  const state = Custody.start(runOf(job, start), now, deadlineOf(job), pendingOf(l, of));
  return {
    ...l,
    pending: l.pending.filter((p) => !same(p, of)),
    runs: [...l.runs, { ...of, state }],
  };
};

/** The ledger at `now` with tokens minted for no run any more, each owed a revoke. */
export const orphaned = (l: Ledger, tokens: Tokens, now: number): Ledger => ({
  ...l,
  loose: [...l.loose, ...tokensOf(tokens).map((t) => owedFrom(t, now))],
});

const keptRun = (k: Kept) =>
  k.state.owed.length > 0 || Object.values(k.state.creds).some((c) => c?._tag === "Held");

/**
 * The ledger at `now` with what the record holds open (`liveOf`) alone left open: every other run's
 * windows closed, the start of every other run given up, and every stretch the record has left let
 * go of, their tokens owed; tokens past their expiry owed no more.
 */
export const ended = (l: Ledger, open: Live, now: number): Ledger => {
  const alive = open.run;
  const left = l.pending.filter((p) => alive !== undefined && same(p, alive));
  const gone = l.pending.filter((p) => !(alive !== undefined && same(p, alive)));
  const kept = (h: Held) => h.attempt === open.attempt && open.stretches.includes(h.stretch);
  return {
    ...l,
    pending: left,
    held: heldIn(l).filter(kept),
    loose: [
      ...l.loose,
      ...gone.flatMap((p) => tokensOf(p.tokens).map((t) => owedFrom(t, now))),
      ...heldIn(l)
        .filter((h) => !kept(h))
        .map((h) => owedFrom(h.token, now)),
    ].filter((t) => t.expiresAt > now),
    runs: l.runs
      .map((k) => {
        const state =
          alive !== undefined && same(k, alive)
            ? k.state
            : Custody.step(k.state, { _tag: "End", now }).state;
        return { ...k, state: Custody.step(state, { _tag: "Tick", now }).state };
      })
      .filter(keptRun),
  };
};

/** The tokens owed a revoke that GitHub still takes at `now`, in a ledger `ended` at `now`. */
export const owed = (l: Ledger, now: number): ReadonlyArray<string> => [
  ...l.runs.flatMap((k) => Custody.owed(k.state, now)),
  ...l.loose.map((t) => t.token),
];

/**
 * Whether a revoke is owed: a token GitHub still takes at `now` that the record does not hold open
 * (its live run's open windows, its stretches), among the runs, the starts, the stretches and the
 * loose.
 */
export const owes = (l: Ledger, open: Live, now: number): boolean =>
  owed(ended(l, open, now), now).length > 0;

/** The ledger with `token` revoked: owed no more, and a run with nothing left to keep let go. */
export const revoked = (l: Ledger, token: string): Ledger => ({
  ...l,
  loose: l.loose.filter((t) => t.token !== token),
  held: heldIn(l).filter((h) => h.token.token !== token),
  runs: l.runs
    .map((k) => ({ ...k, state: Custody.step(k.state, { _tag: "Revoked", token }).state }))
    .filter(keptRun),
});
