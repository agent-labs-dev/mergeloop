// What GitHub answers for a PR it does not have, a repo it does not have (or the App no longer
// reaches: removed, renamed away, not the installation's), and an installation gone, at each read
// of one PR the queue makes; in the shapes GitHub's documentation gives. Only the first names the
// PR (`GitHubNotFound.pr`): then the queue settles the PR's writes. The others wait.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { GitHubError } from "../src/errors.ts";
import { GitHub } from "../src/GitHub.ts";
import { repo, type Scripted, serve } from "./support/fake.ts";

const graphql = (body: object): Scripted => [200, "", JSON.stringify(body)];
const location = [{ line: 2, column: 3 }];

/** GraphQL: `repository.pullRequest` null, and a NOT_FOUND error at its path. */
const prMissing = (field = "pullRequest") =>
  graphql({
    data: { repository: { [field]: null } },
    errors: [
      {
        type: "NOT_FOUND",
        path: ["repository", field],
        locations: location,
        message: "Could not resolve to a PullRequest with the number of 377.",
      },
    ],
  });
/** GraphQL: `repository` null, and a NOT_FOUND error at its path. */
const repoMissing = graphql({
  data: { repository: null },
  errors: [
    {
      type: "NOT_FOUND",
      path: ["repository"],
      locations: location,
      message: "Could not resolve to a Repository with the name 'o/r'.",
    },
  ],
});
/** REST: the same 404 for a missing PR's ref and a missing repo. */
const restMissing: Scripted = [
  404,
  "",
  JSON.stringify({
    message: "Not Found",
    documentation_url: "https://docs.github.com/rest/git/refs#get-a-reference",
    status: "404",
  }),
];
/** An installation gone: its token is refused, and refused again once minted afresh. */
const badCredentials: Scripted = [
  401,
  "",
  JSON.stringify({
    message: "Bad credentials",
    documentation_url: "https://docs.github.com/rest",
    status: "401",
  }),
];

type Read = (gh: GitHub["Service"]) => Effect.Effect<unknown, GitHubError>;
const READS: ReadonlyArray<readonly [string, "graphql" | "rest", Read]> = [
  ["pullRequest", "graphql", (gh) => gh.pullRequest(repo(), 377)],
  ["labelHistory", "graphql", (gh) => gh.labelHistory(repo(), 377, 30)],
  ["unresolvedThreads", "graphql", (gh) => gh.unresolvedThreads(repo(), 377)],
  ["fixesUsed", "graphql", (gh) => gh.fixesUsed(repo(), 377)],
  ["pullHead", "rest", (gh) => gh.pullHead(repo(), 377)],
];

const failure = (answers: ReadonlyArray<Scripted>, read: Read) => {
  const fake = serve(answers);
  return Effect.flip(Effect.provide(GitHub.use(read), fake.layer));
};

describe("GitHub's answer for what is not there, at each read of one PR", () => {
  for (const [name, api, read] of READS) {
    it.effect(`${name}_aPrMissing_${api === "graphql" ? "namesThePr" : "waits"}`, () =>
      Effect.gen(function* () {
        const e = yield* failure([api === "graphql" ? prMissing() : restMissing], read);
        // REST answers a missing PR as it answers a missing repo: it cannot say which.
        expect(e).toMatchObject(
          api === "graphql" ? { _tag: "GitHubNotFound", pr: 377 } : { _tag: "GitHubNotFound" },
        );
        if (api === "rest") expect(e._tag === "GitHubNotFound" && e.pr).toBeUndefined();
      }),
    );
    it.effect(`${name}_aRepoMissing_waits`, () =>
      Effect.gen(function* () {
        const e = yield* failure([api === "graphql" ? repoMissing : restMissing], read);
        expect(e._tag).toBe("GitHubNotFound");
        expect(e._tag === "GitHubNotFound" && e.pr).toBeUndefined();
      }),
    );
    it.effect(`${name}_anInstallationGone_waits`, () =>
      Effect.gen(function* () {
        const e = yield* failure([badCredentials, badCredentials], read);
        expect(e._tag === "GitHubNotFound" && e.pr !== undefined).toBe(false);
        expect(e._tag).not.toBe("GitHubRateLimited");
      }),
    );
  }
});
