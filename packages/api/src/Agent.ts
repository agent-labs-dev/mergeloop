// Each route's agent side, on the route itself: the MCP tool that calls it, or why no agent does.
// `ROUTES` of `crates/web/src/routes.rs`, as an annotation of the `HttpApi`'s endpoints, so the
// API is the one table. An endpoint gets its annotation only from `tool` or `exempt`, and a group
// takes only endpoints that have one (`group`): a route that says neither does not compile.
//
// A tool's arguments are the route's path parameters, as `PATH_ARGS` names them, and the fields
// of its query (a GET) or its JSON body (anything else): their names, types and which are
// required come from the endpoint's schemas, and only their descriptions are written here. A
// route that takes its body whole names that one argument instead (`body`).

import type { NonEmptyReadonlyArray } from "effect/Array";
import * as Context from "effect/Context";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Option from "effect/Option";

/** What a tool does: shown to MCP clients as `readOnlyHint` and `destructiveHint`. */
export type ToolEffect =
  | "reads"
  | "writes"
  /** Undoes something the user set up, as removing a key does. */
  | "destroys";

/** A route's whole JSON body as one argument. */
export interface BodyArg {
  readonly name: string;
  readonly description: string;
}

export interface Tool {
  readonly _tag: "Tool";
  readonly name: string;
  readonly description: string;
  readonly effect: ToolEffect;
  /** Each query or body field's description, by its name. */
  readonly args: { readonly [name: string]: string };
  /** The argument that is the whole body, for a route that takes its body whole. */
  readonly body: BodyArg | undefined;
  /**
   * Fields the route reads that its tool does not offer, as the stats routes read all of
   * `HistoryQuery`: no argument of the tool, though the route still refuses a bad one.
   */
  readonly unlisted: ReadonlyArray<string>;
}

export interface Exempt {
  readonly _tag: "Exempt";
  /** Why no agent calls it. */
  readonly reason: string;
}

export type Agent = Tool | Exempt;

/**
 * The annotation: a route's `Agent`. Not exported, and keyed by a string a forger could repeat,
 * so `agentOf` trusts only the values `tool` and `exempt` made (`MADE`): any other reads as none.
 */
class AgentAnnotation extends Context.Service<AgentAnnotation, Agent>()("@mergeloop/api/Agent") {}

const MADE = new WeakSet<Agent>();

/** A path parameter, the argument it is, and the argument's description. `{owner}/{name}` is one argument: `repo`. */
export interface PathArg {
  readonly param: string;
  readonly name: string;
  readonly description: string;
}

/** `PATH_ARGS` of `routes.rs`, in its order. */
export const PATH_ARGS: ReadonlyArray<PathArg> = [
  {
    param: "id",
    name: "workspace",
    description:
      "The workspace: the installation ID that `get_session` lists. A tool with a `repo` finds it from the repo without one.",
  },
  { param: "owner", name: "repo", description: "The repo, as `owner/name`." },
  { param: "number", name: "number", description: "The PR's number." },
  {
    param: "provider",
    name: "provider",
    description: "The model provider, as `get_settings` lists them.",
  },
  { param: "login", name: "login", description: "The GitHub login the seat is for." },
  {
    param: "build",
    name: "build",
    description: "The build, as `claim_build` or `list_builds` gives it.",
  },
];

declare const RoutedId: unique symbol;

/** An endpoint that says what agents do with it: the only kind `group` takes. */
export type Routed<E> = E & { readonly [RoutedId]: true };

type FieldsOf<S> = [S] extends [never]
  ? never
  : S extends { readonly Type: infer T }
    ? T extends object
      ? Extract<keyof T, string>
      : never
    : never;

/** The names of a route's own arguments: its query's fields for a GET, else its body's. */
export type ArgNames<E> =
  E extends HttpApiEndpoint.HttpApiEndpoint<
    infer _Id,
    infer Method,
    infer _Path,
    infer _Params,
    infer Query,
    infer Payload,
    infer _Headers,
    infer _Success,
    infer _Error,
    infer _M,
    infer _MS
  >
    ? Method extends "GET"
      ? FieldsOf<Query>
      : FieldsOf<Payload>
    : never;

interface ToolBase {
  readonly name: string;
  readonly effect: ToolEffect;
  readonly description: string;
}

/** A tool: every argument of the route described, by name, but the fields in `unlisted`. */
export type ToolSpec<Args extends string, Unlisted extends string = never> = ToolBase & {
  readonly unlisted?: ReadonlyArray<Unlisted>;
} & ([Exclude<Args, Unlisted>] extends [never]
    ? { readonly args?: { readonly [name: string]: never } }
    : { readonly args: { readonly [K in Exclude<Args, Unlisted>]: string } });

/** A tool whose route takes its body whole, as one argument. */
export interface BodyToolSpec extends ToolBase {
  readonly body: BodyArg;
}

const annotate = <E extends HttpApiEndpoint.Constraint>(endpoint: E, agent: Agent): Routed<E> => {
  MADE.add(agent);
  return (endpoint as unknown as HttpApiEndpoint.Top).annotate(
    AgentAnnotation,
    agent,
  ) as unknown as Routed<E>;
};

/** The route is the MCP tool `spec.name`. */
export const tool = <E extends HttpApiEndpoint.Constraint, const U extends ArgNames<E> = never>(
  endpoint: E,
  spec: ToolSpec<ArgNames<E>, U> | BodyToolSpec,
): Routed<E> =>
  annotate(endpoint, {
    _tag: "Tool",
    name: spec.name,
    description: spec.description,
    effect: spec.effect,
    args: "args" in spec && spec.args !== undefined ? spec.args : {},
    body: "body" in spec ? spec.body : undefined,
    unlisted: "unlisted" in spec && spec.unlisted !== undefined ? spec.unlisted : [],
  });

/** No agent calls the route, for `reason`. */
export const exempt = <E extends HttpApiEndpoint.Constraint>(
  endpoint: E,
  reason: string,
): Routed<E> => annotate(endpoint, { _tag: "Exempt", reason });

/** A group of routes that each say what agents do with them. */
export const group = <
  const Id extends string,
  const Endpoints extends NonEmptyReadonlyArray<Routed<HttpApiEndpoint.Constraint>>,
>(
  id: Id,
  ...endpoints: Endpoints
) => HttpApiGroup.make(id).add(...endpoints);

/**
 * An endpoint's agent side: `None` for one added outside `group`, or annotated by any hand but
 * `tool` and `exempt`, which the tests refuse.
 */
export const agentOf = (endpoint: HttpApiEndpoint.Top): Option.Option<Agent> =>
  Option.filter(Context.getOption(endpoint.annotations, AgentAnnotation), (a) => MADE.has(a));

/** One row of the table: a route and what agents do with it. */
export interface Route {
  readonly group: string;
  readonly endpoint: HttpApiEndpoint.Top;
  readonly agent: Option.Option<Agent>;
}

/** Every route of `api`, in its order: its groups', each in the order it adds them. */
export const routesOf = (api: { readonly groups: object }): ReadonlyArray<Route> =>
  Object.values(api.groups as Record<string, HttpApiGroup.Top>).flatMap((g) =>
    Object.values(g.endpoints).map((endpoint) => ({
      group: g.identifier,
      endpoint,
      agent: agentOf(endpoint),
    })),
  );

/** The tools of `api`, in its order, with their routes. */
export const toolsOf = (api: {
  readonly groups: object;
}): ReadonlyArray<{ readonly endpoint: HttpApiEndpoint.Top; readonly tool: Tool }> =>
  routesOf(api).flatMap(({ endpoint, agent }) =>
    Option.isSome(agent) && agent.value._tag === "Tool" ? [{ endpoint, tool: agent.value }] : [],
  );
