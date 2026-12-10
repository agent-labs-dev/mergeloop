// A request a cookie authenticates, but for a read, must come from the dashboard: SameSite=Lax
// lets a sibling subdomain or another port of the site through. A bearer is no browser's. The
// Rust has no such check; this differs on purpose.
import { describe, it } from "@effect/vitest";
import { hash } from "@mergeloop/auth";
import { Sessions } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { expect } from "vitest";
import { headersOf, TOKENS } from "./routes.ts";
import { app, req, session, T0 } from "./support.ts";

const user = headersOf("user");
const DASHBOARD = "http://localhost:8080";

describe("a request by cookie, from elsewhere", () => {
  it.effect("is refused before it acts, whatever route", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session(TOKENS.user);
        for (const [method, path] of [
          ["POST", "/auth/logout"],
          ["POST", "/api/w/1/settings/chatgpt"],
          ["DELETE", "/api/w/1/settings/chatgpt"],
          ["POST", "/api/w/1/repos/o/r/update"],
        ] as const) {
          const froms: Array<Record<string, string>> = [
            { origin: "https://evil.example" },
            { origin: "http://localhost:8081" },
            { "sec-fetch-site": "same-site" },
            { "sec-fetch-site": "cross-site", origin: DASHBOARD },
          ];
          for (const from of froms) {
            const res = yield* a.fetch(req(method, path, { headers: { ...user, ...from } }));
            expect([path, JSON.stringify(from), res.status]).toEqual([
              path,
              JSON.stringify(from),
              403,
            ]);
          }
        }
        // The session the logouts named is still there.
        const sessions = yield* Sessions;
        expect(Option.isSome(yield* sessions.session(yield* hash(TOKENS.user), T0))).toBe(true);
      }),
    );
  });

  it.effect("goes on from the dashboard, without the headers, as a bearer, or for a read", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session(TOKENS.user);
        const start = (headers: Record<string, string>) =>
          a.fetch(req("POST", "/api/w/1/settings/chatgpt", { headers }));
        expect(
          (yield* start({ ...user, origin: DASHBOARD, "sec-fetch-site": "same-origin" })).status,
        ).toBe(200);
        expect((yield* start(user)).status).toBe(200);
        expect(
          (yield* start({ authorization: `Bearer ${TOKENS.user}`, origin: "https://evil.example" }))
            .status,
        ).toBe(200);
        const read = yield* a.fetch(
          req("GET", "/api/w/1/settings", { headers: { ...user, origin: "https://evil.example" } }),
        );
        expect(read.status).toBe(200);
      }),
    );
  });
});
