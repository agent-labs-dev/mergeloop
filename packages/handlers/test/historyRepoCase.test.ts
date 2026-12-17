// GitHub repository names ignore ASCII case; authorization and the history lookup must agree.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { exitRow, known, project, summaryOf } from "./seed.ts";
import { app, HOUR, req, session, T0 } from "./support.ts";

const merged = (repoId: number) =>
  project([
    exitRow({ installationId: 1, repoId }, 1, {
      pr: 7,
      outcome: "merged",
      at: T0 - HOUR,
      summary: summaryOf("PR 7", null),
    }),
  ]);

describe("history repository names", () => {
  // On purpose unlike the Rust, whose store compares `repo` exactly and finds no exit.
  it.effect("resolves a differently cased filter to the stored repository", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, 501, "o/r");
        yield* merged(501);
        const headers = { cookie: "mp_session=tok" };
        for (const path of ["/api/w/1/history", "/api/w/1/history/stats"]) {
          const canonical = yield* a.fetch(req("GET", `${path}?days=30&repo=o/r`, { headers }));
          expect(canonical.status).toBe(200);
          const folded = yield* a.fetch(req("GET", `${path}?days=30&repo=O/R`, { headers }));
          expect(folded.status).toBe(200);
          expect(JSON.parse(folded.text)).toEqual(JSON.parse(canonical.text));
        }
        const page = yield* a.fetch(req("GET", "/api/w/1/history?days=30&repo=O/R", { headers }));
        expect(JSON.parse(page.text).exits.map((e: { repo: string }) => e.repo)).toEqual(["o/r"]);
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
        yield* merged(501);
        const response = yield* a.fetch(
          req("GET", "/api/w/1/history?days=30", { headers: { cookie: "mp_session=tok" } }),
        );
        expect(response.status).toBe(200);
        expect(JSON.parse(response.text).exits.map((e: { repo: string }) => e.repo)).toEqual([
          "O/R",
        ]);
      }),
    );
  });
});
