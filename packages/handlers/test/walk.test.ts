// The caller walk and the MCP walk, over this package's ports.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { bearerOf, endpointsOfGroups, headersOf, KINDS, keyOf, ROUTES } from "./routes.ts";
import { REPOS, WS2, WS2_CURSOR } from "./seed.ts";
import { app, github, req, toolCall } from "./support.ts";
import { breaches, CUT, cuts, httpRequest, RULES, seed, walk } from "./walk.ts";

describe("the walk's seed", () => {
  it.effect("mints the cursor the walk uses as workspace 2's user's own", () => {
    const a = app({
      github: (call) =>
        call.path.startsWith("/user/installations/2/repositories")
          ? [
              200,
              "",
              JSON.stringify({
                total_count: 1,
                repositories: [{ id: REPOS.other.repoId, full_name: REPOS.other.name }],
              }),
            ]
          : github(call),
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* a.fetch(
          req("GET", "/api/w/2/history?days=30", { headers: headersOf("other") }),
        );
        const page = JSON.parse(res.text) as { exits: Array<{ title: string }>; next: number };
        expect(page.next).toBe(WS2_CURSOR);
        expect(page.exits.every((e) => e.title.startsWith(`${WS2} PR`))).toBe(true);
      }),
    );
  });
});

describe("the walk", () => {
  it("covers every route of the groups, each with a rule", () => {
    const walked = [...new Set(ROUTES.map((r) => `${r.group}.${r.endpoint}`))];
    expect(walked.sort()).toEqual([...endpointsOfGroups()].sort());
    expect(Object.keys(RULES).sort()).toEqual(ROUTES.map(keyOf).sort());
  });

  it.effect("every route answers each kind of caller as the Rust's rule says", () =>
    Effect.gen(function* () {
      expect(breaches(yield* walk())).toEqual([]);
    }),
  );
});

describe("a write cut between any two calls", () => {
  it.effect("leaves GitHub, once sent again, as one whole request does", () =>
    Effect.gen(function* () {
      const { tried, found } = yield* cuts();
      expect(found).toEqual([]);
      // Every write route, cut at each of its calls: some dozens each.
      expect(tried).toBeGreaterThan(CUT.length * 10);
    }),
  );
});

/** A tool's result as the agent reads it, and the HTTP answer it should match. */
const sameAnswer = (
  http: { readonly status: number; readonly text: string },
  tool: { content: Array<{ text: string }>; isError: boolean; _meta?: { status: number } },
) => {
  const text = tool.content[0]?.text;
  if (http.status >= 200 && http.status < 300) {
    return !tool.isError && text === (http.text === "" ? "Done." : http.text);
  }
  return (
    tool.isError &&
    tool._meta?.status === http.status &&
    text === (http.status === 500 ? "Internal error." : http.text)
  );
};

describe("through MCP", () => {
  it.effect("each tool answers as its route does, for every caller with a bearer", () =>
    Effect.gen(function* () {
      const differ: Array<string> = [];
      let compared = 0;
      for (const route of ROUTES) {
        if (route.tool === undefined) continue;
        for (const kind of KINDS) {
          const bearer = bearerOf(kind);
          if (bearer === undefined) continue;
          // The same request as a bearer, on a fresh world each, against its tool call on another:
          // GitHub as the route's walk has it.
          const seeded = { seed: route.github?.seed };
          const a = app(seeded);
          const viaHttp = yield* a.run(
            Effect.flatMap(seed, (request) =>
              a.fetch(httpRequest(route, "none", request, { authorization: `Bearer ${bearer}` })),
            ),
          );
          const b = app(seeded);
          const viaMcp = yield* b.run(
            Effect.andThen(seed, b.fetch(toolCall(route.tool.name, route.tool.args, bearer))),
          );
          if (viaMcp.status !== 200) {
            // MCP refuses a bearer that is no caller before any tool runs, as the Rust's
            // `bearer_caller` does: a setup session is none, so it is pointed at the sign-in.
            if (
              kind === "setup" &&
              viaMcp.status === 401 &&
              viaMcp.headers["www-authenticate"]?.startsWith("Bearer resource_metadata=")
            ) {
              continue;
            }
            differ.push(`${route.tool.name} as ${kind}: MCP ${viaMcp.status}`);
            continue;
          }
          compared++;
          const result = (JSON.parse(viaMcp.text) as { result: Parameters<typeof sameAnswer>[1] })
            .result;
          if (!sameAnswer(viaHttp, result)) {
            differ.push(
              `${route.tool.name} as ${kind}: HTTP ${viaHttp.status} ${viaHttp.text.slice(0, 80)} / tool ${JSON.stringify(result).slice(0, 160)}`,
            );
          }
        }
      }
      expect(differ).toEqual([]);
      // Every tool, as each of the three bearers that are callers.
      expect(compared).toBe(ROUTES.filter((r) => r.tool !== undefined).length * 3);
    }),
  );
});
