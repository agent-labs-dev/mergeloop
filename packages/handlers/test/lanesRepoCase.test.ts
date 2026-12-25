// GitHub repository names ignore ASCII case; authorization and lane lookup must agree. The repo
// is the one GitHub names to the caller, by id, and answers under the name asked or listed.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { known } from "./seed.ts";
import { app, req, session } from "./support.ts";

describe("lane repository names", () => {
  // Differs from the Rust on purpose, whose filter compares the stored name exactly and answers [].
  it.effect(
    "resolves a differently cased filter to the repo GitHub names, under the name asked",
    () => {
      const a = app();
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          yield* known(1, 501, "o/r");
          const headers = { cookie: "mp_session=tok" };
          const canonical = yield* a.fetch(req("GET", "/api/w/1/lanes?repo=o/r", { headers }));
          expect(canonical.status).toBe(200);
          expect(JSON.parse(canonical.text)).toHaveLength(2);
          a.lanes.length = 0;
          const folded = yield* a.fetch(req("GET", "/api/w/1/lanes?repo=O/R", { headers }));
          expect(folded.status).toBe(200);
          expect(folded.text).toEqual(canonical.text.replaceAll('"o/r"', '"O/R"'));
          expect(a.lanes).toEqual([501]);
        }),
      );
    },
  );

  it.effect("reads a listed repo by its id, under the name GitHub lists it by", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        // The user's GitHub listing names 501 o/r; our row keeps it as O/R.
        yield* known(1, 501, "O/R");
        const response = yield* a.fetch(
          req("GET", "/api/w/1/lanes", { headers: { cookie: "mp_session=tok" } }),
        );
        expect(response.status).toBe(200);
        expect(JSON.parse(response.text)).toEqual([
          { repo: "o/r", trunk: "main", entries: [], batch: null },
          { repo: "o/r", trunk: "release", entries: [], batch: null },
        ]);
        expect(a.lanes).toEqual([501]);
      }),
    );
  });
});
