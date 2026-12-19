// The model proxy behind the gate: a request the gate allowed to the proxy's host is handled by
// `@mergeloop/proxy`'s own handler, its job record the runner object's (`JobRunner.ts`'s `meter`
// and `access`), each call about the run the platform bound to the container's intercept, never
// about any run the request names.
//
// - Who may call, and with which token, model and deadline, is the object's `access` for that run.
// - Each of the record's calls (admit, withdraw, settle, cut, what a call was, events, whether the
//   job has ended) is one call to the object, one transaction there by the proxy's own rules; so a
//   call's settle lands in the attempt's meter row, which the job's result carries once it ends.
// - The workspace's credential for the provider is asked for the job's key, at the call.
// - The isolate's bound on request bodies (`Bodies`) is one for all the calls this isolate serves.
// - Writes the proxy keeps going past its response go to the platform's own keeping for the
//   request being served (`waitUntil`).
// - The gate's contract: an answer the proxy makes after the request's signal aborted is let go of
//   here (its body cancelled), as no one may hold it then. The proxy itself hears the hang-up, and
//   stops its own call upstream.
import type { Price } from "@mergeloop/core";
import type { Rows } from "@mergeloop/gate";
import {
  type Access,
  type Admission,
  Bodies,
  type Credential,
  handle,
  type JobRecord,
  type ModelProxy,
  type Outcome,
  type Provider,
  type ProxyEvent,
  SHAPES,
  type Unit,
  UPSTREAMS,
  type Upstreams,
} from "@mergeloop/proxy";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Mailbox from "./mailbox.ts";
import * as MailboxHttp from "./mailboxHttp.ts";

/** The runner object's calls the proxy's record is made of, as the gate reaches the object. */
export interface Runner<E = unknown, R = never> {
  readonly proxyAccess: (caller: Mailbox.Caller) => Effect.Effect<Access | undefined, E, R>;
  readonly proxyAdmit: (
    caller: Mailbox.Caller,
    route: "generation" | "count",
    unit: Unit,
    amount: number,
    ticket?: number,
  ) => Effect.Effect<Admission, E, R>;
  readonly proxyWithdraw: (caller: Mailbox.Caller, ticket: number) => Effect.Effect<void, E, R>;
  readonly proxySettle: (
    caller: Mailbox.Caller,
    id: number,
    amount: number,
    usage?: Price.Usage,
  ) => Effect.Effect<void, E, R>;
  readonly proxyCut: (caller: Mailbox.Caller, id: number) => Effect.Effect<void, E, R>;
  readonly proxyAnswered: (caller: Mailbox.Caller, outcome: Outcome) => Effect.Effect<void, E, R>;
  readonly proxyEvent: (caller: Mailbox.Caller, event: ProxyEvent) => Effect.Effect<void, E, R>;
  readonly proxyEnded: (caller: Mailbox.Caller) => Effect.Effect<boolean, E, R>;
}

export interface Deps<R = never> {
  /** The workspace's credential for `provider`, for the job of `key`; none left. */
  readonly credential: (
    key: string,
    provider: Provider,
  ) => Effect.Effect<Credential | null, unknown, R>;
  /** The providers, as the proxy sends to them. */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Keeps a write going past the response, for the request being served. */
  readonly waitUntil: Effect.Effect<(p: Promise<unknown>) => void, never, R>;
  /** The providers' addresses: the proxy's own, but in a test. */
  readonly upstreams?: Upstreams;
  /** The proxy's clock: the platform's, but in a test. */
  readonly clock?: ModelProxy["clock"];
}

/** The proxy's record of the run `caller`, over the runner object, run in `context`. */
export const recordOf = <R>(
  runner: Runner<unknown, R>,
  caller: Mailbox.Caller,
  context: Context.Context<R>,
): JobRecord => {
  const run = <A>(e: Effect.Effect<A, unknown, R>) => Effect.runPromiseWith(context)(e);
  return {
    access: () => run(runner.proxyAccess(caller)),
    admit: (route, unit, amount, _now, ticket) =>
      // Judged by the object's own clock, not the time the proxy read.
      run(runner.proxyAdmit(caller, route, unit, amount, ticket)),
    withdraw: (ticket) => run(runner.proxyWithdraw(caller, ticket)),
    settle: (id, amount, usage) => run(runner.proxySettle(caller, id, amount, usage)),
    cut: (id) => run(runner.proxyCut(caller, id)),
    answered: (outcome) => run(runner.proxyAnswered(caller, outcome)),
    event: (event) => run(runner.proxyEvent(caller, event)),
    ended: () => run(runner.proxyEnded(caller)),
  };
};

/** `answer`, let go of if `request` was given up: an answer made after that is no one's. */
export const handedOn =
  (request: Request) =>
  (answer: Response): Response => {
    if (request.signal.aborted) void answer.body?.cancel().catch(() => {});
    return answer;
  };

/** The proxy behind the gate: a request to its host, for the runner of the props' run. */
export const make = <R>(deps: Deps<R>) => {
  const bodies = new Bodies();
  return (runner: Runner<unknown, R>, props: Rows.Props, request: Request) =>
    Effect.gen(function* () {
      const caller = MailboxHttp.callerOf(props.nonce);
      if (caller === undefined) return new Response(null, { status: 404 });
      const context = yield* Effect.context<R>();
      const waitUntil = yield* deps.waitUntil;
      const proxy: ModelProxy = {
        job: props.key,
        record: recordOf(runner, caller, context),
        credential: (provider) =>
          Effect.runPromiseWith(context)(deps.credential(props.key, provider)),
        shapes: SHAPES,
        upstreams: deps.upstreams ?? UPSTREAMS,
        fetch: deps.fetch,
        bodies,
        waitUntil,
        ...(deps.clock === undefined ? {} : { clock: deps.clock }),
      };
      return yield* Effect.promise(() => handle(proxy, request).then(handedOn(request)));
    });
};
