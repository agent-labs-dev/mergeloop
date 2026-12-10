// A GitHub that answers each request with the next scripted response, or as a function says: a
// port of `fake` in `crates/github/src/app.rs`, as an Effect `HttpClient` instead of a socket. It
// records every request, so a test asserts what was sent.
import { inspect } from "node:util";
import { RepoName } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Tokens } from "../../src/auth/Tokens.ts";
import * as Client from "../../src/Client.ts";
import type { GitHubFailed } from "../../src/errors.ts";
import { appLayer } from "./app.ts";

/** A response: status, extra header lines (`name: value\r\n` each), body; `null` for none. */
export type Scripted = readonly [status: number, headers: string, body: string | null];

/** A request the fake got. */
export interface Call {
  readonly method: string;
  /** The whole URL. */
  readonly url: string;
  /** Path and query, as `/repos/o/r/pulls/7?per_page=100`. */
  readonly path: string;
  readonly headers: { readonly [name: string]: string };
  readonly body: string;
  /** The bearer token it came with. */
  readonly token: string;
  /** The `redirect` mode `fetch` would have been given. */
  readonly redirect: string | undefined;
  /** Whether the response's body was read to its end or cancelled: released. */
  readonly released: () => boolean;
}

/**
 * The token of the installation the fake acts as: the Rust fake's is `t`; this one is long
 * enough that finding it in a message means it leaked.
 */
export const INSTALLATION_TOKEN = "ghs_FAKE0installation0token0x7q";

/** Fails unless nothing of `e`, as printed, logged or serialised, holds a secret. */
export const expectNoSecret = (
  e: unknown,
  secrets: ReadonlyArray<string> = [INSTALLATION_TOKEN],
) => {
  const shown = [
    String(e),
    JSON.stringify(e),
    inspect(e, { depth: 10 }),
    (e as { reason?: string } | undefined)?.reason ?? "",
    (e as { what?: string } | undefined)?.what ?? "",
    (e as { stack?: string } | undefined)?.stack ?? "",
  ].join("\n");
  for (const secret of secrets) {
    if (shown.includes(secret)) throw new Error(`a secret leaked into: ${shown.slice(0, 300)}`);
  }
};

const headerLines = (lines: string): Array<[string, string]> =>
  lines
    .split("\r\n")
    .filter((l) => l !== "")
    .map((l) => {
      const i = l.indexOf(":");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    });

/** An `HttpClient` that answers as `answer` says, and the calls it got. */
export const answeredBy = (answer: (call: Call) => Scripted) => {
  const calls: Array<Call> = [];
  const client = HttpClient.make((request, url, _signal, fiber) =>
    Effect.sync(() => {
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const auth = request.headers.authorization ?? "";
      const call: Call = {
        method: request.method,
        url: url.href,
        path: `${url.pathname}${url.search}`,
        headers: request.headers,
        body,
        token: auth.startsWith("Bearer ") ? auth.slice(7) : "",
        redirect: Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
        released: () => released,
      };
      let released = false;
      calls.push(call);
      const [status, headers, text] = answer(call);
      const empty = status === 204 || status === 304 || text === null;
      // A body that says when it is read to its end, or cancelled.
      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent && text !== null && text !== "") {
            sent = true;
            controller.enqueue(new TextEncoder().encode(text));
          } else {
            released = true;
            controller.close();
          }
        },
        cancel() {
          released = true;
        },
      });
      if (empty) released = true;
      return HttpClientResponse.fromWeb(
        request,
        new Response(empty ? null : stream, { status, headers: headerLines(headers) }),
      );
    }),
  );
  return { http: Layer.succeed(HttpClient.HttpClient, client), calls };
};

/**
 * Checks run after each test: a scripted fake whose responses were not all asked for fails it,
 * so a test cannot script a path it never reaches. `test/support/setup.ts` runs them.
 */
export const unconsumed: Array<() => string | undefined> = [];

/** An `HttpClient` that answers each request with the next of `responses`. */
export const scripted = (responses: ReadonlyArray<Scripted>) => {
  let next = 0;
  unconsumed.push(() =>
    next < responses.length
      ? `${responses.length - next} scripted response(s) never asked for, from ${JSON.stringify(responses[next])}`
      : undefined,
  );
  return answeredBy((call) => {
    const r = responses[next++];
    // The Rust fake hangs here; failing loudly says which request was not expected.
    if (r === undefined)
      throw new Error(`the fake has no response for ${call.method} ${call.path}`);
    return r;
  });
};

/**
 * The client, acting as installation 1 with a token already, against scripted responses; and
 * the request lines it sent, as `GET /x?y`: the Rust fake's `serve`.
 */
export const serve = (responses: ReadonlyArray<Scripted>) => {
  const { http, calls } = scripted(responses);
  return {
    layer: clientLayer(http),
    calls,
    lines: () => calls.map((c) => `${c.method} ${c.path}`),
  };
};

/**
 * The client over `http`, as installation 1: with `tokens`, by default a token it has already;
 * and App 42, signing with a key generated for the run.
 */
export const clientLayer = (
  http: Layer.Layer<HttpClient.HttpClient>,
  tokens: Layer.Layer<Tokens, GitHubFailed> = Tokens.layerFixed(1, INSTALLATION_TOKEN),
) => Client.layer.pipe(Layer.provide(tokens), Layer.provide(appLayer(http)), Layer.provide(http));

export const repo = (s = "o/r"): RepoName => Option.getOrThrow(RepoName.parse(s));
