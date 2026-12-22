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
// other answers hold no stream; the model proxy (`models.ts`) for every answer it makes.
//
// The model proxy's host is served by the proxy (`models.ts`), its record the runner object's for
// the run the props name, its credential the workspace's, its writes past the response kept by
// the platform for the request being served.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { Credential, Provider } from "@mergeloop/proxy";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as GateFetch from "./gateFetch.ts";
import * as Models from "./models.ts";

/** The runners' namespace, as the gate and the proxy reach the one a props' key names. */
export interface RunnerNamespace {
  readonly getByName: (key: string) => GateFetch.Runner<unknown> & Models.Runner;
}

/** What the model proxy is given: the workspace's credential, and in a test, the rest. */
export type ModelsDeps = Pick<Models.Deps, "credential"> &
  Partial<Pick<Models.Deps, "fetch" | "waitUntil" | "upstreams" | "clock" | "bodies">>;

/**
 * The platform's own keeping, past the response, of `ctx`'s request: the platform waits until
 * `p` settles, and `p`'s rejection is left to its own caller, so a write its caller tries again
 * leaves the platform nothing that rejects.
 */
export const waitUntilOf =
  (ctx: { readonly raw: { readonly waitUntil: (p: Promise<unknown>) => void } }) =>
  (p: Promise<unknown>) =>
    ctx.raw.waitUntil(p.catch(() => {}));

/** The platform's own keeping of the request being served. */
const waitUntilHere: Models.Deps["waitUntil"] = Effect.map(
  Cloudflare.WorkerExecutionContext,
  waitUntilOf,
);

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

/** Each runner's word of whose job it holds, as the proxy's credential is found by. */
export interface Installations {
  readonly getByName: (key: string) => {
    readonly installation: () => Effect.Effect<number | undefined, unknown>;
  };
}

/**
 * The proxy's credential for the job of `key`: the one the workspace of the job's installation
 * keeps for `provider`, asked at each call. A runner that holds no job has none to give.
 */
export const credentialOf =
  <R>(
    runners: Installations,
    workspace: (
      installationId: number,
      provider: Provider,
    ) => Effect.Effect<Credential | null, unknown, R>,
  ): Models.Deps<R>["credential"] =>
  (key, provider) =>
    Effect.gen(function* () {
      const runner = yield* Effect.try(() => runners.getByName(key));
      const installation = yield* runner.installation();
      return installation === undefined ? null : yield* workspace(installation, provider);
    });

/** The gate, over the runners, the model proxy and the internet. */
export const gateOf = (
  runners: RunnerNamespace,
  models: ModelsDeps,
  fetch: Internet = internet,
) => {
  const proxy = Models.make({
    credential: models.credential,
    fetch: models.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    waitUntil: models.waitUntil ?? waitUntilHere,
    ...(models.upstreams === undefined ? {} : { upstreams: models.upstreams }),
    ...(models.clock === undefined ? {} : { clock: models.clock }),
    ...(models.bodies === undefined ? {} : { bodies: models.bodies }),
  });
  return GateFetch.make<unknown, never>({
    runner: (key) => Effect.try(() => runners.getByName(key)),
    // The object of the props' key, looked up anew for each of the record's calls.
    models: (props, request) =>
      proxy(
        Effect.try(() => runners.getByName(props.key)),
        props,
        request,
      ),
    fetch,
  });
};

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
