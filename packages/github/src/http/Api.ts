// REST and GraphQL as one installation: `request`, `rest`, `graphql`, `graphql_missing_ok` and
// `all_pages` of `crates/github/src/app.rs` and `checks.rs`. Every read and write is built on it.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, type HttpClientError, type HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";
import { type Token, Tokens } from "../auth/Tokens.ts";
import { type GitHubError, GitHubFailed, GitHubNotFound } from "../errors.ts";
import * as J from "../wire/json.ts";
import * as Allowance from "./Allowance.ts";
import { MAX_REST_PAGES } from "./paging.ts";
import {
  githubRequest,
  type Heard,
  isSuccess,
  jsonOf,
  type Method,
  type Sent,
  sendStream,
  sendText,
} from "./transport.ts";

/** The most a page of a REST list holds. */
export const PER_PAGE = 100;

/** A response whose status the caller branches on. */
export interface Response {
  readonly status: number;
  readonly body: J.Json;
}

/** The error of a non-2xx answer to a call that needs a 2xx: a 404 is not found. */
export const statusError = (what: string, res: Response): GitHubError =>
  res.status === 404
    ? new GitHubNotFound({ what })
    : new GitHubFailed({ reason: `${what}: ${res.status} ${J.show(res.body)}` });

/** A call's own choice of retries; by default all but a POST is retried. */
export interface CallOptions {
  /** See `SendOptions.retries`: true only when repeating the request is harmless. */
  readonly retries?: boolean;
}

export class Api extends Context.Service<
  Api,
  {
    readonly installationId: number;
    /** A REST call whose status the caller reads. Only a rate limit or a transport failure fails it. */
    readonly request: (
      method: Method,
      path: string,
      body?: J.Json,
      options?: CallOptions,
    ) => Effect.Effect<Response, GitHubError>;
    /** A REST call that must answer 2xx: 404 is `GitHubNotFound`, another status `GitHubFailed`. */
    readonly rest: (
      method: Method,
      path: string,
      body?: J.Json,
      options?: CallOptions,
    ) => Effect.Effect<J.Json, GitHubError>;
    /**
     * A GET whose 2xx body `consume` reads as it streams. Another status comes back with its
     * body as text.
     */
    readonly stream: <A>(
      path: string,
      consume: (
        body: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>,
      ) => Effect.Effect<A, HttpClientError.HttpClientError>,
    ) => Effect.Effect<Sent<{ readonly ok: A } | { readonly text: string }>, GitHubError>;
    /** A GraphQL query's `data`: any error in the answer fails it. Retried: a read. */
    readonly graphql: (
      name: string,
      query: string,
      variables: J.Json,
    ) => Effect.Effect<J.Json, GitHubError>;
    /**
     * A GraphQL query whose answer may lack what does not exist: `NOT_FOUND` errors beside the
     * data are let through. Any other error fails it.
     */
    readonly graphqlMissingOk: (
      name: string,
      query: string,
      variables: J.Json,
    ) => Effect.Effect<J.Json, GitHubError>;
    /**
     * Every item of the list under `key`, page by page, 100 a page, until a short page or
     * `total_count` items, which every such list of GitHub's carries: one missing fails the call.
     * At most `MAX_REST_PAGES` pages; a list longer fails. `path` has its query started: `?` at
     * its end, or a parameter.
     */
    readonly allPages: (path: string, key: string) => Effect.Effect<Array<J.Json>, GitHubError>;
  }
>()("@mergeloop/github/Api") {
  static readonly layer: Layer.Layer<Api, never, HttpClient.HttpClient | Tokens> = Layer.effect(
    Api,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const tokens = yield* Tokens;

      /**
       * Sends with the installation's token. A 401 to a request that carried the token, every
       * hop of it, means GitHub no longer takes that token, as after a revocation or a key
       * rotation: it is forgotten, and the request sent once more with a fresh one, which a
       * request GitHub refused unread allows. A second 401 is the answer, and that token is
       * forgotten too. A 401 to a request that no longer carried it, after a hop off the API host,
       * says nothing of the token. Differs on purpose:
       * the Rust keeps sending the dead token until it expires.
       */
      const withToken = <B>(
        pool: Allowance.Pool,
        send: (
          build: Effect.Effect<HttpClientRequest.HttpClientRequest, GitHubError>,
          heard: (answer: Heard) => void,
        ) => Effect.Effect<Sent<B>, GitHubError>,
        make: (t: Token) => HttpClientRequest.HttpClientRequest,
      ) =>
        Effect.gen(function* () {
          yield* Allowance.floor(tokens.installationId, pool);
          let used: Token | undefined;
          const build = Effect.map(tokens.token, (t) => {
            used = t;
            return make(t);
          });
          const refused = (sent: Sent<B>) => sent.status === 401 && sent.carriedToken;
          // What GitHub says of the installation's allowance, from every answer to its token that
          // took it, as each arrives: a limit or a retried one too. A refused token is answered
          // as no installation's, its allowance not this.
          const heard = (answer: Heard) => {
            if (answer.carriedToken && answer.status !== 401)
              Allowance.record(tokens.installationId, answer.headers);
          };
          const sent = yield* send(build, heard);
          if (!refused(sent) || used === undefined) return sent;
          yield* tokens.invalidate(used);
          const again = yield* send(build, heard);
          if (refused(again) && used !== undefined) yield* tokens.invalidate(used);
          return again;
        });

      const request = (method: Method, path: string, body?: J.Json, options?: CallOptions) => {
        const what = `${method} ${path}`;
        const retries = options?.retries ?? method !== "POST";
        return withToken(
          "core",
          (build, heard) => sendText(client, what, build, { retries, heard }),
          (t) => githubRequest(method, path, t, body),
        ).pipe(
          Effect.flatMap((sent) => jsonOf(what, sent)),
          Effect.map(({ status, body: json }) => ({ status, body: json })),
        );
      };

      const rest = (method: Method, path: string, body?: J.Json, options?: CallOptions) =>
        Effect.flatMap(request(method, path, body, options), (res) =>
          isSuccess(res.status)
            ? Effect.succeed(res.body)
            : Effect.fail(statusError(`${method} ${path}`, res)),
        );

      const graphqlWith =
        (missingOk: boolean) => (name: string, query: string, variables: J.Json) =>
          Effect.flatMap(
            withToken(
              "graphql",
              (build, heard) => sendText(client, "POST /graphql", build, { retries: true, heard }),
              (t) => githubRequest("POST", "/graphql", t, graphqlBody(query, variables)),
            ),
            (sent) => graphqlData(name, missingOk, sent.status, sent.body),
          );

      const allPages = (path: string, key: string) =>
        Effect.gen(function* () {
          const all: Array<J.Json> = [];
          for (let page = 1; ; page++) {
            const sep = path.endsWith("?") ? "" : "&";
            const url = `${path}${sep}per_page=${PER_PAGE}&page=${page}`;
            const res = yield* rest("GET", url);
            const items = J.arr(J.at(res, key)) ?? [];
            all.push(...items);
            const total = J.u64(J.at(res, "total_count"));
            if (total === undefined) {
              return yield* new GitHubFailed({ reason: `GET ${url}: no \`total_count\`` });
            }
            if (items.length < PER_PAGE || all.length >= total) return all;
            if (page >= MAX_REST_PAGES) {
              return yield* new GitHubFailed({
                reason: `GET ${path}: more than ${MAX_REST_PAGES} pages of ${key}`,
              });
            }
          }
        });

      return Api.of({
        installationId: tokens.installationId,
        request,
        rest,
        stream: (path, consume) =>
          withToken(
            "core",
            (build, heard) => sendStream(client, `GET ${path}`, build, consume, heard),
            (t) => githubRequest("GET", path, t),
          ),
        graphql: graphqlWith(false),
        graphqlMissingOk: graphqlWith(true),
        allPages,
      });
    }),
  );
}

/**
 * The request body of a query. A query asks for its own cost too, so the log shows what spends
 * the rate limit; a mutation cannot ask. Exactly the Rust's, double space included.
 */
export const graphqlBody = (query: string, variables: J.Json): J.Json => {
  const i = query.indexOf("{");
  const asked =
    i >= 0 && !query.trimStart().startsWith("mutation")
      ? `${query.slice(0, i + 1)} rateLimit { cost remaining resetAt } ${query.slice(i + 1)}`
      : query;
  return { query: asked, variables };
};

/**
 * The `data` of a GraphQL answer, its cost logged and taken out. Errors that are all `NOT_FOUND`
 * fail as `GitHubNotFound`, unless `missingOk` lets them through beside the data.
 */
export const graphqlData = (
  name: string,
  missingOk: boolean,
  status: number,
  text: string,
): Effect.Effect<J.Json, GitHubError> =>
  Effect.gen(function* () {
    if (!isSuccess(status)) {
      return yield* new GitHubFailed({ reason: `GraphQL ${name}: ${status} ${text}` });
    }
    let res: J.Json;
    try {
      res = J.parseJson(text);
    } catch (e) {
      return yield* new GitHubFailed({
        reason: `GraphQL ${name}: ${e instanceof J.WireError ? e.message : String(e)}`,
      });
    }
    const data = J.at(res, "data");
    const errors = J.at(res, "errors");
    const listed = J.arr(errors);
    const allNotFound = listed?.every((e) => J.at(e, "type") === "NOT_FOUND") ?? false;
    // What the call names is not there: the error names it, as `Could not resolve to a
    // PullRequest with the number of 7.`
    const failed = () =>
      allNotFound && (listed?.length ?? 0) > 0
        ? new GitHubNotFound({ what: `GraphQL ${name}: ${J.show(errors)}` })
        : new GitHubFailed({ reason: `GraphQL ${name}: ${J.show(errors)}` });
    if (missingOk && data === null) return yield* failed();
    // `res.get("errors")`: present, even as `null`.
    const hasErrors = Object.hasOwn(J.obj(res) ?? {}, "errors");
    // GitHub nulls a timeline item whose non-null field it cannot fill and says so here; the
    // PR's reader takes that item for one it cannot tell, and the rest of the answer stands.
    const onlyInLabelEvents =
      listed !== undefined &&
      listed.length > 0 &&
      listed.every((e) => (J.arr(J.at(e, "path")) ?? []).includes("labelEvents"));
    if (hasErrors && !(missingOk && allNotFound) && !onlyInLabelEvents) return yield* failed();
    const fields = J.obj(data);
    if (fields !== undefined && Object.hasOwn(fields, "rateLimit")) {
      const { rateLimit, ...rest } = fields;
      yield* Effect.logInfo("GraphQL cost").pipe(
        Effect.annotateLogs({
          query: name,
          cost: J.u64(J.at(rateLimit, "cost")) ?? null,
          remaining: J.u64(J.at(rateLimit, "remaining")) ?? null,
          resetAt: J.str(J.at(rateLimit, "resetAt")) ?? null,
        }),
      );
      return rest;
    }
    return data;
  });
