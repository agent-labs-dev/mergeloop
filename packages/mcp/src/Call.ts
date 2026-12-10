// A tool call as a call of its route: `request` and `answer` of `crates/web/src/mcp.rs`. The path
// parameters come from their arguments, and the others are the query of a GET, or the JSON body
// of anything else. The route's answer is the tool's: its text, or its refusal with its status,
// the refusal's kind and how long to wait.
import type { Tool } from "@mergeloop/api";
import * as Errors from "@mergeloop/api/errors";
import { percentEncode } from "@mergeloop/auth";
import { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { HttpClientRequest } from "effect/http";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Option from "effect/Option";
import { keysOf, stringify } from "./Json.ts";
import { args as argsOf, pathArgs, takesRepo } from "./Listing.ts";

type ApiError = Errors.ApiError;

const bad = (message: string): ApiError => new Errors.BadRequest({ message });

/** `scalar`: an argument that goes in the URL. */
const scalar = (name: string, value: unknown): Effect.Effect<string, ApiError> => {
  if (typeof value === "string") return Effect.succeed(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return Effect.succeed(JSON.stringify(value));
  }
  return Effect.fail(bad(`Bad arguments: \`${name}\` must be a string, number or boolean.`));
};

const isObject = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u);

/**
 * The route's request for a call of `tool` with `args`, as `bearer`. The workspace of a call that
 * names a repo and no workspace is `workspaceOf` the repo.
 */
export const toolRequest = (
  endpoint: HttpApiEndpoint.Top,
  tool: Tool,
  input: unknown,
  bearer: string,
  workspaceOf: (repo: RepoName) => Effect.Effect<number, ApiError>,
): Effect.Effect<HttpClientRequest.HttpClientRequest, ApiError> =>
  Effect.gen(function* () {
    if (!isObject(input)) return yield* bad("Bad arguments: not an object.");
    const args = new Map(Object.entries(input));
    const path = pathArgs(endpoint);
    const own = argsOf(endpoint, tool).slice(path.length);
    const workspaceFromRepo = takesRepo(endpoint, tool);
    const names = [...path.map((p) => p.name), ...own.filter((a) => a.required).map((a) => a.name)];
    const missing = names
      .filter((n) => !(n === "workspace" && workspaceFromRepo))
      .find((n) => !args.has(n));
    if (missing !== undefined) return yield* bad(`Bad arguments: missing field \`${missing}\`.`);
    // An `:id` route that a repo names takes the repo, or a workspace of the signed-in caller.
    if (
      workspaceFromRepo &&
      path.some((p) => p.param === "id") &&
      !args.has("workspace") &&
      !args.has("repo")
    ) {
      return yield* bad(
        "Bad arguments: pass `repo` as owner/name, or sign in to MergeLoop and pass `workspace`.",
      );
    }
    let repo: Option.Option<RepoName> = Option.none();
    if (args.has("repo")) {
      const given = args.get("repo");
      repo = typeof given === "string" ? RepoName.parse(given) : Option.none();
      if (Option.isNone(repo)) return yield* bad("`repo` must be owner/name.");
    }
    let url = endpoint.path;
    for (const p of path) {
      if (p.param === "id" && Option.isSome(repo) && !args.has("workspace")) {
        const id = yield* workspaceOf(repo.value);
        url = url.replace(":id", percentEncode(String(id)));
        continue;
      }
      if (p.param === "owner" && Option.isSome(repo)) {
        args.delete("repo");
        url = url.replace(":owner/:name", `${repo.value.owner}/${repo.value.name}`);
        continue;
      }
      const value = yield* scalar(p.name, args.get(p.name));
      args.delete(p.name);
      url = url.replace(`:${p.param}`, percentEncode(value));
    }
    const headers = { authorization: `Bearer ${bearer}` };
    if (endpoint.method === "GET") {
      const query: Array<string> = [];
      for (const k of keysOf(Object.fromEntries(args))) {
        query.push(`${k}=${percentEncode(yield* scalar(k, args.get(k)))}`);
      }
      if (query.length > 0) url = `${url}?${query.join("&")}`;
      return HttpClientRequest.get(`http://mergeloop${url}`, { headers });
    }
    const body =
      tool.body === undefined ? Object.fromEntries(args) : (args.get(tool.body.name) ?? null);
    return HttpClientRequest.make(endpoint.method as "POST")(`http://mergeloop${url}`, {
      headers,
    }).pipe(HttpClientRequest.bodyText(stringify(body), "application/json"));
  });

/** `ApiError` as a tool call meets it: a route's refusal keeps its status and text as they were. */
export type CallError =
  | { readonly _tag: "Status"; readonly status: number; readonly text: string }
  | {
      readonly _tag: "Refused";
      readonly refusal: Errors.Refusal;
      readonly status: number;
      readonly text: string;
    }
  | { readonly _tag: "Limited"; readonly secs: number; readonly text: string }
  | { readonly _tag: "Internal" };

/** An `ApiError` met before the route answered: building its request. */
export const callError = (e: ApiError): CallError => {
  if (e._tag === "Internal") return { _tag: "Internal" };
  if (e._tag === "Unavailable") return { _tag: "Limited", secs: e.retryAfterSecs, text: e.message };
  if (e.refusal !== undefined) {
    return {
      _tag: "Refused",
      refusal: e.refusal,
      status: Errors.refusalStatus(e.refusal),
      text: e.message,
    };
  }
  return { _tag: "Status", status: Errors.statusOfError(e), text: e.message };
};

/** What the route answered, as the tool reads it. */
export interface RouteAnswer {
  readonly status: number;
  readonly text: string;
  readonly refusal: Errors.Refusal | undefined;
  /** `Retry-After`, as the response has it. */
  readonly retryAfter: string | undefined;
}

/** `answer`: the route's answer as the agent reads it. Only a rate limit is a 503 with `Retry-After`. */
export const fromRoute = (answer: RouteAnswer): Effect.Effect<string, CallError> => {
  if (answer.status >= 200 && answer.status < 300) {
    return Effect.succeed(answer.text === "" ? "Done." : answer.text);
  }
  if (answer.refusal !== undefined) {
    return Effect.fail({
      _tag: "Refused",
      refusal: answer.refusal,
      status: Errors.refusalStatus(answer.refusal),
      text: answer.text,
    });
  }
  const secs = answer.status === 503 ? answer.retryAfter?.trim() : undefined;
  if (secs !== undefined && /^[0-9]+$/.test(secs)) {
    return Effect.fail({ _tag: "Limited", secs: Number(secs), text: answer.text });
  }
  return Effect.fail({ _tag: "Status", status: answer.status, text: answer.text });
};

/** A tool's result: the route's answer, or its refusal, for the agent to read. */
export const result = (outcome: Option.Option<CallError>, text: string): unknown => {
  if (Option.isNone(outcome)) {
    return { content: [{ type: "text", text }], isError: false };
  }
  const e = outcome.value;
  // What a client acts on rides in `_meta`: the route's status, the refusal's kind, and how many
  // seconds until asking again may work.
  const [meta, shown]: [Record<string, unknown>, string] =
    e._tag === "Internal"
      ? [{ status: 500 }, "Internal error."]
      : e._tag === "Limited"
        ? [{ status: 503, retry_after: Math.max(1, e.secs) }, e.text]
        : e._tag === "Refused"
          ? [{ status: e.status, refusal: e.refusal }, e.text]
          : [{ status: e.status }, e.text];
  return { content: [{ type: "text", text: shown }], isError: true, _meta: meta };
};
