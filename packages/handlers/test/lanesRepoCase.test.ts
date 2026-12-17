// GitHub repository names ignore ASCII case; authorization and lane lookup must agree.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { known } from "./seed.ts";
import { app, req, session } from "./support.ts";

describe("lane repository names", () => {
  // On purpose unlike the Rust, whose filter compares the stored name exactly and answers [].
  it.effect("resolves a differently cased filter to the stored repository id and name", () => {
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
        expect(JSON.parse(folded.text)).toEqual(JSON.parse(canonical.text));
        expect(a.lanes).toEqual([501]);
      }),
    );
  });

  it.effect("resolves readable names to the canonical name stored by discovery", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        // The user's GitHub response names o/r; discovery retained its canonical casing.
        yield* known(1, 501, "O/R");
        const response = yield* a.fetch(
          req("GET", "/api/w/1/lanes", { headers: { cookie: "mp_session=tok" } }),
        );
        expect(response.status).toBe(200);
        expect(JSON.parse(response.text)).toEqual([
          { repo: "O/R", trunk: "main", entries: [], batch: null },
          { repo: "O/R", trunk: "release", entries: [], batch: null },
        ]);
        expect(a.lanes).toEqual([501]);
      }),
    );
  });
});
