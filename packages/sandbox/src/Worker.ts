// The Sandbox Worker's default fetch: the gate (`gateFetch.ts`) over the runners' namespace, and
// nothing else. It has no public route: every request is served as a container's, with the props
// its runner bound to the intercept it came through (`ctx.props`), and a request with none, or
// with props that name no run, gets the gate's bare 404 and touches nothing.
//
// The gate's dependencies, built here, keep its contract: a call to the mailbox or the model proxy
// that makes an answer after its request's signal has aborted lets go of that answer itself
// (cancels its body). The gate stops their work a timer's turn after the signal and cancels what
// it is handed within its bound; past that bound nothing holds the answer but the call that made
// it. The mailbox does so for the one answer it streams, a stored part (`mailboxHttp.ts`); its
// other answers hold no stream. The model proxy is not served yet: its host is refused with one
// fixed answer, the request's body cancelled unread.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as GateFetch from "./gateFetch.ts";

/** The runners' namespace, as the gate reaches the one a props' key names. */
export interface RunnerNamespace {
  readonly getByName: (key: string) => GateFetch.Runner<unknown>;
}

/** What the model proxy's host answers until the proxy is served. */
export const MODELS_REFUSED = { status: 503, body: "mergeloop: the model proxy is not served" };

type Internet = GateFetch.Deps<unknown, never>["fetch"];

/**
 * The internet, as the gate sends to it: a body of a declared length sent with that length, one
 * without chunked; upstream's answer left encoded, its redirects not followed.
 */
export const internet: Internet = (url, init) => {
  const fixed = (globalThis as unknown as { FixedLengthStream: new (n: number) => TransformStream })
    .FixedLengthStream;
  // Piped, the request's body is no longer the gate's to cancel: the pipe is this call's to stop,
  // whoever holds its other end.
  const pipe = new AbortController();
  const body =
    init.body === null || init.length === null
      ? init.body
      : init.body.pipeThrough(new fixed(init.length), { signal: pipe.signal });
  const failed = (e: unknown): never => {
    pipe.abort(e);
    throw e;
  };
  try {
    return globalThis
      .fetch(url, {
        method: init.method,
        headers: init.headers.map(([k, v]) => [k, v] as [string, string]),
        body,
        redirect: init.redirect,
        signal: init.signal,
        encodeResponseBody: "manual",
        ...(body === null ? {} : { duplex: "half" }),
      } as RequestInit)
      .catch(failed);
  } catch (e) {
    return failed(e);
  }
};

/** The gate, over the runners and the internet; the model proxy's host refused. */
export const gateOf = (runners: RunnerNamespace, fetch: Internet = internet) =>
  GateFetch.make<unknown, never>({
    runner: (key) => Effect.try(() => runners.getByName(key)),
    models: (_props, request) =>
      Effect.as(
        Effect.promise(() => request.body?.cancel().catch(() => {}) ?? Promise.resolve()),
        new Response(MODELS_REFUSED.body, { status: MODELS_REFUSED.status }),
      ),
    fetch,
  });

/** The Worker's default fetch: the request through the gate, with the props it came with. */
export const fetchOf = <R>(
  gate: (props: unknown, request: Request) => Effect.Effect<Response, never, R>,
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const props = yield* (yield* Cloudflare.WorkerExecutionContext).props;
    return HttpServerResponse.raw(yield* gate(props, request.source as Request));
  }) satisfies Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    unknown,
    HttpServerRequest.HttpServerRequest | RuntimeContext | R
  >;
