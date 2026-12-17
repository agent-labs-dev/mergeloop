// What the agent's review reads of a PR, against the fake: each read's requests, and what it
// makes of GitHub's answers, as `threads_marked`, `files_changed`, `can_write` and the review's
// `codeowners` of the Rust read them.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Tokens } from "../src/auth/Tokens.ts";
import { CODEOWNERS, Reviewing, THREADS } from "../src/Reviewing.ts";
import { INSTALLATION_TOKEN, repo, type Scripted, scripted } from "./support/fake.ts";

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];

const layerOver = (http: Layer.Layer<HttpClient.HttpClient>) =>
  Reviewing.layer.pipe(
    Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
    Layer.provide(http),
  );

/** `f` over a fake that answers `responses` in order, and the requests it got. */
const withReviewing = <A, E>(
  responses: ReadonlyArray<Scripted>,
  f: (r: Reviewing["Service"]) => Effect.Effect<A, E>,
) => {
  const { http, calls } = scripted(responses);
  return {
    calls,
    lines: () => calls.map((c) => `${c.method} ${c.path}`),
    effect: Effect.provide(Reviewing.use(f), layerOver(http)),
  };
};

const MARK = "<!-- mergeloop-finding: ";
const LEGACY = "<!-- mergepatrol-finding: ";

const comment = (databaseId: number, body: string, login: string | null = "mergeloop[bot]") => ({
  databaseId,
  body,
  author: login === null ? null : { login },
});
const thread = (
  id: string,
  first: ReadonlyArray<unknown>,
  last: ReadonlyArray<unknown>,
  resolvedBy: string | null = null,
) => ({
  id,
  isResolved: resolvedBy !== null,
  resolvedBy: resolvedBy === null ? null : { login: resolvedBy },
  first: { nodes: first },
  last: { nodes: last },
});
const threads = (nodes: ReadonlyArray<unknown>) =>
  ok({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } });

describe("a PR's review threads", () => {
  it.effect("are MergeLoop's own, each with its first comment and its last reply", () =>
    Effect.gen(function* () {
      const opener = comment(11, `**Sent back** ${MARK}retry loop -->`);
      const { effect, calls } = withReviewing(
        [
          threads([
            // Resolved by a person, who replied last.
            thread("T1", [opener], [comment(12, "fixed in abc", "alice")], "alice"),
            // Its opener is its last comment: no reply.
            thread("T2", [comment(21, `${LEGACY}old -->`)], [comment(21, `${LEGACY}old -->`)]),
            // Someone else's thread.
            thread("T3", [comment(31, "a human's note", "bob")], [comment(32, `${MARK}x -->`)]),
            // A reply whose author is gone.
            thread("T4", [comment(41, `${MARK}y -->`)], [comment(42, "a ghost's", null)]),
            // An opener GitHub no longer has.
            thread("T5", [], [comment(52, `${MARK}z -->`)]),
          ]),
        ],
        (r) => r.threadsMarked(repo(), 7, [MARK, LEGACY]),
      );
      expect(yield* effect).toEqual([
        {
          id: "T1",
          resolved: true,
          resolvedBy: Option.some("alice"),
          commentId: 11,
          body: opener.body,
          reply: Option.some({ login: "alice", body: "fixed in abc" }),
        },
        {
          id: "T2",
          resolved: false,
          resolvedBy: Option.none(),
          commentId: 21,
          body: `${LEGACY}old -->`,
          reply: Option.none(),
        },
        {
          id: "T4",
          resolved: false,
          resolvedBy: Option.none(),
          commentId: 41,
          body: `${MARK}y -->`,
          reply: Option.some({ login: "", body: "a ghost's" }),
        },
      ]);
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /graphql"]);
      expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({
        query: expect.stringContaining("reviewThreads(first: 100)"),
        variables: { owner: "o", name: "r", number: 7 },
      });
      expect(THREADS).toContain("last: comments(last: 1)");
    }),
  );

  it.effect("of a PR or repo GitHub has not are not found; an answer of another shape fails", () =>
    Effect.gen(function* () {
      const { effect } = withReviewing(
        [
          ok({
            data: { repository: { pullRequest: null } },
            errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest." }],
          }),
          ok({
            data: { repository: null },
            errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository." }],
          }),
          threads([{ id: "T1", isResolved: "no", first: { nodes: [] }, last: { nodes: [] } }]),
          threads([thread("T1", [{ databaseId: "x", body: MARK }], [])]),
        ],
        (r) =>
          Effect.all([
            Effect.flip(r.threadsMarked(repo(), 8, [MARK])),
            Effect.flip(r.threadsMarked(repo(), 8, [MARK])),
            Effect.flip(r.threadsMarked(repo(), 8, [MARK])),
            Effect.flip(r.threadsMarked(repo(), 8, [MARK])),
          ]),
      );
      const [pr, repoGone, badThread, badComment] = yield* effect;
      expect(pr).toMatchObject({ _tag: "GitHubNotFound", pr: 8 });
      expect(repoGone).toMatchObject({ _tag: "GitHubNotFound" });
      expect(badThread._tag).toBe("GitHubFailed");
      expect(badComment._tag).toBe("GitHubFailed");
    }),
  );
});

describe("the files a head changes since its base", () => {
  it.effect("are counted from GitHub's compare, its refs each in the path", () =>
    Effect.gen(function* () {
      const { effect, lines } = withReviewing(
        [
          ok({ status: "ahead", files: [{ filename: "a" }, { filename: "b" }, { filename: "c" }] }),
          ok({ status: "identical", files: [] }),
          ok({ status: "ahead" }),
        ],
        (r) =>
          Effect.all([
            r.filesChanged(repo(), "main", "abc"),
            r.filesChanged(repo(), "release/1.0", "topic#42"),
            Effect.flip(r.filesChanged(repo(), "main", "abc")),
          ]),
      );
      const [three, none, missing] = yield* effect;
      expect([three, none]).toEqual([3, 0]);
      expect(missing._tag).toBe("GitHubFailed");
      expect(lines()).toEqual([
        "GET /repos/o/r/compare/main...abc",
        "GET /repos/o/r/compare/release/1.0...topic%2342",
        "GET /repos/o/r/compare/main...abc",
      ]);
    }),
  );
});

describe("whether a person may push to the repo", () => {
  it.effect("is GitHub's write or admin; a reader, or no collaborator, may not", () =>
    Effect.gen(function* () {
      const { effect, lines } = withReviewing(
        [
          ok({ permission: "write", role_name: "maintain" }),
          ok({ permission: "admin", role_name: "admin" }),
          ok({ permission: "read", role_name: "triage" }),
          [404, "", '{"message":"Not Found"}'],
          [400, "", '{"message":"Bad Request"}'],
        ],
        (r) =>
          Effect.all([
            r.canWrite(repo(), "alice"),
            r.canWrite(repo(), "root"),
            r.canWrite(repo(), "reader"),
            r.canWrite(repo(), "stranger"),
            Effect.flip(r.canWrite(repo(), "a b")),
          ]),
      );
      const [write, admin, read, stranger, down] = yield* effect;
      expect([write, admin, read, stranger]).toEqual([true, true, false, false]);
      expect(down._tag).toBe("GitHubFailed");
      expect(lines()).toEqual([
        "GET /repos/o/r/collaborators/alice/permission",
        "GET /repos/o/r/collaborators/root/permission",
        "GET /repos/o/r/collaborators/reader/permission",
        "GET /repos/o/r/collaborators/stranger/permission",
        "GET /repos/o/r/collaborators/a%20b/permission",
      ]);
    }),
  );
});

describe("the repo's code owners", () => {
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

  it.effect("are read from the first place GitHub looks that has them", () =>
    Effect.gen(function* () {
      const { effect, calls } = withReviewing(
        [file(null), file("/src/ @alice @acme/platform # owners\n*.md docs@example.test\n")],
        (r) => r.codeOwners(repo()),
      );
      expect(yield* effect).toEqual(
        Option.some({
          branch: "main",
          lines: [
            ["/src/", ["@alice", "@acme/platform"]],
            ["*.md", ["docs@example.test"]],
          ],
        }),
      );
      expect(calls.map((c) => JSON.parse(c.body).variables.path)).toEqual(CODEOWNERS.slice(0, 2));
    }),
  );

  it.effect("are none where no place has them; a place GitHub cannot read is passed over", () =>
    Effect.gen(function* () {
      const none = withReviewing([file(null), file(null), file(null)], (r) => r.codeOwners(repo()));
      expect(yield* none.effect).toEqual(Option.none());
      const forbidden = ok({
        data: null,
        errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }],
      });
      const passed = withReviewing([forbidden, file("* @alice\n")], (r) => r.codeOwners(repo()));
      expect(yield* passed.effect).toMatchObject(Option.some({ lines: [["*", ["@alice"]]] }));
    }),
  );

  it.effect(
    "fail at once on GitHub's rate limit, for the caller, rather than pass a place over",
    () =>
      Effect.gen(function* () {
        const { effect, calls } = withReviewing(
          [[403, "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 9007199254740991\r\n", "{}"]],
          (r) => Effect.flip(r.codeOwners(repo())),
        );
        expect(yield* effect).toMatchObject({
          _tag: "GitHubRateLimited",
          until: expect.anything(),
        });
        expect(calls).toHaveLength(1);
      }),
  );

  it.effect(
    "are an empty file's when the first place that has one is empty: the search stops",
    () =>
      Effect.gen(function* () {
        const { effect, calls } = withReviewing([file("")], (r) => r.codeOwners(repo()));
        expect(yield* effect).toEqual(Option.some({ branch: "main", lines: [] }));
        expect(calls).toHaveLength(1);
      }),
  );
});
