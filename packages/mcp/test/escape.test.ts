// A tool call reaches its own route and no other. `Dispatch` runs the tool's endpoint by identity,
// handing it the arguments already separated, so no argument is parsed as a URL or matched by a
// router. The property, over every tool, every argument position and seeded hostile values:
//
//   either the tool's own handler runs, once, with exactly the value given where its route reads
//   it (the path parameter, the query, the body), or the call is a tool error and no handler ran.
//   Never another route's handler.
//
// And the review's escapes, each a named case; and a route `Dispatch` cannot find is a tool error
// with the 404 the Rust's `oneshot` answers, never a defect.
import { describe, expect, it } from "@effect/vitest";
import { OutOfRange, toolsOf } from "@mergeloop/api";
import { RoutesApi } from "@mergeloop/api/routes";
import { RepoName } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ROUTES, type RustRoute, rustListing } from "../../api/test/rust.ts";
import { Dispatch } from "../src/Server.ts";
import { app, type Spied, session, toolCall } from "./support.ts";

const TOOLS = toolsOf(RoutesApi);

const GROUPS = Object.values(RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>);
const groupOf = (e: HttpApiEndpoint.Top) =>
  GROUPS.find((g) => Object.values(g.endpoints).includes(e))?.identifier;

const rustOf = (e: HttpApiEndpoint.Top): RustRoute =>
  ROUTES.find(
    (r) => r.method === e.method && r.path === e.path.replace(/:(\w+)/g, "{$1}"),
  ) as RustRoute;

/** The Rust's listing of a tool: its arguments, their JSON types, the required ones. */
const schemaOf = (e: HttpApiEndpoint.Top) =>
  (
    rustListing(rustOf(e)) as {
      readonly inputSchema: {
        readonly properties: Record<string, { readonly type: string; readonly enum?: string[] }>;
        readonly required: ReadonlyArray<string>;
      };
    }
  ).inputSchema;

const BODIES: Record<string, unknown> = {
  propose_repo_config: {
    label: "l",
    batch_size: 1,
    provider: "anthropic",
    model: "m",
    effort: "e",
    verify: [],
    fix_ci: true,
    fix_ci_attempts: 1,
    branches: [],
    up_to_date_paths: [],
  },
  set_repo_defaults: {
    label: "l",
    batch_size: 1,
    provider: "anthropic",
    model: "m",
    effort: "e",
    fix_ci: true,
    fix_ci_attempts: 1,
  },
  set_review_settings: { enabled: true, bars: [] },
};

/** A call every argument of which is a plain, valid value. */
const baseline = (e: HttpApiEndpoint.Top, name: string): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(schemaOf(e).properties).map(([k, p]) => [
      k,
      k === "workspace"
        ? 1
        : k === "repo"
          ? "o/r"
          : p.enum !== undefined
            ? p.enum[0]
            : p.type === "integer"
              ? k === "days"
                ? 7
                : 3
              : p.type === "boolean"
                ? true
                : p.type === "object"
                  ? BODIES[name]
                  : "plain",
    ]),
  );

/** The review's hostile values, and more: every way a string has been read as a URL. */
const HOSTILE: ReadonlyArray<string> = [
  "..",
  ".",
  "../..",
  "..\\..",
  "/",
  "\\",
  "//x",
  "a/b",
  "a\\b",
  "%2F",
  "%2f..%2F",
  "%2e%2e",
  "%",
  "%00",
  "\u0000",
  "?",
  "?x=1",
  "#",
  "#frag",
  "&",
  "a&repo=evil/repo&b",
  "=",
  "k=v",
  "\r\nX-Injected: 1",
  "\n",
  "\t",
  "$&",
  "$'",
  "$`",
  "$$",
  "$1",
  "$<a>",
  "",
  " ",
  "x".repeat(10_000),
  "é漢字🙂‮",
  "..\\..\\..\\..\\webhooks/github#",
  "../../../../mcp",
  "@",
  "0",
  "+7",
  "007",
  "9007199254740993",
  "18446744073709551615",
  "18446744073709551616",
  "-1",
  "-9007199254740993",
  ":id",
  "{owner}",
];

/** A seeded PRNG (mulberry32): the same values on every run. */
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const ALPHABET = [..."./\\%?#&=:;@$'`\"{}[]<>|^~ \r\n\t\u0000aZ09-_é🙂", "%2F", "%2e", "..", "$&"];

/** `n` seeded strings of the alphabet's pieces, up to 24 long. */
const seeded = (seed: number, n: number): ReadonlyArray<string> => {
  const next = prng(seed);
  return Array.from({ length: n }, () =>
    Array.from(
      { length: 1 + Math.floor(next() * 24) },
      () => ALPHABET[Math.floor(next() * ALPHABET.length)],
    ).join(""),
  );
};

/** Each hostile value as each argument type takes a string: it, and as JSON when not a string. */
const VALUES = [...HOSTILE, ...seeded(20261209, 40)];

const PATH_PARAM: Record<string, string> = {
  workspace: "id",
  number: "number",
  provider: "provider",
  login: "login",
  build: "build",
};

/** `u64::from_str`'s numbers, as the route decodes them. */
/** A number as the route carries it: past the safe integers, `OutOfRange` with its digits. */
const carried = (s: string, n: bigint): number | OutOfRange => {
  const max = 2n ** 53n - 1n;
  return n > max || n < -max ? new OutOfRange({ digits: s }) : Number(n);
};

const asU64 = (s: string): number | OutOfRange | undefined =>
  /^\+?[0-9]+$/.test(s) && BigInt(s) <= 18_446_744_073_709_551_615n
    ? carried(s, BigInt(s))
    : undefined;

/** `i64::from_str`'s numbers, as the route decodes them: `before` is the one `i64`. */
const asI64 = (s: string): number | OutOfRange | undefined => {
  if (!/^[+-]?[0-9]+$/.test(s)) return undefined;
  const n = BigInt(s);
  if (n > 9_223_372_036_854_775_807n || n < -9_223_372_036_854_775_808n) return undefined;
  return carried(s, n);
};

/** Where the route read `name`, if its own handler ran: the property's other half. */
const check = (
  e: HttpApiEndpoint.Top,
  tool: { readonly name: string; readonly body: unknown },
  name: string,
  value: string,
  call: Spied,
) => {
  const where = `${tool.name}.${name} = ${JSON.stringify(value).slice(0, 60)}`;
  expect(call.group, where).toBe(groupOf(e));
  expect(call.endpoint, where).toBe(e.identifier);
  const params = call.params as Record<string, unknown>;
  if (name === "repo" && e.path.includes(":owner")) {
    const repo = Option.getOrThrow(RepoName.parse(value));
    expect([params.owner, params.name], where).toEqual([repo.owner, repo.name]);
    return;
  }
  const param = PATH_PARAM[name];
  if (param !== undefined && e.path.includes(`:${param}`)) {
    const p = params[param];
    expect(p, where).toEqual(typeof p === "string" ? value : asU64(value));
    return;
  }
  if (e.method === "GET") {
    expect((call.rawQuery as Record<string, unknown>)[name], where).toBe(value);
    const decoded = (call.query as Record<string, unknown>)[name];
    const number = name === "before" ? asI64(value) : asU64(value);
    expect(decoded, where).toEqual(typeof decoded === "string" ? value : number);
    // No other key was read into the query: the value is one value.
    expect(Object.keys(call.rawQuery as object).sort(), where).toEqual(
      Object.keys(call.query as object).sort(),
    );
    return;
  }
  expect((JSON.parse(call.rawBody) as Record<string, unknown>)[name], where).toBe(value);
};

describe("a tool call reaches its own route and no other", () => {
  it.effect(
    "forEveryToolEveryArgumentAndEveryHostileValue",
    () => {
      const a = app();
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          let reached = 0;
          let refused = 0;
          for (const { endpoint, tool } of TOOLS) {
            for (const name of Object.keys(schemaOf(endpoint).properties)) {
              for (const value of VALUES) {
                a.calls.length = 0;
                const args = { ...baseline(endpoint, tool.name), [name]: value };
                const res = yield* a.fetch(toolCall(tool.name, args));
                const result = JSON.parse(res.text).result;
                const where = `${tool.name}.${name} = ${JSON.stringify(value).slice(0, 60)}`;
                expect(res.status, where).toBe(200);
                expect(a.calls.length, where).toBeLessThanOrEqual(1);
                const call = a.calls[0];
                if (call === undefined) {
                  expect(result.isError, where).toBe(true);
                  refused++;
                } else {
                  expect(result.isError, where).toBe(false);
                  check(endpoint, tool, name, value, call);
                  reached++;
                }
              }
            }
          }
          // Both halves of the property occur, many times.
          expect(reached).toBeGreaterThan(1000);
          expect(refused).toBeGreaterThan(1000);
        }),
      );
    },
    600_000,
  );
});

describe("the review's escapes", () => {
  /** `name`'s call with `args` reaches `tool`'s own route with `expected`, or is refused. */
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly tool: string;
    readonly args: Record<string, unknown>;
    readonly reaches: Record<string, unknown> | "refused";
  }> = [
    {
      name: "toGitHubsWebhook",
      tool: "update_repo_skill",
      args: { workspace: 1, repo: "..\\..\\..\\..\\webhooks/github#" },
      reaches: { id: 1, owner: "..\\..\\..\\..\\webhooks", name: "github#" },
    },
    {
      name: "toTheOAuthRegistration",
      tool: "update_repo_skill",
      args: { workspace: 1, repo: "..\\..\\..\\..\\oauth/register#" },
      reaches: { id: 1, owner: "..\\..\\..\\..\\oauth", name: "register#" },
    },
    {
      name: "toTheSetupUnlock",
      tool: "update_repo",
      args: { workspace: 1, repo: "..\\..\\..\\..\\api\\setup/unlock#" },
      reaches: { id: 1, owner: "..\\..\\..\\..\\api\\setup", name: "unlock#" },
    },
    {
      name: "toTheHealthProbe",
      tool: "get_repo_skill",
      args: { workspace: 1, repo: "..\\..\\..\\..\\api/health#" },
      reaches: { id: 1, owner: "..\\..\\..\\..\\api", name: "health#" },
    },
    {
      name: "toTheVersionedApi",
      tool: "get_repo_config",
      args: { workspace: 1, repo: "..\\..\\..\\..\\api\\v1\\repos\\o/r#" },
      reaches: { id: 1, owner: "..\\..\\..\\..\\api\\v1\\repos\\o", name: "r#" },
    },
    {
      name: "toTheMcpServer",
      tool: "update_repo_skill",
      args: { workspace: 1, repo: "..\\..\\..\\..\\..\\mcp/x#" },
      reaches: { id: 1, owner: "..\\..\\..\\..\\..\\mcp", name: "x#" },
    },
    {
      name: "toAnotherWorkspacesSettings",
      tool: "get_repo_config",
      args: { workspace: 1, repo: "..\\..\\..\\2\\settings/x#" },
      reaches: { id: 1, owner: "..\\..\\..\\2\\settings", name: "x#" },
    },
    {
      name: "aDequeueToFreeingASeat",
      tool: "dequeue_pull",
      args: { workspace: 1, repo: "..\\..\\..\\999\\billing\\seats/victim#", number: 1 },
      reaches: { id: 1, owner: "..\\..\\..\\999\\billing\\seats", name: "victim#", number: 1 },
    },
    {
      name: "aDotSegmentClimbsNoMore",
      tool: "free_seat",
      args: { workspace: 1, login: ".." },
      reaches: { id: 1, login: ".." },
    },
    {
      name: "aReplacementPatternIsText",
      tool: "set_api_key",
      args: { workspace: 1, provider: "$&$'$`$$", value: "k" },
      reaches: { id: 1, provider: "$&$'$`$$" },
    },
    {
      name: "anEmptyPathArgumentIsTheHandlersToAnswer",
      tool: "free_seat",
      args: { workspace: 1, login: "" },
      reaches: { id: 1, login: "" },
    },
    {
      name: "aDottedWorkspaceIsRefused",
      tool: "list_repos",
      args: { workspace: "." },
      reaches: "refused",
    },
  ];
  for (const c of cases) {
    it.effect(c.name, () => {
      const a = app();
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          const res = yield* a.fetch(toolCall(c.tool, c.args));
          const result = JSON.parse(res.text).result;
          const own = TOOLS.find((t) => t.tool.name === c.tool)?.endpoint as HttpApiEndpoint.Top;
          if (c.reaches === "refused") {
            expect(result.isError).toBe(true);
            expect(a.calls).toEqual([]);
            return;
          }
          expect(result.isError, res.text).toBe(false);
          expect(a.calls.map((x) => [x.group, x.endpoint])).toEqual([
            [groupOf(own), own.identifier],
          ]);
          expect(a.calls[0]?.params).toEqual(c.reaches);
        }),
      );
    });
  }

  it.effect("aQueryKeyIsOneKey", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const res = yield* a.fetch(
          toolCall("list_queue", { workspace: 1, "a&repo=evil/repo&b": "x" }),
        );
        expect(JSON.parse(res.text).result.isError).toBe(false);
        expect(a.calls[0]?.rawQuery).toEqual({ "a&repo=evil/repo&b": "x" });
        expect(a.calls[0]?.query).toEqual({});
      }),
    );
  });
});

describe("a route that is not there", () => {
  it.effect("aGroupBuiltForAnotherApiRunsNone", () =>
    Effect.gen(function* () {
      // The group's key is the table's, but its route was built for another endpoint of the same
      // name: `Dispatch` runs only the route built from this very endpoint, so it answers 404.
      const { endpoint } = TOOLS.find(
        (t) => t.tool.name === "list_queue",
      ) as (typeof TOOLS)[number];
      const group = GROUPS.find((g) =>
        Object.values(g.endpoints).includes(endpoint),
      ) as HttpApiGroup.Top;
      const other = HttpApiEndpoint.get(endpoint.identifier, endpoint.path as HttpRouter.PathInput);
      const ran: Array<string> = [];
      const route = HttpRouter.route(
        "GET",
        endpoint.path as HttpRouter.PathInput,
        Effect.sync(() => {
          ran.push("other");
          return HttpServerResponse.text("other");
        }),
      );
      const service = {
        routes: [route],
        handlers: new Map([[endpoint.identifier, { endpoint: other }]]),
      };
      const groups = Layer.succeedContext(Context.makeUnsafe(new Map([[group.key, service]])));
      const dispatch = yield* Effect.provide(Dispatch, Dispatch.fromHandlers(groups));
      const answer = yield* dispatch.call({
        tool: "list_queue",
        endpoint,
        params: { id: "1" },
        query: {},
        body: undefined,
        authorization: "Bearer tok",
      });
      expect(answer.status).toBe(404);
      expect(ran).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("isA404ToolErrorNotADefect", () =>
    Effect.gen(function* () {
      // No group's routes: the tool's own endpoint is nowhere to be found.
      const dispatch = yield* Effect.provide(Dispatch, Dispatch.fromHandlers(Layer.empty));
      const { endpoint } = TOOLS[0] as (typeof TOOLS)[number];
      const answer = yield* dispatch.call({
        tool: "list_queue",
        endpoint,
        params: {},
        query: {},
        body: undefined,
        authorization: "Bearer tok",
      });
      expect(answer).toEqual({ status: 404, text: "", refusal: undefined, retryAfter: undefined });
    }).pipe(Effect.scoped),
  );
});
