// GitHub repository names ignore ASCII case; authorization and the history lookup must agree. Our
// rows are read by the id GitHub lists, and each repo answers under the name asked or listed.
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
  // Differs from the Rust on purpose, whose store compares `repo` exactly and finds no exit.
  it.effect(
    "resolves a differently cased filter to the listed repository, under the name asked",
    () => {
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
            expect(folded.text).toEqual(canonical.text.replaceAll('"o/r"', '"O/R"'));
          }
          const page = yield* a.fetch(req("GET", "/api/w/1/history?days=30&repo=O/R", { headers }));
          expect(JSON.parse(page.text).exits.map((e: { repo: string }) => e.repo)).toEqual(["O/R"]);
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
        yield* merged(501);
        const response = yield* a.fetch(
          req("GET", "/api/w/1/history?days=30", { headers: { cookie: "mp_session=tok" } }),
        );
        expect(response.status).toBe(200);
        expect(JSON.parse(response.text).exits.map((e: { repo: string }) => e.repo)).toEqual([
          "o/r",
        ]);
      }),
    );
  });
});
