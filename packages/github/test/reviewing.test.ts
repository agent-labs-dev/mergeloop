// What the agent's review reads of a PR, against the fake: each read's requests, and what it
// makes of GitHub's answers, as `threads_marked`, `files_changed`, `can_write` and the review's
// `codeowners` of the Rust read them.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Tokens } from "../src/auth/Tokens.ts";
import { GitHubFailed, GitHubNotFound } from "../src/errors.ts";
import { CODEOWNERS, Reviewing, THREAD_COMMENTS, THREADS } from "../src/Reviewing.ts";
import { appLayer } from "./support/app.ts";
import { INSTALLATION_TOKEN, repo, type Scripted, scripted } from "./support/fake.ts";

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];

const layerOver = (http: Layer.Layer<HttpClient.HttpClient>) =>
  Reviewing.layer.pipe(
    Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
    Layer.provide(appLayer(http)),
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

/** A comment, by this App's bot unless `login` names another, as GraphQL names an author. */
const comment = (
  databaseId: number,
  body: string,
  login: string | null = "mergeloop",
  type = login === "mergeloop" ? "Bot" : "User",
) => ({
  databaseId,
  body,
  author: login === null ? null : { __typename: type, login },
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
  it.effect(
    "are MergeLoop's own, started by its bot, each with its first comment and its last reply",
    () =>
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
              // A mark in a thread a person started, another App's, or a person named as the App's
              // bot: none is MergeLoop's.
              thread(
                "T6",
                [comment(61, `${MARK}y -->`, "eve")],
                [comment(61, `${MARK}y -->`, "eve")],
              ),
              thread("T7", [comment(71, `${MARK}y -->`, "other", "Bot")], [], "alice"),
              thread("T8", [comment(81, `${MARK}y -->`, "mergeloop", "User")], [], "alice"),
              thread("T9", [comment(91, `${MARK}y -->`, null)], [], "alice"),
            ]),
            ok({ slug: "mergeloop" }),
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
        // The bot's login, read once.
        expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /graphql", "GET /app"]);
        expect(THREADS).toContain(
          "first: comments(first: 1) { nodes { databaseId body author { __typename login } } }",
        );
        expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({
          query: expect.stringContaining("reviewThreads(first: 100, after: $after)"),
          variables: { owner: "o", name: "r", number: 7 },
        });
        expect(THREADS).toContain("last: comments(last: 1)");
      }),
  );

  it.effect("are read past the first hundred, a page at a time, to the last", () =>
    Effect.gen(function* () {
      const page = (nodes: ReadonlyArray<unknown>, endCursor: string | null) =>
        ok({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: endCursor !== null, endCursor },
                  nodes,
                },
              },
            },
          },
        });
      const ours = (id: string, n: number) =>
        thread(id, [comment(n, `${MARK}t${n} -->`)], [comment(n, `${MARK}t${n} -->`)]);
      const { effect, calls } = withReviewing(
        [
          page([ours("A1", 1), ours("A2", 2)], "c1"),
          page([ours("B1", 3)], null),
          ok({ slug: "mergeloop" }),
        ],
        (r) => r.threadsMarked(repo(), 7, [MARK]),
      );
      expect((yield* effect).map((t) => t.id)).toEqual(["A1", "A2", "B1"]);
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        "POST /graphql",
        "POST /graphql",
        "GET /app",
      ]);
      expect(calls.map((c) => (c.body ? JSON.parse(c.body).variables?.after : "none"))).toEqual([
        null,
        "c1",
        "none",
      ]);
      // A cursor that comes again, or a next page with none: a failure, never a short answer.
      const again = withReviewing([page([ours("A1", 1)], "c1"), page([ours("B1", 3)], "c1")], (r) =>
        Effect.flip(r.threadsMarked(repo(), 7, [MARK])),
      );
      expect((yield* again.effect)._tag).toBe("GitHubFailed");
      // An empty page that says more follow, or more with no cursor: a failure.
      const empty = withReviewing([page([], "c1")], (r) =>
        Effect.flip(r.threadsMarked(repo(), 7, [MARK])),
      );
      expect((yield* empty.effect)._tag).toBe("GitHubFailed");
      const uncursored = withReviewing(
        [
          ok({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: true, endCursor: null },
                    nodes: [ours("A1", 1)],
                  },
                },
              },
            },
          }),
        ],
        (r) => Effect.flip(r.threadsMarked(repo(), 7, [MARK])),
      );
      expect((yield* uncursored.effect)._tag).toBe("GitHubFailed");
      // At most 50 pages.
      const endless = withReviewing(
        Array.from({ length: 50 }, (_, i) => page([ours(`P${i}`, i)], `c${i}`)),
        (r) => Effect.flip(r.threadsMarked(repo(), 7, [MARK])),
      );
      expect(yield* endless.effect).toMatchObject({ _tag: "GitHubFailed" });
      expect(endless.calls).toHaveLength(50);
    }),
  );

  it.effect("name a reply's writer only where a person wrote it, whatever login a bot bears", () =>
    Effect.gen(function* () {
      const opener = (id: number) => comment(id, `${MARK}retry loop -->`);
      const { effect } = withReviewing(
        [
          threads([
            thread("T1", [opener(11)], [comment(12, "change it", "alice", "Bot")]),
            thread("T2", [opener(21)], [comment(22, "change it", "alice", "Mannequin")]),
            thread("T3", [opener(31)], [comment(32, "change it", "alice")]),
          ]),
          ok({ slug: "mergeloop" }),
        ],
        (r) => r.threadsMarked(repo(), 7, [MARK]),
      );
      expect((yield* effect).map((t) => Option.getOrUndefined(t.reply)?.login)).toEqual([
        "",
        "",
        "alice",
      ]);
      expect(THREADS).toContain(
        "last: comments(last: 1) { nodes { databaseId body author { __typename login } } }",
      );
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

  it.effect("are none where no place has them; a place GitHub cannot read fails the read", () =>
    Effect.gen(function* () {
      const none = withReviewing([file(null), file(null), file(null)], (r) => r.codeOwners(repo()));
      expect(yield* none.effect).toEqual(Option.none());
      expect(none.calls.map((c) => JSON.parse(c.body).variables.path)).toEqual([...CODEOWNERS]);
      const forbidden = ok({
        data: null,
        errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }],
      });
      // Never a later place's file in its stead: the read fails where GitHub could not say, and
      // the next place is not asked.
      const failed = withReviewing([forbidden], (r) => Effect.flip(r.codeOwners(repo())));
      expect(yield* failed.effect).toMatchObject({ _tag: "GitHubFailed" });
      expect(failed.calls).toHaveLength(1);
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

describe("what the post of a review reads", () => {
  const by = (databaseId: number, body: string, typename: string, login: string | null) => ({
    databaseId,
    body,
    author: login === null ? null : { __typename: typename, login },
  });
  const commented = (
    id: string,
    first: ReadonlyArray<unknown>,
    rest: ReadonlyArray<unknown>,
    resolved = false,
  ) => ({ id, isResolved: resolved, first: { nodes: first }, rest: { nodes: rest } });
  const APP = ok({ slug: "mergeloop" });

  it.effect("every thread with each comment, and whether this App's bot wrote it", () =>
    Effect.gen(function* () {
      const opener = by(11, "a finding", "Bot", "mergeloop");
      const { effect, calls, lines } = withReviewing(
        [
          threads([
            // Started by the bot: its first comment is also the first of its last 99.
            commented(
              "T1",
              [opener],
              [
                opener,
                by(12, "a person's", "User", "ada"),
                by(13, "the bot again", "Bot", "MergeLoop[bot]"),
                by(14, "another App's", "Bot", "other"),
                by(15, "a user named as the App", "User", "mergeloop"),
                by(16, "a ghost's", "Bot", null),
              ],
              true,
            ),
            // Started by a person.
            commented("T2", [by(21, "a person's thread", "User", "ada")], []),
            // An opener GitHub no longer has.
            commented("T3", [], [by(32, "a reply", "Bot", "mergeloop")]),
          ]),
          APP,
        ],
        (r) => r.threadComments(repo(), 7),
      );
      expect(yield* effect).toEqual([
        {
          id: "T1",
          resolved: true,
          commentId: 11,
          comments: [
            { body: "a finding", ours: true },
            { body: "a person's", ours: false },
            { body: "the bot again", ours: true },
            { body: "another App's", ours: false },
            { body: "a user named as the App", ours: false },
            { body: "a ghost's", ours: false },
          ],
        },
        {
          id: "T2",
          resolved: false,
          commentId: 21,
          comments: [{ body: "a person's thread", ours: false }],
        },
      ]);
      // The bot's login, read once.
      expect(lines()).toEqual(["POST /graphql", "GET /app"]);
      expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({
        query: expect.stringContaining("first: comments(first: 1)"),
        variables: { owner: "o", name: "r", number: 7 },
      });
      expect(THREAD_COMMENTS).toContain("rest: comments(last: 99)");
    }),
  );

  it.effect("no bot among the comments: the bot's login is not read", () =>
    Effect.gen(function* () {
      const { effect, lines } = withReviewing(
        [threads([commented("T2", [by(21, "a person's thread", "User", "ada")], [])])],
        (r) => r.threadComments(repo(), 7),
      );
      expect(yield* effect).toEqual([
        {
          id: "T2",
          resolved: false,
          commentId: 21,
          comments: [{ body: "a person's thread", ours: false }],
        },
      ]);
      expect(lines()).toEqual(["POST /graphql"]);
    }),
  );

  it.effect("the threads of a PR GitHub has not: not found, naming the PR", () =>
    Effect.gen(function* () {
      const { effect } = withReviewing([ok({ data: { repository: { pullRequest: null } } })], (r) =>
        r.threadComments(repo(), 7),
      );
      const out = yield* Effect.flip(effect);
      expect(out).toBeInstanceOf(GitHubNotFound);
      expect(out instanceof GitHubNotFound && out.pr).toBe(7);
    }),
  );

  it.effect(
    "every page of threads, by its cursor; differs from the Rust on purpose, which read 100",
    () =>
      Effect.gen(function* () {
        const page = (nodes: ReadonlyArray<unknown>, next: string | null) =>
          ok({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: next !== null, endCursor: next },
                    nodes,
                  },
                },
              },
            },
          });
        const many = Array.from({ length: 100 }, (_, n) =>
          commented(`T${n}`, [by(n + 1, "a person's", "User", "ada")], []),
        );
        const { effect, calls, lines } = withReviewing(
          [
            page(many, "c1"),
            page([commented("T100", [by(101, "the last", "User", "ada")], [])], null),
          ],
          (r) => r.threadComments(repo(), 7),
        );
        const threads = yield* effect;
        expect(threads).toHaveLength(101);
        expect(threads[100]).toEqual({
          id: "T100",
          resolved: false,
          commentId: 101,
          comments: [{ body: "the last", ours: false }],
        });
        expect(lines()).toEqual(["POST /graphql", "POST /graphql"]);
        expect(calls.map((c) => JSON.parse(c.body).variables.after)).toEqual([null, "c1"]);
        // 100 a page, each comment's author's type asked for, the first comment's too.
        expect(THREAD_COMMENTS).toContain("reviewThreads(first: 100, after: $after)");
        expect(THREAD_COMMENTS.match(/author \{ __typename login \}/g)).toHaveLength(2);
      }),
  );

  it.effect("a page whose cursor came before fails, naming it: no loop", () =>
    Effect.gen(function* () {
      const page = ok({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: true, endCursor: "c1" },
                nodes: [commented("T1", [by(1, "a person's", "User", "ada")], [])],
              },
            },
          },
        },
      });
      const { effect, lines } = withReviewing([page, page], (r) => r.threadComments(repo(), 7));
      const out = yield* Effect.flip(effect);
      expect(out instanceof GitHubFailed && out.reason).toContain('the cursor "c1" came again');
      expect(lines()).toEqual(["POST /graphql", "POST /graphql"]);
    }),
  );

  it.effect("the threads of a PR GitHub has not, as GitHub answers: not found, naming the PR", () =>
    Effect.gen(function* () {
      const { effect } = withReviewing(
        [
          ok({
            data: { repository: { pullRequest: null } },
            errors: [
              {
                type: "NOT_FOUND",
                path: ["repository", "pullRequest"],
                message: "Could not resolve to a PullRequest with the number of 7.",
              },
            ],
          }),
        ],
        (r) => r.threadComments(repo(), 7),
      );
      const out = yield* Effect.flip(effect);
      expect(out).toBeInstanceOf(GitHubNotFound);
      expect(out instanceof GitHubNotFound && out.pr).toBe(7);
    }),
  );

  it.effect("more than 50 pages of reviews fails, naming it", () =>
    Effect.gen(function* () {
      const full = ok(
        Array.from({ length: 100 }, (_, n) => ({
          id: n,
          state: "COMMENTED",
          body: "a person's",
          user: { type: "User", login: "ada" },
        })),
      );
      const { effect, lines } = withReviewing(
        Array.from({ length: 50 }, () => full),
        (r) => r.ourReviews(repo(), 7),
      );
      const out = yield* Effect.flip(effect);
      expect(out instanceof GitHubFailed && out.reason).toContain("more than 50 pages");
      expect(lines()).toHaveLength(50);
    }),
  );

  it.effect(
    "the bodies of the reviews this App's bot wrote, and who else reviewed, page by page",
    () =>
      Effect.gen(function* () {
        const review = (
          body: string | null,
          type: string,
          login: string | null,
          extra: { commit_id?: string; state?: string } = {},
        ) => ({
          id: 1,
          state: "COMMENTED",
          commit_id: "c1",
          body,
          user: login === null ? null : { type, login },
          ...extra,
        });
        const full = Array.from({ length: 100 }, (_, n) =>
          review(`a person's ${n}`, "User", "ada"),
        );
        const { effect, lines } = withReviewing(
          [
            ok([review("first", "Bot", "mergeloop[bot]"), ...full.slice(1)]),
            APP,
            ok([
              review("another App's", "Bot", "other[bot]", { commit_id: "c2", state: "DISMISSED" }),
              review(null, "Bot", "MERGELOOP[bot]"),
              review("by its slug alone", "Bot", "mergeloop"),
              // One whose user GitHub no longer has: no one's, not listed.
              review("a ghost's", "User", null),
            ]),
          ],
          (r) => r.ourReviews(repo(), 7),
        );
        // REST names the bot `<slug>[bot]`, in any case.
        const read = yield* effect;
        expect(read.ours).toEqual(["first", ""]);
        // Every other review, by whom, on which commit, in what state: a person's 99, another
        // App's, a bot named by its slug alone.
        expect(read.others).toHaveLength(101);
        expect(read.others[0]).toEqual({ login: "ada", commitId: "c1", state: "COMMENTED" });
        expect(read.others.slice(-2)).toEqual([
          { login: "other[bot]", commitId: "c2", state: "DISMISSED" },
          { login: "mergeloop", commitId: "c1", state: "COMMENTED" },
        ]);
        expect(lines()).toEqual([
          "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
          "GET /app",
          "GET /repos/o/r/pulls/7/reviews?per_page=100&page=2",
        ]);
      }),
  );

  it.effect("the PR's first file, or none", () =>
    Effect.gen(function* () {
      const some = withReviewing([ok([{ filename: "src/a.rs" }])], (r) => r.firstFile(repo(), 7));
      expect(yield* some.effect).toEqual(Option.some("src/a.rs"));
      expect(some.lines()).toEqual(["GET /repos/o/r/pulls/7/files?per_page=1"]);
      const none = withReviewing([ok([])], (r) => r.firstFile(repo(), 7));
      expect(yield* none.effect).toEqual(Option.none());
    }),
  );
});
