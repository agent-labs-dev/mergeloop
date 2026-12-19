// The sandbox Worker's default fetch: every request a container sends, reached only through the
// intercept its runner registered, with that registration's props. Each passes the gate's sender
// (`@mergeloop/gate`'s `Send`): decided by its row, granted or refused by the run's custody in the
// runner object the props name, counted against the attempt's budgets, and only then sent on.
//
// - Props that do not decode, or that name no run (`<attempt>/<run>`), get a bare 404 and touch
//   nothing: no runner is asked. Which of the two it was, the answer does not say.
// - Where it goes once allowed is the decision's URL: the job's own hosts (the mailbox, the bundle's
//   parts) to the runner object's mailbox (`mailboxHttp.ts`), the model proxy's host to the proxy,
//   any other to the internet. So the mailbox and the proxy are reached only through the gate, and
//   every request a container sends is one the run's custody sees: a fetch window closes on the
//   first that is neither the spec nor the job's own fetch, whichever host it is for.
// - One sender a run, kept while this isolate lives (at most `SENDERS`, the least recently used
//   let go): what it keeps is the run's pool of response bytes, leased from the runner, and the
//   key and nonce that name the run. An isolate that lets one go loses the pool's unspent bytes,
//   as an eviction does: at most one lease for each response that asked at once. Everything else
//   is the request's own, and goes with it: its props, its services, and its signal (the
//   container hanging up, or the request interrupted). The runner object is looked up anew for
//   each call, a handle on it being the request's that made it.
// - A failure on the way (the runner object, the mailbox, the proxy, the internet) answers a bare
//   502 and cancels the request's body. Its log line says where it failed and the failure's name,
//   nothing of the request and nothing the failure said; so does a lease of response bytes that
//   fails once the answer's headers are sent, which ends its body. A failure the container's
//   hanging up made is no error: its line is a debug one. Any other is an error, whatever the
//   signal says by the time it is logged.
// - A request interrupted cancels its body, stops the work it started, and waits for that work to
//   end and run its finalizers, at most `STOP_WAIT_MS`; past that it ends all the same, and says
//   which stage did not. A container's hang-up waits on the work it stops no longer than that
//   either: work that will not yield is left to end, and lets go of what it makes itself. Nothing is
//   waited on past that bound: a request's body, on every path, has its cancel started and never
//   waited on.
// - An answer the mailbox, the proxy or the internet makes as the request is stopped is handed on,
//   not lost: their work is stopped a timer's turn after the signal, and an interrupted request
//   cancels any answer its work gives, within its bound. Work is not begun once the request is
//   stopped.
import { type Custody, Gate, Rows, Send } from "@mergeloop/gate";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Mailbox from "./mailbox.ts";
import * as MailboxHttp from "./mailboxHttp.ts";

/** A runner object, as the gate reaches it: its mailbox, and what custody and the budgets answer. */
export interface Runner<E> extends MailboxHttp.Box<E> {
  readonly grant: (
    caller: Mailbox.Caller,
    decision: Gate.Decision,
    external: boolean,
  ) => Effect.Effect<Custody.Grant, E>;
  readonly responseBytes: (caller: Mailbox.Caller, bytes: number) => Effect.Effect<boolean, E>;
  readonly denied: (caller: Mailbox.Caller, denial: Gate.Denial) => Effect.Effect<boolean, E>;
}

export interface Deps<E, R> {
  /** The runner object the props' key names, for one call. */
  readonly runner: (key: string) => Effect.Effect<Runner<E>, E, R>;
  /** The model proxy, for a request the gate allowed to its host. */
  readonly models: (props: Rows.Props, request: Request) => Effect.Effect<Response, E, R>;
  /** The internet: upstream's answer as it sent it, `init.signal` the request's own. */
  readonly fetch: Send.Deps["fetch"];
  /** The bytes a lease of response bytes holds: the gate's own, but in a test. */
  readonly lease?: number;
  /** How long an interrupted request waits for its work to end: `STOP_WAIT_MS`, but in a test. */
  readonly stopWaitMs?: number;
}

/** How long an interrupted request waits for the work it started to stop. */
export const STOP_WAIT_MS = 3_000;

/** How many runs' senders one isolate keeps. */
export const SENDERS = 256;

/** What one request carries to every call it makes. */
interface Call<R> {
  readonly props: Rows.Props;
  readonly context: Context.Context<R>;
  readonly signal: AbortSignal;
  /** The container's own hang-up: the request's signal alone. */
  readonly hungUp: AbortSignal;
  /** The stage of its work under way, or last under way. */
  readonly at: { stage: Stage };
}

type Stage = "gate" | "runner" | "mailbox" | "models" | "internet";

/**
 * A failure, as the log keeps it: where, the failure's name alone, and whether the container's
 * hanging up is what made it.
 */
class Failed extends Error {
  constructor(
    readonly stage: Stage,
    readonly kind: string,
    readonly hungUp = false,
  ) {
    super("mergeloop gate: a call failed");
  }
}

/** A failure's name: its tag or its class's, when it is one; nothing it says. */
const kindOf = (e: unknown): string => {
  const name =
    typeof e === "object" && e !== null && "_tag" in e
      ? e._tag
      : e instanceof Error
        ? e.name
        : undefined;
  return typeof name === "string" && /^[A-Za-z]{1,40}$/.test(name) ? name : "unknown";
};

/** A failure's log line: where, and what kind. One the container's hanging up made is no error. */
const logged = (e: unknown) => {
  const f = e instanceof Failed ? e : new Failed("gate", kindOf(e));
  const line = f.hungUp
    ? Effect.logDebug("mergeloop gate: a request ended, its container gone")
    : Effect.logError("mergeloop gate: a request failed");
  return line.pipe(Effect.annotateLogs({ stage: f.stage, kind: f.kind }));
};

/** The request the gate allowed, as the internal host it is for receives it. */
const requestOf = (url: string, init: Parameters<Send.Deps["fetch"]>[1], signal: AbortSignal) =>
  new Request(url, {
    method: init.method,
    // `decide` hands a body's declared length apart from its headers; a chunked body has none.
    headers: [
      ...init.headers.map(([k, v]) => [k, v] as [string, string]),
      ...(init.length === null
        ? []
        : [["content-length", String(init.length)] as [string, string]]),
    ],
    body: init.body,
    redirect: "manual",
    signal,
    ...(init.body === null ? {} : { duplex: "half" }),
  } as RequestInit);

/** The request's body let go of: its cancel started, never waited on, so none can hold a handler. */
const letGo = (request: Request) =>
  Effect.sync(() => {
    void request.body?.cancel().catch(() => {});
  });

/** The sandbox Worker's default fetch over `deps`. */
export const make = <E, R>(deps: Deps<E, R>) => {
  const senders = new Map<string, ReturnType<typeof Send.sender<Call<R>>>>();

  /**
   * The run's sender, made once while kept; the most recently used kept last. Kept with no check
   * that the run is live: that would cost the runner a call each request, and each grant checks it.
   */
  const senderOf = (key: string, nonce: string, caller: Mailbox.Caller) => {
    const id = `${key}\u0000${nonce}`;
    const kept = senders.get(id);
    if (kept !== undefined) {
      senders.delete(id);
      senders.set(id, kept);
      return kept;
    }
    /**
     * `effect` run for `call`, its failure the stage's: a hang-up only if it was stopped by it. Not
     * begun once the request is stopped. Stopped a timer's turn after the signal aborts, so an
     * answer it makes as the signal aborts is handed on, and let go of by whoever holds it then.
     */
    const run = async <A>(call: Call<R>, stage: Stage, effect: Effect.Effect<A, E, R>) => {
      call.at.stage = stage;
      if (call.signal.aborted) throw new Failed(stage, kindOf(call.signal.reason), true);
      const exit = await new Promise<Exit.Exit<A, E>>((resolve) => {
        const fiber = Effect.runForkWith(call.context)(effect);
        // An interruption pending as the effect makes its answer would lose that answer, unseen:
        // given a turn first, an answer made as the signal aborts is returned.
        let timer: ReturnType<typeof setTimeout> | undefined;
        let bound: ReturnType<typeof setTimeout> | undefined;
        const stop = () => {
          timer = setTimeout(() => fiber.interruptUnsafe(), 0);
          // After a hang-up, work that will not yield is waited on no longer than the stop bound:
          // the request ends as interrupted, and the work, left to end, lets go of what it makes
          // itself. An interrupted request's own stop bounds it otherwise, and says so.
          if (call.hungUp.aborted)
            bound = setTimeout(() => resolve(Exit.interrupt()), deps.stopWaitMs ?? STOP_WAIT_MS);
        };
        call.signal.addEventListener("abort", stop, { once: true });
        // The effect begins as it is forked: a signal it aborted then was before the listener.
        if (call.signal.aborted) stop();
        fiber.addObserver((ended) => {
          call.signal.removeEventListener("abort", stop);
          clearTimeout(timer);
          clearTimeout(bound);
          resolve(ended);
        });
      });
      if (exit._tag === "Success") return exit.value;
      throw new Failed(
        stage,
        kindOf(Cause.squash(exit.cause)),
        call.signal.aborted && Cause.hasInterruptsOnly(exit.cause),
      );
    };
    const onRunner = <A>(f: (runner: Runner<E>) => Effect.Effect<A, E>) =>
      Effect.flatMap(deps.runner(key), f);
    const mailbox = MailboxHttp.serve<E, R>({
      spec: (c) => onRunner((r) => r.spec(c)),
      uploadStream: (c, name, length, stream) =>
        onRunner((r) => r.uploadStream(c, name, length, stream)),
      done: (c) => onRunner((r) => r.done(c)),
      publisher: (c, phase, call) => onRunner((r) => r.publisher(c, phase, call)),
      publisherMay: (c, phase, call) => onRunner((r) => r.publisherMay(c, phase, call)),
      readStream: (part) => onRunner((r) => r.readStream(part)),
    });
    const made = Send.sender<Call<R>>({
      ...(deps.lease === undefined ? {} : { lease: deps.lease }),
      grant: (decision, external, call) =>
        run(
          call,
          "runner",
          onRunner((r) => r.grant(caller, decision, external)),
        ),
      budgets: {
        // Asked as an answer's body streams, past the handler: its failure is logged here, with
        // that answer's own call, and ends the body.
        responseBytes: (bytes, call) =>
          run(
            call,
            "runner",
            onRunner((r) => r.responseBytes(caller, bytes)),
          ).catch((e: unknown) =>
            Effect.runPromiseWith(call.context)(logged(e)).then(() => {
              throw e;
            }),
          ),
        denied: (denial, call) =>
          run(
            call,
            "runner",
            onRunner((r) => r.denied(caller, denial)),
          ),
      },
      // The decision's URL is to the request's own host (`decide`), so its props are the host's.
      fetch: (url, init, call) => {
        const host = new URL(url).host;
        if (host === Rows.INTERNAL.job || host === Rows.INTERNAL.artifacts)
          return run(call, "mailbox", mailbox(call.props, requestOf(url, init, call.signal)));
        if (host === Rows.INTERNAL.models)
          return run(call, "models", deps.models(call.props, requestOf(url, init, call.signal)));
        // Called within a promise: a throw before it returns one is the internet's too. It is a
        // hang-up only if it is the signal's own abort.
        call.at.stage = "internet";
        return (async () => {
          if (call.signal.aborted) throw call.signal.reason;
          return deps.fetch(url, { ...init, signal: call.signal });
        })().catch((e: unknown) => {
          const aborted =
            e === call.signal.reason ||
            (typeof e === "object" &&
              e !== null &&
              (e as { name?: unknown }).name === "AbortError");
          throw new Failed("internet", kindOf(e), call.signal.aborted && aborted);
        });
      },
    });
    senders.set(id, made);
    if (senders.size > SENDERS) {
      const oldest = senders.keys().next().value;
      if (oldest !== undefined) senders.delete(oldest);
    }
    return made;
  };

  /**
   * The work of an interrupted request stopped: its signal aborted, any answer it gave let go of,
   * and its end waited for, at most `stopWaitMs`.
   */
  const stopped = (interrupted: AbortController, sent: Promise<Response>, call: Call<R>) =>
    Effect.flatMap(
      Effect.promise(async () => {
        interrupted.abort();
        // An answer given meanwhile is let go of, its cancel waited for within the bound.
        const ended = sent.then(
          async (answer) => {
            await answer.body?.cancel().catch(() => {});
            return true;
          },
          () => true,
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), deps.stopWaitMs ?? STOP_WAIT_MS);
        });
        try {
          return await Promise.race([ended, late]);
        } finally {
          clearTimeout(timer);
        }
      }),
      (ended) =>
        ended
          ? Effect.void
          : Effect.logError("mergeloop gate: an interrupted request's work did not stop").pipe(
              Effect.annotateLogs({ stage: call.at.stage }),
            ),
    );

  const failed = (request: Request, cause: Cause.Cause<unknown>) =>
    Effect.gen(function* () {
      yield* letGo(request);
      yield* logged(Cause.squash(cause));
      return new Response(null, { status: 502 });
    });

  return (props: unknown, request: Request): Effect.Effect<Response, never, R> =>
    Effect.gen(function* () {
      const p = Gate.decodeProps(props);
      const caller = p === undefined ? undefined : MailboxHttp.callerOf(p.nonce);
      if (p === undefined || caller === undefined) {
        yield* letGo(request);
        return new Response(null, { status: 404 });
      }
      const context = yield* Effect.context<R>();
      const send = senderOf(p.key, p.nonce, caller);
      // The work is started only with its interruption's handling in place.
      return yield* Effect.uninterruptibleMask((restore) => {
        const interrupted = new AbortController();
        const call: Call<R> = {
          props: p,
          context,
          signal: AbortSignal.any([request.signal, interrupted.signal]),
          hungUp: request.signal,
          at: { stage: "gate" },
        };
        const sent = send(p, request, call);
        return restore(Effect.tryPromise({ try: () => sent, catch: (e) => e })).pipe(
          Effect.onInterrupt(() => stopped(interrupted, sent, call)),
        );
      });
    }).pipe(
      Effect.onInterrupt(() => letGo(request)),
      Effect.catchCause((cause) =>
        // An interruption is the caller's, kept as it came; only it ends the handler unanswered.
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : failed(request, cause),
      ),
    );
};
