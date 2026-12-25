// When the gate may inject a token: each container run's credential windows, as a pure machine over
// what the gate sees. A row with a credential gets its token only while its window is open; outside
// it the request is refused, with the reason recorded. A window, once closed, never opens again,
// and the closing hands the window back so its token is revoked.
//
// The JobBox's read window (row 1, the job's repository) opens as the container starts. It closes:
// - at the first request through the gate that is neither the mailbox's `GET /jobs/self/spec` nor
//   row 1, refused requests included: the job program fetches first, before any of the
//   repository's code runs;
// - as the `FETCH_USES`th request on row 1 is let through, with the token on it;
// - `FETCH_WINDOW_MS` after it opened, the Rust's fetch timeout, or at the job's deadline if sooner.
//
// A window is closed at its closing time itself: a request at that instant gets no token, and an
// alarm then closes it.
//
// A Publisher's read window (P1) opens as it starts and closes when it reports `fetched` to its
// mailbox, or at its phase's deadline. Its window for creating objects (P3, preparing or
// publishing) opens on that same `fetched`, in the step that closes the read window, and closes
// when it posts its report (`result.json`), or at its phase's deadline: never before its fetch is
// over, never after its report. A fork's push step's write window (P2) lasts the step.
//
// Every window closes when the job ends.
import type { Decision } from "./decide.ts";
import type { Credential, RunOf } from "./rows.ts";

export const FETCH_WINDOW_MS = 20 * 60_000;
export const FETCH_USES = 12;

/** Why a window closed. */
export type Closed = "left-fetch" | "uses" | "expired" | "fetched" | "reported" | "ended";

export interface Window {
  readonly credential: Credential;
  /** The rows whose requests it lets the token onto. */
  readonly rows: ReadonlyArray<string>;
  /** When it closes, if nothing closes it sooner. */
  readonly until: number;
  /** How many requests it has let the token onto, and the most it may. */
  readonly uses: number;
  readonly most: number | null;
  readonly closed: Closed | null;
  /** Not yet open: it opens on the Publisher's `fetched`, and closes on its report. */
  readonly waits?: boolean;
  readonly reports?: boolean;
}

export interface Run {
  readonly role: RunOf["role"];
  readonly windows: ReadonlyArray<Window>;
}

const window = (
  credential: Credential,
  row: string,
  until: number,
  most: number | null = null,
): Window => ({ credential, rows: [row], until, uses: 0, most, closed: null });

/**
 * A run's windows as its container starts at `now`, its phase ending at `deadline`. A JobBox's
 * container starts as the runner enters `running`, so its read window opens there, as its fetch
 * window is meant to; it never outlives the job's deadline.
 */
export const open = (props: RunOf, now: number, deadline: number): Run => {
  if (props.role === "job")
    return {
      role: "job",
      windows: [window("read", "1", Math.min(now + FETCH_WINDOW_MS, deadline), FETCH_USES)],
    };
  const writes =
    props.phase === "preparing" || props.phase === "publishing"
      ? [{ ...window("write", "P3", deadline), waits: true, reports: true }]
      : props.phase === "push"
        ? [window("write", "P2", deadline)]
        : [];
  return { role: "publisher", windows: [window("read", "P1", deadline), ...writes] };
};

/** What seeing one request did: the run after it, the credential to inject, and what it closed. */
export interface Seen {
  readonly run: Run;
  /** The token to inject on it; none for a row without a credential, or a refused request. */
  readonly inject: Credential | null;
  /** Refused: its row has a credential, and no window of it is open. */
  readonly refused: boolean;
  /** Each window this request closed, whose token is now to be revoked. */
  readonly closed: ReadonlyArray<Window>;
}

const pathOf = (url: string) => new URL(url).pathname;

const closing = (run: Run, close: (w: Window) => Closed | null) => {
  const closed: Array<Window> = [];
  const windows = run.windows.map((w) => {
    if (w.closed !== null) return w;
    const why = close(w);
    if (why === null) return w;
    const shut = { ...w, closed: why };
    closed.push(shut);
    return shut;
  });
  return { run: { ...run, windows }, closed };
};

/** Sees `decision`, the gate's on a request at `now`. */
export const see = (run: Run, decision: Decision, now: number): Seen => {
  const allowed = decision._tag === "Allow" ? decision : undefined;
  const row = allowed?.row;
  const path = allowed === undefined ? "" : pathOf(allowed.url);
  const mailbox = (route: string) =>
    run.role === "publisher" && row === "P4" && allowed?.method === "POST" && path === route;
  const fetched = mailbox("/jobs/self/fetched");
  const reported = mailbox("/jobs/self/files/result.json");
  const first = closing(run, (w) => {
    if (now >= w.until) return "expired";
    if (w.reports === true && reported) return "reported";
    if (w.credential !== "read") return null;
    if (run.role === "job") {
      const fetching =
        row === "1" || (row === "9" && allowed?.method === "GET" && path === "/jobs/self/spec");
      return fetching ? null : "left-fetch";
    }
    return fetched ? "fetched" : null;
  });
  // The fetch over: the window for creating objects opens, in the step that closed the read one.
  if (fetched)
    first.run = {
      ...first.run,
      windows: first.run.windows.map((w) => (w.waits === true ? { ...w, waits: false } : w)),
    };
  const credential = allowed?.credential ?? null;
  if (credential === null || row === undefined)
    return { run: first.run, inject: null, refused: false, closed: first.closed };
  const at = first.run.windows.findIndex(
    (w) =>
      w.closed === null && w.waits !== true && w.credential === credential && w.rows.includes(row),
  );
  const w = first.run.windows[at];
  if (w === undefined) return { run: first.run, inject: null, refused: true, closed: first.closed };
  // Its last use: the token goes onto this request, and the window closes with it.
  const uses = w.uses + 1;
  const last = w.most !== null && uses >= w.most;
  const next: Window = { ...w, uses, closed: last ? "uses" : null };
  return {
    run: { ...first.run, windows: first.run.windows.map((x, i) => (i === at ? next : x)) },
    inject: credential,
    refused: false,
    closed: last ? [...first.closed, next] : first.closed,
  };
};

/** The job ended: every window still open closes. */
export const end = (run: Run) => closing(run, () => "ended");

/** Windows whose time is up at `now`, closed: what an alarm does, with no request to see. */
export const expire = (run: Run, now: number) =>
  closing(run, (w) => (now >= w.until ? "expired" : null));
