// The table's invariants, each a walk over the whole of `RoutesApi`, and the table against
// `ROUTES` of `crates/web/src/routes.rs`, read from its source (`rust.ts`):
//
// 1. Every route says what agents do with it: a tool, or the reason none calls it.
// 2. No `/api/w/` route is exempt: the dashboard's workspace calls are an agent's too.
// 3. Tool names are unique, and so are each tool's arguments, its path's and its own.
// 4. A body argument stands alone, on a route with a body.
// 5. Every argument the route takes has a description, and nothing else does.
// 6. The routes are `ROUTES`' routes, in its order: method, path, and the tool or the reason,
//    name, effect, description and each argument's description byte for byte.
// 7. The README lists the tools between its `<!-- tools` markers, in the table's order.
import { describe, expect, it } from "@effect/vitest";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { PATH_ARGS, routesOf, type Tool, tool, toolsOf } from "../src/Agent.ts";
import { RoutesApi } from "../src/Routes.ts";
import { axumPath, ROUTES, PATH_ARGS as RUST_PATH_ARGS, read, readmeTools } from "./rust.ts";

const ROWS = routesOf(RoutesApi);

const paramsOf = (path: string) =>
  path
    .split("/")
    .flatMap((s) => (s.startsWith(":") ? [s.slice(1)] : []))
    .filter((p) => p !== "name");

/** The names of a route's own arguments, from its schema: its query for a GET, else its body. */
const ownFields = (endpoint: HttpApiEndpoint.Top): ReadonlyArray<string> => {
  const schema =
    endpoint.method === "GET"
      ? endpoint.query?.ast
      : [...endpoint.payload.values()][0]?.schemas[0]?.ast;
  if (schema === undefined) return [];
  const ast = SchemaAST.toType(schema);
  return SchemaAST.isObjects(ast) ? ast.propertySignatures.map((p) => String(p.name)) : [];
};

const argNames = (endpoint: HttpApiEndpoint.Top, t: Tool): ReadonlyArray<string> => [
  ...paramsOf(endpoint.path).map((p) => PATH_ARGS.find((a) => a.param === p)?.name ?? `?${p}`),
  ...(t.body === undefined ? ownFields(endpoint) : [t.body.name]),
];

describe("the table", () => {
  it("everyRouteIsAToolOrSaysWhyNot", () => {
    expect(ROWS.length).toBeGreaterThan(0);
    for (const row of ROWS) {
      const where = `${row.endpoint.method} ${row.endpoint.path}`;
      expect(Option.isSome(row.agent), where).toBe(true);
      if (Option.isSome(row.agent) && row.agent.value._tag === "Exempt") {
        expect(row.agent.value.reason.length, where).toBeGreaterThan(0);
      }
    }
  });

  it("aRouteAddedWithoutItsAgentSideIsFound", () => {
    // The type refuses it in `group`; a group made around it is still walked.
    const stray = HttpApiGroup.make("stray").add(HttpApiEndpoint.get("x", "/api/w/:id/x"));
    const rows = routesOf({ groups: { ...RoutesApi.groups, stray } });
    expect(rows.filter((r) => Option.isNone(r.agent)).map((r) => r.endpoint.path)).toEqual([
      "/api/w/:id/x",
    ]);
  });

  it("noWorkspaceRouteIsExempt", () => {
    for (const row of ROWS) {
      if (row.endpoint.path.startsWith("/api/w/")) {
        expect(Option.getOrUndefined(row.agent)?._tag, row.endpoint.path).toBe("Tool");
      }
    }
  });

  it("eachToolHasItsOwnNameAndItsOwnArguments", () => {
    const tools = toolsOf(RoutesApi);
    const names = tools.map((t) => t.tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const { endpoint, tool: t } of tools) {
      const args = argNames(endpoint, t);
      expect(new Set(args).size, t.name).toBe(args.length);
      expect(
        args.filter((a) => a.startsWith("?")),
        t.name,
      ).toEqual([]);
    }
  });

  it("aBodyArgumentStandsAloneOnARouteWithABody", () => {
    for (const { endpoint, tool: t } of toolsOf(RoutesApi)) {
      if (t.body === undefined) continue;
      expect(endpoint.method, t.name).not.toBe("GET");
      expect(endpoint.payload.size, t.name).toBe(1);
      expect(Object.keys(t.args), t.name).toEqual([]);
    }
  });

  it("everyArgumentTheRouteTakesIsDescribedAndNoOther", () => {
    for (const { endpoint, tool: t } of toolsOf(RoutesApi)) {
      if (t.body !== undefined) continue;
      expect([...Object.keys(t.args)].sort(), t.name).toEqual([...ownFields(endpoint)].sort());
    }
  });

  it("aToolDescribesTheArgumentsItsRouteTakes", () => {
    // `tool` keeps what it is given: the walk above is what catches a stale description.
    const t = tool(HttpApiEndpoint.get("x", "/x", { query: { a: Schema.String } }), {
      name: "x",
      effect: "reads",
      description: "d",
      args: { a: "the a" },
    });
    const row = routesOf({ groups: { g: HttpApiGroup.make("g").add(t) } })[0];
    expect(row?.agent).toEqual(
      Option.some({
        _tag: "Tool",
        name: "x",
        description: "d",
        effect: "reads",
        args: { a: "the a" },
        body: undefined,
      }),
    );
  });
});

describe("the table is ROUTES", () => {
  it("theRustTableIsReadWhole", () => {
    // Every `route!` of `routes.rs`, and every tool: a parse that dropped one would pass below.
    const source = read("crates/web/src/routes.rs");
    const table = source.slice(source.indexOf("static ROUTES"), source.indexOf("fn router"));
    expect(ROUTES.length).toBe(table.match(/route!\(/g)?.length);
    expect(ROUTES.filter((r) => r.agent._tag === "Tool").length).toBe(
      table.match(/tool!\(/g)?.length,
    );
  });

  it("sameRoutesInTheSameOrder", () => {
    expect(ROWS.map((r) => `${r.endpoint.method} ${axumPath(r.endpoint.path)}`)).toEqual(
      ROUTES.map((r) => `${r.method} ${r.path}`),
    );
  });

  it("eachRouteSaysWhatTheRustSaysByteForByte", () => {
    ROWS.forEach((row, i) => {
      const rust = ROUTES[i];
      const agent = Option.getOrThrow(row.agent);
      const where = `${row.endpoint.method} ${row.endpoint.path}`;
      if (rust === undefined) throw new Error(`no Rust route for ${where}`);
      if (rust.agent._tag === "Exempt") {
        expect(agent, where).toEqual({ _tag: "Exempt", reason: rust.agent.reason });
        return;
      }
      if (agent._tag !== "Tool") throw new Error(`${where} is exempt; the Rust's is a tool`);
      expect(agent.name, where).toBe(rust.agent.name);
      expect(agent.effect, where).toBe(rust.agent.effect.toLowerCase());
      expect(agent.description, where).toBe(rust.agent.description);
      const body = rust.agent.args.find((a) => a.ty.kind === "Body");
      if (body !== undefined) {
        expect(agent.body, where).toEqual({ name: body.name, description: body.description });
        expect(agent.args, where).toEqual({});
      } else {
        expect(agent.body, where).toBeUndefined();
        expect(agent.args, where).toEqual(
          Object.fromEntries(rust.agent.args.map((a) => [a.name, a.description])),
        );
      }
    });
  });

  it("pathArgumentsAreTheRustsByteForByte", () => {
    expect(PATH_ARGS.map((a) => [a.param, a.name, a.description])).toEqual(
      RUST_PATH_ARGS.map((a) => [a.param, a.name, a.description]),
    );
  });

  it("theReadmeListsTheToolsInTheTablesOrder", () => {
    expect(readmeTools()).toEqual(toolsOf(RoutesApi).map((t) => t.tool.name));
  });
});
