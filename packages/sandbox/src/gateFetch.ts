// The sandbox Worker's default fetch: every request a container sends, reached only through the
// intercept its runner registered, with that registration's props. Each passes the gate's sender
// (`@mergeloop/gate`'s `Send`): decided by its row, granted or refused by the run's custody in the
// runner object the props name, counted against the attempt's budgets, and only then sent on.
//
// - Props that do not decode, or that name no run (`<attempt>/<run>`), get a bare 404 and touch
//   nothing: no runner is asked.
// - Where it goes once allowed is the decision's URL: the job's own hosts (the mailbox, the bundle's
//   parts) to the runner object's mailbox (`mailboxHttp.ts`), the model proxy's host to the proxy,
//   any other to the internet. So the mailbox and the proxy are reached only through the gate, and
//   every request a container sends is one the run's custody sees: a fetch window closes on the
//   first that is neither the spec nor the job's own fetch, whichever host it is for.
// - One sender a run, kept while this isolate lives (at most `SENDERS`, the least recently used
//   let go): what it keeps is the run's pool of response bytes, leased from the runner. An isolate
//   that lets one go loses at most one lease's unspent bytes, as an eviction does.
import { type Custody, Gate, Rows, Send } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import type * as Mailbox from "./mailbox.ts";
import * as MailboxHttp from "./mailboxHttp.ts";

/** A runner object, as the gate reaches it: its mailbox, and what custody and the budgets answer. */
export interface Runner extends MailboxHttp.Box {
  readonly grant: (
    caller: Mailbox.Caller,
    decision: Gate.Decision,
    external: boolean,
  ) => Effect.Effect<Custody.Grant>;
  readonly responseBytes: (caller: Mailbox.Caller, bytes: number) => Effect.Effect<boolean>;
  readonly denied: (caller: Mailbox.Caller, denial: Gate.Denial) => Effect.Effect<boolean>;
}

export interface Deps {
  /** The runner object the props' key names. */
  readonly runner: (key: string) => Runner;
  /** The model proxy, for a request the gate allowed to its host. */
  readonly models: (props: Rows.Props, request: Request) => Effect.Effect<Response>;
  /** The internet: upstream's answer as it sent it (`Send.Deps["fetch"]`). */
  readonly fetch: Send.Deps["fetch"];
}

/** How many runs' senders one isolate keeps. */
export const SENDERS = 256;

/** The request the gate allowed, as the internal host it is for receives it. */
const requestOf = (url: string, init: Parameters<Send.Deps["fetch"]>[1]) =>
  new Request(url, {
    method: init.method,
    headers: init.headers.map(([k, v]) => [k, v] as [string, string]),
    body: init.body,
    redirect: "manual",
    ...(init.body === null ? {} : { duplex: "half" }),
  } as RequestInit);

/** The sandbox Worker's default fetch over `deps`. */
export const make = (deps: Deps) => {
  const senders = new Map<string, ReturnType<typeof Send.sender>>();

  /** The run's sender, made once while kept; the most recently used kept last. */
  const senderOf = (p: Rows.Props, caller: Mailbox.Caller) => {
    const id = `${p.key}\u0000${p.nonce}`;
    const kept = senders.get(id);
    if (kept !== undefined) {
      senders.delete(id);
      senders.set(id, kept);
      return kept;
    }
    const runner = deps.runner(p.key);
    const mailbox = MailboxHttp.serve(runner);
    // The run's props for an internal host: the registration's for that host differs by it alone.
    const internal = (host: string): Rows.Props => ({ ...p, host });
    const made = Send.sender({
      grant: (decision, external) => Effect.runPromise(runner.grant(caller, decision, external)),
      budgets: {
        responseBytes: (bytes) => Effect.runPromise(runner.responseBytes(caller, bytes)),
        denied: (denial) => Effect.runPromise(runner.denied(caller, denial)),
      },
      fetch: (url, init) => {
        const host = new URL(url).host;
        if (host === Rows.INTERNAL.job || host === Rows.INTERNAL.artifacts)
          return Effect.runPromise(mailbox(internal(host), requestOf(url, init)));
        if (host === Rows.INTERNAL.models)
          return Effect.runPromise(deps.models(internal(host), requestOf(url, init)));
        return deps.fetch(url, init);
      },
    });
    senders.set(id, made);
    if (senders.size > SENDERS) {
      const oldest = senders.keys().next().value;
      if (oldest !== undefined) senders.delete(oldest);
    }
    return made;
  };

  return (props: unknown, request: Request): Effect.Effect<Response> =>
    Effect.promise(async () => {
      const p = Gate.decodeProps(props);
      const caller = p === undefined ? undefined : MailboxHttp.callerOf(p.nonce);
      if (p === undefined || caller === undefined) {
        await request.body?.cancel().catch(() => {});
        return new Response(null, { status: 404 });
      }
      return senderOf(p, caller)(props, request);
    });
};
