import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { GitHub } from "../src/GitHub.ts";
import { repo, serve } from "./support/fake.ts";

describe("a missing PR in a GraphQL answer with errors", () => {
  for (const read of ["pullRequest", "labelHistory"] as const) {
    it.effect(`namesTheMissingPrIn_${read}`, () => {
      const fake = serve([
        [
          200,
          "",
          JSON.stringify({
            data: { repository: { pullRequest: null } },
            errors: [
              {
                type: "NOT_FOUND",
                path: ["repository", "pullRequest"],
                message: "Could not resolve to a PullRequest with the number of 377.",
              },
            ],
          }),
        ],
      ]);
      return Effect.gen(function* () {
        const gh = yield* GitHub;
        const error = yield* Effect.flip(
          read === "pullRequest" ? gh.pullRequest(repo(), 377) : gh.labelHistory(repo(), 377, 30),
        );
        expect(error).toMatchObject({ _tag: "GitHubNotFound", pr: 377 });
      }).pipe(Effect.provide(fake.layer));
    });

    it.effect(`doesNotNameAPrWhenTheRepoIsMissingIn_${read}`, () => {
      const fake = serve([
        [
          200,
          "",
          JSON.stringify({
            data: { repository: null },
            errors: [
              {
                type: "NOT_FOUND",
                path: ["repository"],
                message: "Could not resolve to a Repository with the name 'o/r'.",
              },
            ],
          }),
        ],
      ]);
      return Effect.gen(function* () {
        const gh = yield* GitHub;
        const error = yield* Effect.flip(
          read === "pullRequest" ? gh.pullRequest(repo(), 377) : gh.labelHistory(repo(), 377, 30),
        );
        expect(error._tag).toBe("GitHubNotFound");
        expect(error._tag === "GitHubNotFound" && error.pr).toBeUndefined();
      }).pipe(Effect.provide(fake.layer));
    });
  }
});
