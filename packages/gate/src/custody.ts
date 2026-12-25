// A run's credentials, kept with its windows in one record: the tokens the gate may inject, and
// when. The container never holds one: the gate adds it to the request it sends upstream.
//
// A token is minted as its phase starts, for each window the phase opens, before its container
// starts: as the Rust's orchestrator minted its job's token before the job ran, and failed the start
// when it could not. So a credential is `Held` from the moment its window opens, and goes `Held`,
// then `Closed` with its token owed a revoke, then revoked. No request mints, waits on a mint or
// meets one landing late. A token lives an hour; no window lasts more than a phase (25 minutes at
// most, after a boot of at most 5), and `start` refuses a token that would expire before its
// window closes.
//
// `step` is pure: the record and one event in, the next record and the event's answer out. The
// runner applies each in one transaction of its record, so a request's grant comes from the step
// that saw it, and a window's close, its credential's close and its token's revoke being owed are
// one write. The revokes owed (`owed`) are the runner's owed commands, run after the commit as it
// runs every other, and retried by its alarm; each answer comes back as `Revoked`.
//
// The Rust's job held its read token itself and revoked it once it had fetched, failing the job if
// the revoke failed. Here the token stays in the runner; a failed revoke fails nothing, it is owed.
import type { Decision } from "./decide.ts";
import type { Credential, RunOf } from "./rows.ts";
import * as Windows from "./windows.ts";

/**
 * How long a token is owed a revoke from when it is owed, at the least, whatever its expiry: this
 * clock is no proof GitHub no longer takes it, and a revoke of one it no longer takes is answered
 * at once.
 */
export const OWED_FOR_MS = 3_600_000;

/** A token, and when GitHub stops taking it. */
export interface Token {
  readonly token: string;
  readonly expiresAt: number;
}

export type Cred = ({ readonly _tag: "Held" } & Token) | { readonly _tag: "Closed" };

export interface State {
  readonly run: Windows.Run;
  /** The credential of each window the run has. */
  readonly creds: Partial<Readonly<Record<Credential, Cred>>>;
  /** The tokens to revoke. */
  readonly owed: ReadonlyArray<Token>;
}

/** The credentials a run's windows need: what the runner mints as the phase starts. */
export const needs = (props: RunOf): ReadonlyArray<Credential> => [
  ...new Set(Windows.open(props, 0, 0).windows.map((w) => w.credential)),
];

/**
 * A run's record as its phase starts at `now`, with the token minted for each credential it needs.
 * Throws for a credential with no token, or a token that would expire before its window closes.
 */
export const start = (
  props: RunOf,
  now: number,
  deadline: number,
  tokens: Partial<Readonly<Record<Credential, Token>>>,
): State => {
  const run = Windows.open(props, now, deadline);
  const creds: Partial<Record<Credential, Cred>> = {};
  for (const w of run.windows) {
    const t = tokens[w.credential];
    if (t === undefined) throw new Error(`no ${w.credential} token for the run's window`);
    // Open while `now < until`, good while `now < expiresAt`: one expiring as it closes will do.
    if (t.expiresAt < w.until)
      throw new Error(`the ${w.credential} token expires before its window closes`);
    creds[w.credential] = { _tag: "Held", ...t };
  }
  return { run, creds, owed: [] };
};

export type Event =
  /**
   * A request the gate decided. `spent`: it would be sent to an external host, and the job's budget
   * of requests is spent: it is answered `OverBudget`, and nothing changes.
   */
  | {
      readonly _tag: "Request";
      readonly decision: Decision;
      readonly now: number;
      readonly spent: boolean;
    }
  | { readonly _tag: "Revoked"; readonly token: string }
  | { readonly _tag: "Tick"; readonly now: number }
  | { readonly _tag: "End"; readonly now: number };

export type Grant =
  /** No credential: the request goes on as it is. */
  | { readonly _tag: "Pass" }
  /** The gate denied it, or a window refused it: it does not go on. */
  | { readonly _tag: "Refused" }
  | { readonly _tag: "OverBudget" }
  | { readonly _tag: "Inject"; readonly credential: Credential; readonly token: string };

const PASS = { _tag: "Pass" } as const;
const REFUSED = { _tag: "Refused" } as const;

/** `c` closed for good at `now`: its token owed a revoke, for `OWED_FOR_MS` at the least. */
const close = (s: State, c: Credential, now: number): State => {
  const cred = s.creds[c];
  if (cred?._tag !== "Held") return s;
  return {
    ...s,
    creds: { ...s.creds, [c]: { _tag: "Closed" } },
    owed: [
      ...s.owed,
      { token: cred.token, expiresAt: Math.max(cred.expiresAt, now + OWED_FOR_MS) },
    ],
  };
};

const closeAll = (s: State, closed: ReadonlyArray<Windows.Window>, now: number) =>
  closed.reduce((acc, w) => close(acc, w.credential, now), s);

export const step = (s: State, e: Event): { readonly state: State; readonly answer: Grant } => {
  switch (e._tag) {
    case "Request": {
      // Over budget, a request that would go out changes nothing: no window sees it.
      if (e.spent && e.decision._tag === "Allow")
        return { state: s, answer: { _tag: "OverBudget" } };
      const seen = Windows.see(s.run, e.decision, e.now);
      const cred = seen.inject === null ? undefined : s.creds[seen.inject];
      // A denied request is refused here too; the windows still see it, and close as they would.
      const answer: Grant =
        seen.refused || e.decision._tag === "Deny"
          ? REFUSED
          : seen.inject === null
            ? PASS
            : cred?._tag === "Held"
              ? { _tag: "Inject", credential: seen.inject, token: cred.token }
              : REFUSED;
      // The windows this request closed, its own last use among them, close their credentials:
      // the token goes on this request, and is owed a revoke in the same write.
      return { state: closeAll({ ...s, run: seen.run }, seen.closed, e.now), answer };
    }
    case "Revoked":
      return { state: { ...s, owed: s.owed.filter((o) => o.token !== e.token) }, answer: PASS };
    case "Tick": {
      const expired = Windows.expire(s.run, e.now);
      const next = closeAll({ ...s, run: expired.run }, expired.closed, e.now);
      return {
        state: { ...next, owed: next.owed.filter((o) => o.expiresAt > e.now) },
        answer: PASS,
      };
    }
    case "End": {
      const ended = Windows.end(s.run);
      return { state: closeAll({ ...s, run: ended.run }, ended.closed, e.now), answer: PASS };
    }
  }
};

/** The tokens the record owes a revoke at `now`: those GitHub still takes. */
export const owed = (s: State, now: number): ReadonlyArray<string> =>
  s.owed.filter((o) => o.expiresAt > now).map((o) => o.token);
