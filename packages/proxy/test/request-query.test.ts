import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import { recorded } from "../record/derive.ts";
import { UPSTREAMS } from "../src/grant.ts";
import { decide, PINNED } from "../src/request.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };

it("records an unseen query on a known model route as a proxy refusal", () => {
  const request = recorded().find((r) => r.path === "/anthropic/v1/messages?beta=true");
  if (request === undefined) throw new Error("no recorded Messages request");
  const result = decide(
    {
      method: request.method,
      path: "/anthropic/v1/messages?beta=true&new_cli_option=true",
      headers: Object.fromEntries(
        Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]),
      ),
      body: new TextEncoder().encode(request.body),
    },
    {
      provider: "anthropic",
      model: (JSON.parse(request.body) as { model: string }).model,
      credential: { kind: "apiKey", key: Redacted.make("workspace-key") },
    },
    shapesJson as unknown as Shapes,
    UPSTREAMS,
  );
  expect(result._tag).toBe("Refused");
  if (result._tag !== "Refused") return;
  expect(result.refusal).toMatchObject({
    kind: "proxy-refused",
    route: "POST /anthropic/v1/messages",
    at: expect.stringMatching(/^query /),
    why: "a query never seen",
    cli: "Claude Code 2.1.332",
  });
  expect(result.body).toContain("a query never seen");
  expect(result.body).toContain("Claude Code 2.1.332");
});

it("refuses a query never seen on every recorded route, naming the route and its CLI", () => {
  const shapes = shapesJson as unknown as Shapes;
  const grant = {
    provider: "anthropic",
    model: "claude-opus-5-5",
    credential: { kind: "apiKey", key: Redacted.make("workspace-key") },
  } as const;
  const routes = Object.keys(shapes);
  expect(routes.length).toBeGreaterThan(2);
  for (const route of routes) {
    const [method, path] = route.split(" ") as [string, string];
    const api = path.startsWith("/anthropic/") ? "messages" : "responses";
    for (const query of ["?never=seen", "?", `?${"q".repeat(200)}`]) {
      if (shapes[route]?.queries.includes(query.slice(1))) continue;
      const d = decide(
        { method, path: `${path}${query}`, headers: {}, body: undefined },
        grant,
        shapes,
        UPSTREAMS,
      );
      expect(d).toMatchObject({
        _tag: "Refused",
        status: 400,
        refusal: { kind: "proxy-refused", route, why: "a query never seen", cli: PINNED[api] },
      });
      if (d._tag !== "Refused") continue;
      expect(d.refusal?.at).toMatch(/^query /);
      expect(d.refusal?.at.length).toBeLessThan(90);
    }
    // The same path under a method never recorded is no route at all: 404, and nothing recorded.
    const other = decide(
      { method: "DELETE", path, headers: {}, body: undefined },
      grant,
      shapes,
      UPSTREAMS,
    );
    expect(other).toMatchObject({ _tag: "Refused", status: 404, refusal: undefined });
  }
});
