import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { headersOf, TOKENS } from "./routes.ts";
import { known } from "./seed.ts";
import { app, github, req, session } from "./support.ts";

it.effect(
  "a readable repo's redirect never authorizes another repo stored under its old name",
  () => {
    // Repo 502 moved from o/old to o/secret, but its stored name has not caught up.
    // Repo 501 later used o/old and is now o/new. GitHub redirects o/old to 501.
    // This user can read 501 alone.
    const a = app({
      github: (call) => {
        if (call.path.startsWith("/user/installations/1/repositories"))
          return [200, "", JSON.stringify({ repositories: [{ id: 501, full_name: "o/new" }] })];
        if (call.path === "/repos/o/old")
          return [200, "", JSON.stringify({ id: 501, full_name: "o/new" })];
        return github(call);
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* session(TOKENS.user);
        yield* known(1, 502, "o/old");
        yield* a.fetch(req("GET", "/api/w/1/lanes?repo=o/old", { headers: headersOf("user") }));
        expect(a.lanes).not.toContain(502);
      }),
    );
  },
);

it.effect(
  "a renamed repo asked by its old name reads its own lanes, by the id its rule judged, never another's",
  () => {
    const a = app({
      github: (call) => {
        if (call.path.startsWith("/user/installations/1/repositories"))
          return [200, "", JSON.stringify({ repositories: [{ id: 501, full_name: "o/new" }] })];
        if (call.path === "/repos/o/old")
          return [200, "", JSON.stringify({ id: 501, full_name: "o/new" })];
        return github(call);
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* session(TOKENS.user);
        yield* known(1, 501, "o/new");
        yield* known(1, 502, "o/old");
        const res = yield* a.fetch(
          req("GET", "/api/w/1/lanes?repo=o/old", { headers: headersOf("user") }),
        );
        expect(res.status).toBe(200);
        expect(a.lanes).toEqual([501]);
      }),
    );
  },
);
