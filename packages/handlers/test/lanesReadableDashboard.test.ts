// The queue page with every repository's object answering: its lanes render as before, an empty
// lane as one, and nothing says a queue is unavailable (`lanesUnavailableDashboard` the other way).
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect, vi } from "vitest";
import { known } from "./seed.ts";
import { app, req, session } from "./support.ts";

const state = vi.hoisted(() => ({ lanes: [] as unknown[] }));

vi.mock("../../../ui/src/theme.ts", () => ({ useTheme: () => ({ theme: "light" }) }));
vi.mock("../../../ui/node_modules/@tanstack/react-query/build/modern/index.js", () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({
    data: queryKey[0] === "lanes" ? state.lanes : [],
    isError: false,
  }),
}));
vi.mock("../../../ui/node_modules/@tanstack/react-router/dist/esm/index.dev.js", () => ({
  useSearch: () => ({}),
  useNavigate: () => () => {},
  useParams: () => ({ account: "o" }),
  Link: "a",
}));

it.effect("shows a readable repository's empty lane as empty on the queue page", () => {
  const a = app();
  return a.run(
    Effect.gen(function* () {
      yield* session("tok");
      yield* known(1, 501, "o/r");
      const response = yield* a.fetch(
        req("GET", "/api/w/1/lanes", { headers: { cookie: "mp_session=tok" } }),
      );
      expect(response.status).toBe(200);
      state.lanes = JSON.parse(response.text);
      const html = yield* Effect.promise(async () => {
        const uiRequire = createRequire(new URL("../../../ui/package.json", import.meta.url));
        const React = uiRequire("react");
        const { renderToStaticMarkup } = uiRequire("react-dom/server");
        vi.stubGlobal("React", React);
        // Dynamic so this API test does not change the handlers' TypeScript JSX configuration.
        const source = fileURLToPath(new URL("../../../ui/src/Queue.tsx", import.meta.url));
        const { Queue } = await import(source);
        return renderToStaticMarkup(React.createElement(Queue, { workspace: 1 }));
      });
      expect(html).toContain("No PRs in the lane");
      expect(html).toContain("Into main");
      expect(html).not.toContain("Unavailable");
    }),
  );
});
