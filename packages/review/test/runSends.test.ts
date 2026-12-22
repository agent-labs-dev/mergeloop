// What the posts write on GitHub (`Run.ts`, `sends`), over the GitHub client's own services,
// GitHub's answers scripted: each send's failure as the client classes it, which the post reads
// (a refusal is skipped for good, a limit stops the pass, a PR gone gives the post up).
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import {
  GitHub,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  isRefused,
  Reviewing,
  Tokens,
} from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import type * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Client from "../../github/src/Client.ts";
import { appLayer } from "../../github/test/support/app.ts";
import {
  INSTALLATION_TOKEN,
  repo,
  type Scripted,
  scripted,
} from "../../github/test/support/fake.ts";
import { reads } from "../src/Reads.ts";
import { mentionOf, type RunOf, sends } from "../src/Run.ts";

const PR = 7 as PrNumber;
const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];
const limited: Scripted = [
  403,
  "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 9007199254740991\r\n",
  "{}",
];
const refused: Scripted = [422, "", JSON.stringify({ message: "Validation Failed" })];
const missing: Scripted = [404, "", JSON.stringify({ message: "Not Found" })];
const broken: Scripted = [500, "", JSON.stringify({ message: "Server Error" })];
const forbidden: Scripted = [403, "", JSON.stringify({ message: "Must have admin rights" })];

/** The posts' sends over the client's services answering `responses`, and its requests. */
const over = (responses: ReadonlyArray<Scripted>) => {
  const { http, calls } = scripted(responses);
  // One App, and one installation's tokens, for both of the client's services, as in production.
  const app = appLayer(http);
  const tokens = Tokens.layerFixed(1, INSTALLATION_TOKEN);
  const layer = Layer.mergeAll(
    Client.layer.pipe(Layer.provide(tokens), Layer.provide(app), Layer.provide(http)),
    Reviewing.layer.pipe(Layer.provide(tokens), Layer.provide(app), Layer.provide(http)),
  );
  const made = Effect.gen(function* () {
    const i = {
      repo: repo(),
      github: yield* GitHub,
      reviewing: yield* Reviewing,
      isPrivate: Effect.succeed(false),
      defaults: Effect.succeed(defaultSettings()),
      workspaceReview: Effect.succeed(Option.none()),
      inLane: () => Effect.succeed(true),
      hasKey: () => Effect.succeed(false),
      onPlan: () => Effect.succeed(false),
      store: {} as Store.ReviewStore["Service"],
      botLogin: Effect.succeed("mergeloop[bot]"),
    } as unknown as RunOf;
    return sends(i, reads(i));
  });
  return {
    calls,
    lines: () => calls.map((c) => `${c.method} ${c.path}`),
    fail: (f: (s: ReturnType<typeof sends>) => Effect.Effect<unknown, unknown>) =>
      Effect.provide(Effect.flip(Effect.flatMap(made, f)), layer),
    run: <A>(f: (s: ReturnType<typeof sends>) => Effect.Effect<A, unknown>) =>
      Effect.provide(Effect.flatMap(made, f), layer),
  };
};

const COMMENT = { path: "a.ts", line: Option.some(3), body: "here" };

describe("the post's review, its comments on their lines", () => {
  it.effect("turned down every way GitHub is asked: refused, after each try", () =>
    Effect.gen(function* () {
      const w = over([refused, refused, refused, refused]);
      const e = yield* w.fail((s) => s.reviewLines(PR, "h", "REQUEST_CHANGES", "body", [COMMENT]));
      expect(isRefused(e)).toBe(true);
      expect(w.lines()).toEqual(Array(4).fill("POST /repos/o/r/pulls/7/reviews"));
    }),
  );

  it.effect("a rate limit, a PR GitHub has not, GitHub failing: each as it is, tried once", () =>
    Effect.gen(function* () {
      const limit = over([limited]);
      expect(
        yield* limit.fail((s) => s.reviewLines(PR, "h", "COMMENT", "body", [])),
      ).toBeInstanceOf(GitHubRateLimited);
      const gone = over([missing]);
      const notFound = yield* gone.fail((s) => s.reviewLines(PR, "h", "COMMENT", "body", []));
      expect(notFound).toBeInstanceOf(GitHubNotFound);
      const failing = over([broken]);
      const e = yield* failing.fail((s) => s.reviewLines(PR, "h", "COMMENT", "body", []));
      expect(e).toBeInstanceOf(GitHubFailed);
      expect(isRefused(e)).toBe(false);
      expect(failing.calls).toHaveLength(1);
    }),
  );

  it.effect("its comments taken in its body where their lines are turned down", () =>
    Effect.gen(function* () {
      const w = over([refused, [200, "", "{}"]]);
      expect(yield* w.run((s) => s.reviewLines(PR, "h", "COMMENT", "body", [COMMENT]))).toBe(
        "body",
      );
    }),
  );
});

describe("a reply, a thread resolved, reviewers asked, a review dismissed", () => {
  it.effect("a reply turned down: refused; its comment gone: not found, naming no PR", () =>
    Effect.gen(function* () {
      expect(isRefused(yield* over([refused]).fail((s) => s.reply(PR, 1, "hi")))).toBe(true);
      const gone = yield* over([missing]).fail((s) => s.reply(PR, 1, "hi"));
      expect(gone).toBeInstanceOf(GitHubNotFound);
      expect((gone as GitHubNotFound).pr).toBeUndefined();
      expect(yield* over([limited]).fail((s) => s.reply(PR, 1, "hi"))).toBeInstanceOf(
        GitHubRateLimited,
      );
    }),
  );

  it.effect("a thread GitHub has not: not found, naming no PR, so the post skips it for good", () =>
    Effect.gen(function* () {
      const e = yield* over([
        ok({
          data: null,
          errors: [{ type: "NOT_FOUND", path: ["resolveReviewThread"], message: "no thread" }],
        }),
      ]).fail((s) => s.resolve("T1", true));
      expect(e).toBeInstanceOf(GitHubNotFound);
      expect((e as GitHubNotFound).pr).toBeUndefined();
    }),
  );

  it.effect("a dismissal on a PR whose reviews GitHub cannot find: not found", () =>
    Effect.gen(function* () {
      expect(yield* over([missing]).fail((s) => s.dismiss(PR, "gone"))).toBeInstanceOf(
        GitHubNotFound,
      );
    }),
  );

  it.effect("a thread resolved: GitHub's limit stays one; a failure stays a failure", () =>
    Effect.gen(function* () {
      expect(yield* over([limited]).fail((s) => s.resolve("T1", true))).toBeInstanceOf(
        GitHubRateLimited,
      );
      const e = yield* over([
        [200, "", JSON.stringify({ data: null, errors: [{ message: "no such thread" }] })],
      ]).fail((s) => s.resolve("T1", true));
      expect(e).toBeInstanceOf(GitHubFailed);
    }),
  );

  it.effect("reviewers asked: one GitHub turns down is refused; its failure is not", () =>
    Effect.gen(function* () {
      expect(isRefused(yield* over([refused]).fail((s) => s.request(PR, ["ada"])))).toBe(true);
      const e = yield* over([forbidden]).fail((s) => s.request(PR, ["ada"]));
      expect(e).toBeInstanceOf(GitHubFailed);
      expect(isRefused(e)).toBe(false);
      expect(yield* over([limited]).fail((s) => s.request(PR, ["ada"]))).toBeInstanceOf(
        GitHubRateLimited,
      );
      // Nobody to ask: nothing asked of GitHub.
      const none = over([]);
      yield* none.run((s) => s.request(PR, []));
      expect(none.calls).toEqual([]);
    }),
  );

  it.effect("a review dismissed: its listing's limit, or a PR GitHub has not, as they are", () =>
    Effect.gen(function* () {
      expect(yield* over([limited]).fail((s) => s.dismiss(PR, "gone"))).toBeInstanceOf(
        GitHubRateLimited,
      );
      const listing = over([[200, "", "[]"]]);
      yield* listing.run((s) => s.dismiss(PR, "gone"));
      expect(listing.lines()).toEqual(["GET /repos/o/r/pulls/7/reviews?per_page=100&page=1"]);
    }),
  );
});

describe("what each send asks of GitHub", () => {
  const done: Scripted = [200, "", "{}"];
  it.effect("each on the PR, the thread or the comment it is given, as it is given", () =>
    Effect.gen(function* () {
      const reply = over([done]);
      yield* reply.run((s) => s.reply(PR, 5, "hi"));
      expect(reply.lines()).toEqual(["POST /repos/o/r/pulls/7/comments/5/replies"]);
      expect(JSON.parse(reply.calls[0]?.body ?? "{}")).toEqual({ body: "hi" });
      for (const resolved of [true, false]) {
        const resolve = over([ok({ data: {} })]);
        yield* resolve.run((s) => s.resolve("T1", resolved));
        const body = JSON.parse(resolve.calls[0]?.body ?? "{}");
        expect(body.variables).toEqual({ id: "T1" });
        expect(
          body.query.includes(resolved ? "resolveReviewThread" : "unresolveReviewThread"),
        ).toBe(true);
        expect(body.query.includes("unresolveReviewThread")).toBe(!resolved);
      }
      const request = over([done]);
      yield* request.run((s) => s.request(PR, ["ada", "org/team"]));
      expect(request.lines()).toEqual(["POST /repos/o/r/pulls/7/requested_reviewers"]);
      expect(JSON.parse(request.calls[0]?.body ?? "{}")).toEqual({
        reviewers: ["ada"],
        team_reviewers: ["team"],
      });
      // MergeLoop's own requests for changes, by its review mark or the one it had before:
      // each dismissed, with the message it is given.
      const dismiss = over([
        ok([
          {
            id: 3,
            state: "CHANGES_REQUESTED",
            body: "sent back <!-- mergeloop-review -->",
            user: { login: "mergeloop[bot]", type: "Bot" },
          },
          {
            id: 4,
            state: "CHANGES_REQUESTED",
            body: "sent back earlier <!-- mergepatrol-review -->",
            user: { login: "mergeloop[bot]", type: "Bot" },
          },
        ]),
        ok({ slug: "mergeloop" }),
        done,
        done,
      ]);
      yield* dismiss.run((s) => s.dismiss(PR, "superseded"));
      expect(dismiss.lines()).toEqual([
        "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
        "GET /app",
        "PUT /repos/o/r/pulls/7/reviews/3/dismissals",
        "PUT /repos/o/r/pulls/7/reviews/4/dismissals",
      ]);
      for (const call of dismiss.calls.slice(2)) {
        expect(JSON.parse(call.body)).toEqual({ message: "superseded", event: "DISMISS" });
      }
      const review = over([done]);
      expect(
        yield* review.run((s) => s.reviewLines(PR, "abc", "REQUEST_CHANGES", "body", [COMMENT])),
      ).toBe("lines");
      expect(JSON.parse(review.calls[0]?.body ?? "{}")).toMatchObject({
        commit_id: "abc",
        event: "REQUEST_CHANGES",
        body: "body",
      });
    }),
  );
});

describe("how the App is called into a thread", () => {
  it("`@` and its slug, from its bot's login", () => {
    expect(mentionOf("mergeloop[bot]")).toBe("@mergeloop");
    expect(mentionOf("merge-loop[bot]")).toBe("@merge-loop");
  });
});
