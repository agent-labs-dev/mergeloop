// The review's reads over the GitHub client's own services, GitHub's answers scripted: where a
// read wraps a function with logic of its own, what each class of GitHub's answer comes to.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber, Review } from "@mergeloop/core";
import {
  GitHub,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  PullRequest,
  Reviewing,
  Tokens,
} from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { appLayer } from "../../github/test/support/app.ts";
import {
  INSTALLATION_TOKEN,
  repo,
  type Scripted,
  scripted,
  serve,
} from "../../github/test/support/fake.ts";
import { type ReadsOf, reads } from "../src/Reads.ts";
import { limitOf } from "../src/Worker.ts";

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];
/** A place GitHub looks for code owners: its file, or none there. */
const file = (text: string | null) =>
  ok({
    data: {
      repository: {
        defaultBranchRef: {
          name: "main",
          target: { oid: "s", file: text === null ? null : { object: { text } } },
        },
      },
    },
  });
const forbidden = ok({
  data: null,
  errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }],
});
const limited: Scripted = [
  403,
  "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 9007199254740991\r\n",
  "{}",
];

const AUTHOR = { login: "ada", avatarUrl: "", typename: "User" };
const REX = { login: "rex", avatarUrl: "", typename: "User" };
const THE_PR = {
  ...({} as PullRequest.PullRequest),
  number: 7 as PrNumber,
  state: "OPEN",
  labels: [],
  stack: Option.none(),
  details: {
    ...PullRequest.emptyPrDetails,
    author: Option.some(AUTHOR),
    requestedReviewers: [REX],
  },
} as PullRequest.PullRequest;
const NOW = {
  head: "h",
  fork: false,
  base: "main",
  trunk: "main",
  private: false,
  changedFiles: 1,
};
const asks = {
  finding: { id: "f1", file: Option.some("a.ts"), line: Option.none(), also_at: [] },
  asked: true,
  sent_back: false,
} as unknown as Review.Judged;

/** The reads, over `github` and the real `Reviewing` answering `responses`, and its requests. */
const over = (responses: ReadonlyArray<Scripted>, github: Partial<ReadsOf["github"]> = {}) => {
  const { http, calls } = scripted(responses);
  const layer = Reviewing.layer.pipe(
    Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
    Layer.provide(appLayer(http)),
    Layer.provide(http),
  );
  const made = Effect.map(
    Effect.gen(function* () {
      return yield* Reviewing;
    }),
    (reviewing) =>
      reads({
        repo: repo(),
        github: {
          pullRequest: () => Effect.succeed(THE_PR),
          ...github,
        } as ReadsOf["github"],
        reviewing,
        isPrivate: Effect.succeed(false),
        defaults: Effect.succeed(defaultSettings()),
        workspaceReview: Effect.succeed(Option.none()),
        inLane: () => Effect.succeed(true),
        hasKey: () => Effect.succeed(false),
        onPlan: () => Effect.succeed(false),
      }),
  );
  return {
    calls,
    use: <A, E>(f: (r: ReturnType<typeof reads>) => Effect.Effect<A, E>) =>
      Effect.provide(Effect.flatMap(made, f), layer),
  };
};
const paths = (calls: ReadonlyArray<{ readonly body: string }>) =>
  calls.map((c) => JSON.parse(c.body).variables.path);

describe("whom a review asks, over GitHub's code owners' read", () => {
  it.effect("no place has them: the PR's requested reviewers, every place looked at", () =>
    Effect.gen(function* () {
      const w = over([file(null), file(null), file(null)]);
      expect(yield* w.use((r) => r.asked(7 as PrNumber, NOW, [asks]))).toEqual(["rex"]);
      expect(paths(w.calls)).toEqual([".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]);
    }),
  );

  it.effect("a place GitHub cannot read: the read fails, no later place, no fallback", () =>
    Effect.gen(function* () {
      // Every place failing, or the first failing where the second has a file: the read fails
      // at the first, the later places never read, nobody asked in their stead.
      const w = over([forbidden]);
      const failed = yield* Effect.flip(w.use((r) => r.asked(7 as PrNumber, NOW, [asks])));
      expect(failed).toBeInstanceOf(GitHubFailed);
      expect(paths(w.calls)).toEqual([".github/CODEOWNERS"]);
    }),
  );

  it.effect("GitHub's rate limit on it: the limit, for the pass to pause on", () =>
    Effect.gen(function* () {
      const w = over([limited]);
      const failed = yield* Effect.flip(w.use((r) => r.asked(7 as PrNumber, NOW, [asks])));
      expect(failed).toBeInstanceOf(GitHubRateLimited);
      expect(Option.isSome(limitOf(failed))).toBe(true);
    }),
  );
});

describe("the PR's read, over GitHub's own", () => {
  const missing = (path: ReadonlyArray<string>, message: string) =>
    ok({
      data: path.length === 1 ? { repository: null } : { repository: { pullRequest: null } },
      errors: [{ type: "NOT_FOUND", path, locations: [{ line: 2, column: 3 }], message }],
    });

  it.effect(
    "a PR GitHub has not: not found, naming it; a repo it has not: not found, naming none",
    () =>
      Effect.gen(function* () {
        const read = (answer: Scripted) => {
          const fake = serve([answer]);
          return Effect.flip(
            Effect.provide(
              Effect.flatMap(
                Effect.gen(function* () {
                  return yield* GitHub;
                }),
                (github) =>
                  reads({
                    repo: repo(),
                    github,
                    reviewing: {} as ReadsOf["reviewing"],
                    isPrivate: Effect.succeed(false),
                    defaults: Effect.succeed(defaultSettings()),
                    workspaceReview: Effect.succeed(Option.none()),
                    inLane: () => Effect.succeed(true),
                    hasKey: () => Effect.succeed(false),
                    onPlan: () => Effect.succeed(false),
                  }).pull(377 as PrNumber),
              ),
              fake.layer,
            ),
          );
        };
        const pr = yield* read(
          missing(["repository", "pullRequest"], "Could not resolve to a PullRequest."),
        );
        expect(pr).toBeInstanceOf(GitHubNotFound);
        expect((pr as GitHubNotFound).pr).toBe(377);
        const gone = yield* read(missing(["repository"], "Could not resolve to a Repository."));
        expect(gone).toBeInstanceOf(GitHubNotFound);
        expect((gone as GitHubNotFound).pr).toBeUndefined();
      }),
  );
});
