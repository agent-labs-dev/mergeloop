// `get_agent_review` and `retry_agent_review` through the app (`crates/web/src/review.rs`
// `agent_review` and `retry_agent_review`; the Rust's test of the retry by name). A review lives in
// its repo's object: the world's `reviews` stand in for that object's `ReviewStore`.
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review } from "@mergeloop/core";
import type { ReviewRecord } from "@mergeloop/store";
import { Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AUTHOR_REVIEW_RETRIES } from "../src/agentReview.ts";
import { FakeGitHub } from "./fakeGitHub.ts";
import { headersOf } from "./routes.ts";
import { known } from "./seed.ts";
import { type AppOptions, app, github, req, session } from "./support.ts";
import { seed } from "./walk.ts";

const ADA = { login: "ada", type: "User" } as const;
/** The head GitHub serves for #7 now: the fake's, for a branch it holds no commit of. */
const HEAD = "h";
const REVIEW = "/api/w/1/repos/o/r/pulls/7/agent-review";
const RETRY = `${REVIEW}/retry`;

const decodeJudged = Schema.decodeUnknownSync(Review.Judged);
const judged = (id: string, o: Record<string, unknown> = {}) =>
  decodeJudged({
    id,
    kind: "security",
    title: `finding ${id}`,
    file: "a.rs",
    line: 3,
    confidence: 60,
    lean: "change",
    finding: "f",
    asked: false,
    bar: 90,
    ...o,
  });

/** A review of #7's `head`, failed unless said otherwise. */
const review = (id: number, head: string, o: Partial<ReviewRecord> = {}): ReviewRecord => ({
  id,
  number: 7 as PrNumber,
  headSha: head,
  sinceHead: Option.none(),
  diffId: Option.none(),
  trunk: Option.none(),
  status: "failed",
  claim: 1,
  ends: 1,
  error: Option.some("the agent crashed"),
  refused: false,
  ranOut: Option.none(),
  attempts: 0,
  summary: "",
  findings: [],
  asked: [],
  answers: new Map(),
  answeredBy: Option.none(),
  note: "",
  questions: [],
  waitedSecs: Option.none(),
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  ...o,
});

/** GitHub as the world's, with #7 Ada's and its head as `HEAD`; `ghs_bot` an App's token. */
const world = (reviews: Array<ReviewRecord>, o: AppOptions = {}, base = "main") =>
  app({
    repo: new FakeGitHub({
      pulls: [{ number: 7, head: "b", base, title: "t", body: "", user: ADA }],
    }),
    reviews,
    github: (call) => {
      if (call.path === "/repos/o/r/git/ref/pull/7/head")
        return [200, "", JSON.stringify({ object: { sha: HEAD } })];
      if (call.token === "ghs_bot" && call.path === "/repos/o/r")
        return [200, "", JSON.stringify({ id: 501, full_name: "o/r", permissions: {} })];
      if (call.token === "ghs_bot" && call.path === "/rate_limit") return [200, "", "{}"];
      if (call.token === "ghs_bot" && call.path === "/user")
        return [403, "", '{"message":"Resource not accessible by integration"}'];
      return github(call);
    },
    ...o,
  });

const as = (method: string, path: string, who: Record<string, string> = headersOf("user")) =>
  req(method, path, { headers: who });

describe("crates/web/src/review.rs agent_review", () => {
  it.effect("is null before the PR's first review, GitHub not asked for its head", () => {
    const a = world([]);
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(as("GET", REVIEW));
        expect([res.status, res.text]).toEqual([200, "null"]);
        expect(a.repo.calls.some((c) => c.path.includes("/git/ref/pull/"))).toBe(false);
      }),
    );
  });

  it.effect(
    "is the review of the head GitHub serves now, not a newer row's of another head",
    () => {
      const findings = [
        judged("f1"),
        judged("f2", { sent_back: true }),
        judged("f3", { asked: true, bar: "always_ask" }),
      ];
      const a = world([
        review(1, HEAD, { status: "changes", error: Option.none(), findings }),
        review(2, "later"),
      ]);
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const res = yield* a.fetch(as("GET", REVIEW));
          expect(res.status).toBe(200);
          const view = JSON.parse(res.text) as {
            head_sha: string;
            status: string;
            error: string | null;
            findings: Array<{ id: string; bar: unknown; file: string | null; line: number | null }>;
          };
          expect([view.head_sha, view.status, view.error]).toEqual([HEAD, "changes", null]);
          // What it asks first, then what it sent back, then the rest: the Rust's order.
          expect(view.findings.map((f) => [f.id, f.bar])).toEqual([
            ["f3", "always_ask"],
            ["f2", 90],
            ["f1", 90],
          ]);
          expect([view.findings[0]?.file, view.findings[0]?.line]).toEqual(["a.rs", 3]);
        }),
      );
    },
  );

  it.effect(
    "of a repo whose queue does not run is null, no object asked (differs from the Rust on purpose)",
    () => {
      const a = world([review(1, HEAD)]);
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          // Our row of `o/r` says its queue does not run.
          yield* known(1, 501, "o/r");
          yield* (yield* Workspaces).setHasConfig(
            1,
            { repoId: 501, name: Option.getOrThrow(RepoName.parse("o/r")) },
            false,
            0,
          );
          const res = yield* a.fetch(as("GET", REVIEW));
          expect([res.status, res.text]).toEqual([200, "null"]);
          expect(a.lanes).toEqual([]);
        }),
      );
    },
  );
});

describe("crates/web/src/review.rs retry_agent_review", () => {
  const retried = (reviews: Array<ReviewRecord>, who?: Record<string, string>) => {
    const a = world(reviews);
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        yield* session("bob", { login: "bob" });
        const res = yield* a.fetch(as("POST", RETRY, who));
        return { status: res.status, text: res.text, retried: [...a.retried] };
      }),
    );
  };

  it.effect("a_review_retry_that_cannot_help_or_whose_caller_names_no_user_says_why", () =>
    Effect.gen(function* () {
      const bot = { authorization: "Bearer ghs_bot" };
      // Refused, the agent's answer is the same whoever asks.
      const refused = review(1, HEAD, {
        refused: true,
        error: Option.some("The PR changes 345 files, more than the agent reviews (150)."),
      });
      expect(yield* retried([refused], bot)).toEqual({
        status: 400,
        text: "The agent does not review this PR, and a retry gives the same answer: The PR changes 345 files, more than the agent reviews (150).",
        retried: [],
      });
      // A retry that could help needs the author, whom an installation token cannot name.
      const bySignIn = yield* retried([review(1, HEAD)], bot);
      expect(bySignIn.status).toBe(403);
      expect(bySignIn.text).toContain("names no GitHub user");
      // Signed in, the author is who they signed in as.
      const author = yield* retried([review(1, HEAD)]);
      expect([author.status, author.retried]).toEqual([200, [`501 #7 ${HEAD}`]]);
      expect((JSON.parse(author.text) as { status: string }).status).toBe("pending");
    }),
  );

  it.effect("ran out of its time or turns: a retry on the same budget fails the same way", () =>
    Effect.gen(function* () {
      const ranOut = review(1, HEAD, {
        ranOut: Option.some(
          Schema.decodeUnknownSync(Review.RanOut)({
            limit: "turns",
            budget: {
              provider: "anthropic",
              model: "claude-x",
              effort: "high",
              depth: "standard",
              timeout_secs: 600,
              max_turns: 40,
            },
          }),
        ),
      });
      const res = yield* retried([ranOut]);
      expect([res.status, res.text, res.retried]).toEqual([
        400,
        "the review went over its 40 turns, by claude-x at high effort and standard depth, and a retry on the same budget fails the same way. A human reviews it on GitHub instead.",
        [],
      ]);
    }),
  );

  it.effect(
    "only a failed review of the exact head GitHub serves now, by its author, within the bound",
    () =>
      Effect.gen(function* () {
        const none = yield* retried([review(1, "older")]);
        expect([none.status, none.text]).toEqual([
          400,
          "There is no failed review for the current head.",
        ]);
        const approved = yield* retried([review(1, HEAD, { status: "approved" })]);
        expect([approved.status, approved.text]).toEqual([
          400,
          "The current review is not a failed review the agent can run again: read why with `get_agent_review`.",
        ]);
        const bob = yield* retried([review(1, HEAD)], { cookie: "mp_session=bob" });
        expect([bob.status, bob.text, bob.retried]).toEqual([
          403,
          "Only the pull request author may retry its review.",
          [],
        ]);
        const spent = yield* retried([review(1, HEAD, { attempts: AUTHOR_REVIEW_RETRIES })]);
        expect([spent.status, spent.text]).toEqual([
          409,
          "The review retry limit has been reached.",
        ]);
      }),
  );
});

/** A world whose #7 was opened by `author`. */
const authoredBy = (
  reviews: Array<ReviewRecord>,
  author: { login: string; type: "User" | "Bot" },
) =>
  world(reviews, {
    repo: new FakeGitHub({
      pulls: [{ number: 7, head: "b", base: "main", title: "t", body: "", user: author }],
    }),
  });

/** A retry of #7 in `a`, its repo's queue on, signed in or with `who`. */
const retryIn = (a: ReturnType<typeof world>, who?: Record<string, string>) =>
  a.run(
    Effect.gen(function* () {
      yield* seed;
      yield* known(1, 501, "o/r");
      const res = yield* a.fetch(as("POST", RETRY, who));
      return { status: res.status, text: res.text, retried: [...a.retried] };
    }),
  );

describe("the retry's rules, each pinned", () => {
  it.effect("is bounded at three runs of one head", () =>
    Effect.gen(function* () {
      expect(AUTHOR_REVIEW_RETRIES).toBe(3);
      const third = yield* retryIn(world([review(1, HEAD, { attempts: 2 })]));
      expect(third.status).toBe(200);
      const fourth = yield* retryIn(world([review(1, HEAD, { attempts: 3 })]));
      expect([fourth.status, fourth.text]).toEqual([
        409,
        "The review retry limit has been reached.",
      ]);
    }),
  );

  it.effect(
    "never answers findings or bypasses a human: one sent back, or asking one, is no retry",
    () =>
      Effect.gen(function* () {
        for (const status of ["changes", "asks"] as const) {
          const r = yield* retryIn(world([review(1, HEAD, { status, error: Option.none() })]));
          expect([status, r.status, r.retried]).toEqual([status, 400, []]);
          expect(r.text).toContain("not a failed review the agent can run again");
        }
      }),
  );

  it.effect("ran out of its time: a retry on the same budget fails the same way", () =>
    Effect.gen(function* () {
      const ranOut = review(1, HEAD, {
        ranOut: Option.some(
          Schema.decodeUnknownSync(Review.RanOut)({
            limit: "time",
            budget: {
              provider: "anthropic",
              model: "claude-x",
              effort: "high",
              depth: "standard",
              timeout_secs: 600,
              max_turns: 40,
            },
          }),
        ),
      });
      const r = yield* retryIn(world([ranOut]));
      expect([r.status, r.text]).toEqual([
        400,
        "the review ran out of its 10 minutes, by claude-x at high effort and standard depth, and a retry on the same budget fails the same way. A human reviews it on GitHub instead.",
      ]);
    }),
  );

  it.effect("the author with their own bare token may retry", () =>
    Effect.gen(function* () {
      // `ghp_y` is `y` to GitHub.
      const r = yield* retryIn(authoredBy([review(1, HEAD)], { login: "y", type: "User" }), {
        authorization: "Bearer ghp_y",
      });
      expect([r.status, r.retried]).toEqual([200, [`501 #7 ${HEAD}`]]);
    }),
  );

  it.effect(
    "a bot's PR has no author to retry it, whatever a person's login (differs from the Rust on purpose)",
    () =>
      Effect.gen(function* () {
        // A bot GitHub names `ada`, as the signed-in person is.
        const r = yield* retryIn(authoredBy([review(1, HEAD)], { login: "ada", type: "Bot" }));
        expect([r.status, r.text, r.retried]).toEqual([
          403,
          "Only the pull request author may retry its review.",
          [],
        ]);
      }),
  );

  it.effect("asks GitHub nothing for a repo whose queue does not run", () => {
    const a = world([review(1, HEAD)]);
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* (yield* Workspaces).setHasConfig(
          1,
          { repoId: 501, name: Option.getOrThrow(RepoName.parse("o/r")) },
          false,
          0,
        );
        const res = yield* a.fetch(as("POST", RETRY));
        expect([res.status, res.text]).toEqual([
          400,
          "There is no failed review for the current head.",
        ]);
        expect(a.repo.calls.filter((c) => c.path === "/graphql")).toEqual([]);
      }),
    );
  });

  it.effect(
    "a PR GitHub does not know is 404 (differs from the Rust on purpose, whose is a 500)",
    () =>
      Effect.gen(function* () {
        const a = world([review(1, HEAD)]);
        const res = yield* a.run(
          Effect.gen(function* () {
            yield* seed;
            yield* known(1, 501, "o/r");
            return yield* a.fetch(as("POST", "/api/w/1/repos/o/r/pulls/9/agent-review/retry"));
          }),
        );
        expect([res.status, res.text]).toEqual([404, "No PR #9 in o/r."]);
      }),
  );
});

describe("the object a review is read from", () => {
  it.effect("is the judged id's: 501's, asked by its id", () => {
    const a = world([review(1, HEAD)]);
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(as("GET", REVIEW));
        expect((JSON.parse(res.text) as { head_sha: string }).head_sha).toBe(HEAD);
        expect(a.lanes).toEqual([501, 501]);
      }),
    );
  });

  it.effect(
    "with a name reused: GitHub lists another repo at it, so nothing of our row's repo's review is read",
    () => {
      const a = world([review(1, HEAD)], {
        github: (call) =>
          call.path.startsWith("/user/installations/1/repositories")
            ? [
                200,
                "",
                JSON.stringify({
                  total_count: 1,
                  repositories: [{ id: 1501, full_name: "o/r", private: false }],
                }),
              ]
            : github(call),
      });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          // Our row keeps 501 at `o/r`, its queue on; its object keeps the review.
          yield* known(1, 501, "o/r");
          const res = yield* a.fetch(as("GET", REVIEW));
          expect([res.status, res.text]).toEqual([200, "null"]);
          expect(a.lanes).toEqual([]);
        }),
      );
    },
  );
});

describe("the review's view, each part a real value", () => {
  it.effect(
    "a finding's issue, evidence and verification; the review's answers and questions",
    () =>
      Effect.gen(function* () {
        const finding = judged("f1", {
          lean: "pre_existing",
          evidence: {
            command: "pnpm test",
            files: ["a.test.ts"],
            patch: "p",
            output: "o",
            failed: true,
          },
          verified: {
            needed: 2,
            votes: [
              { verdict: "holds", why: "w" },
              { verdict: "holds", why: "x" },
            ],
          },
        });
        const a = world([
          review(1, HEAD, {
            status: "asks",
            error: Option.none(),
            findings: [finding],
            answers: new Map([["f1", { call: "change", note: "do it" } as const]]),
            answeredBy: Option.some("ada"),
            questions: [
              {
                id: "q1",
                finding: "f1",
                question: "why?",
                by: "ada",
                answer: Option.some("because"),
                error: Option.none(),
              },
            ],
          }),
        ]);
        const view = yield* a.run(
          Effect.gen(function* () {
            yield* seed;
            yield* known(1, 501, "o/r");
            return JSON.parse((yield* a.fetch(as("GET", REVIEW))).text) as {
              findings: Array<{
                issue: string | null;
                evidence: unknown;
                verified: unknown;
              }>;
              answers: unknown;
              answered_by: string;
              questions: unknown;
            };
          }),
        );
        const f = view.findings[0];
        expect(f?.issue).toMatch(/^https:\/\/github\.com\/o\/r\/issues\/new\?/);
        expect(f?.evidence).toEqual({
          command: "pnpm test",
          files: ["a.test.ts"],
          patch: "p",
          output: "o",
          failed: true,
        });
        expect(f?.verified).toEqual({
          needed: 2,
          upheld: true,
          votes: [
            { verdict: "holds", why: "w" },
            { verdict: "holds", why: "x" },
          ],
        });
        expect([view.answers, view.answered_by]).toEqual([
          [{ finding: "f1", call: "change", note: "do it" }],
          "ada",
        ]);
        expect(view.questions).toEqual([
          { id: "q1", finding: "f1", question: "why?", by: "ada", answer: "because", error: null },
        ]);
      }),
  );

  it.effect("findings sort as the Rust's: asked and sent back before asked only", () =>
    Effect.gen(function* () {
      const a = world([
        review(1, HEAD, {
          status: "asks",
          error: Option.none(),
          findings: [
            judged("rest"),
            judged("sent", { sent_back: true }),
            judged("asked", { asked: true }),
            judged("both", { asked: true, sent_back: true }),
          ],
        }),
      ]);
      const ids = yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const v = JSON.parse((yield* a.fetch(as("GET", REVIEW))).text) as {
            findings: Array<{ id: string }>;
          };
          return v.findings.map((f) => f.id);
        }),
      );
      expect(ids).toEqual(["both", "asked", "sent", "rest"]);
    }),
  );
});

describe("a retry of a review's given-up post", () => {
  /** A review of #7's head that sent changes back, its post as `post` says. */
  const sentBack = (o: Partial<ReviewRecord> = {}): ReviewRecord =>
    review(1, HEAD, { status: "changes", error: Option.none(), ...o });
  const givenUp = { postEnded: "given_up" } as const;
  /** A retry of #7 in `a`, its repo's queue on, Bob signed in too, as `who` or the author. */
  const retryAs = (a: ReturnType<typeof world>, who?: Record<string, string>) =>
    a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        yield* session("bob", { login: "bob" });
        const res = yield* a.fetch(as("POST", RETRY, who));
        return { status: res.status, text: res.text, retried: [...a.retried] };
      }),
    );
  const POSTED = `post 501 #7 ${HEAD}`;
  const RAN = `501 #7 ${HEAD}`;
  const ranOut = Option.some(
    Schema.decodeUnknownSync(Review.RanOut)({
      limit: "turns",
      budget: {
        provider: "anthropic",
        model: "claude-x",
        effort: "high",
        depth: "standard",
        timeout_secs: 600,
        max_turns: 40,
      },
    }),
  );

  it.effect(
    "differs from the Rust on purpose: a review it cannot run again, its post given up, has its post owed again, nothing run",
    () =>
      Effect.gen(function* () {
        const cannotRun: ReadonlyArray<readonly [string, Partial<ReviewRecord>]> = [
          ["changes", { status: "changes", error: Option.none() }],
          ["asks", { status: "asks", error: Option.none() }],
          ["approved", { status: "approved", error: Option.none() }],
          ["failed, refused", { status: "failed", refused: true }],
          ["failed, ran out", { status: "failed", ranOut }],
        ];
        for (const [what, o] of cannotRun) {
          const reviews = [review(1, HEAD, { ...o, ...givenUp })];
          const before = reviews[0];
          const r = yield* retryAs(world(reviews));
          expect([r.status, r.retried], what).toEqual([200, [POSTED]]);
          // Its post owed again, its round on, a retry spent: the review itself as it was.
          const after = reviews[0];
          expect(
            [after?.postDue, after?.postEnded, after?.postRound, after?.attempts],
            what,
          ).toEqual([true, undefined, 1, 1]);
          expect([after?.status, after?.findings, after?.error], what).toEqual([
            before?.status,
            before?.findings,
            before?.error,
          ]);
        }
      }),
  );

  // A review is of the PR on the branch it merges into: one made for another is no review to
  // retry here, whoever asks, and no retry is spent. One from before the branch was kept is.
  it.effect("a review made for another branch than the PR merges into: 400, nothing spent", () =>
    Effect.gen(function* () {
      for (const r of [review(1, HEAD), sentBack(givenUp)]) {
        const reviews = [{ ...r, trunk: Option.some("release") }];
        const before = JSON.stringify(reviews);
        const out = yield* retryAs(world(reviews));
        expect([out.status, out.text, out.retried]).toEqual([
          400,
          "Its review was made for `release`, not `main`, the branch the PR merges into now: push a new commit to have it reviewed for `main`.",
          [],
        ]);
        expect(JSON.stringify(reviews)).toBe(before);
      }
      for (const trunk of [Option.some("main"), Option.none()]) {
        const out = yield* retryAs(world([review(1, HEAD, { trunk })]));
        expect([out.status, out.retried]).toEqual([200, [RAN]]);
      }
      // Asked of the branch it merges into: a review made for it runs again, its post too.
      const onRelease = { trunk: Option.some("release") };
      const ran = yield* retryAs(world([review(1, HEAD, onRelease)], {}, "release"));
      expect([ran.status, ran.retried]).toEqual([200, [RAN]]);
      const posted = yield* retryAs(world([sentBack({ ...givenUp, ...onRelease })], {}, "release"));
      expect([posted.status, posted.retried]).toEqual([200, [`post ${RAN}`]]);
    }),
  );

  it.effect("a failed review it can run again is run again, whatever its post", () =>
    Effect.gen(function* () {
      for (const post of [
        { postEnded: "given_up" },
        { postEnded: "dropped" },
        { postDue: true },
        {},
      ] as const) {
        const reviews = [review(1, HEAD, post)];
        const r = yield* retryAs(world(reviews));
        expect([r.status, r.retried], JSON.stringify(post)).toEqual([200, [RAN]]);
        expect(reviews[0]?.status, JSON.stringify(post)).toBe("pending");
      }
    }),
  );

  it.effect(
    "its post owed already, or dropped as its PR left the queue: 400 whoever asks, nothing written",
    () =>
      Effect.gen(function* () {
        for (const [post, text] of [
          [{ postDue: true }, "Its review's post is owed already: MergeLoop posts it on its own."],
          [{ postEnded: "dropped" }, "Its review's post goes out once the PR is queued again."],
        ] as const) {
          const reviews = [sentBack(post)];
          const before = JSON.stringify(reviews);
          const r = yield* retryAs(world(reviews), { cookie: "mp_session=bob" });
          expect([r.status, r.text, r.retried]).toEqual([400, text, []]);
          expect(JSON.stringify(reviews)).toBe(before);
        }
      }),
  );

  it.effect("its post neither given up, owed nor dropped, or a person answered it: as before", () =>
    Effect.gen(function* () {
      for (const reviews of [
        [sentBack()],
        [sentBack({ ...givenUp, answeredBy: Option.some("mona") })],
      ]) {
        const r = yield* retryAs(world(reviews));
        expect([r.status, r.text, r.retried]).toEqual([
          400,
          "The current review is not a failed review the agent can run again: read why with `get_agent_review`.",
          [],
        ]);
      }
    }),
  );

  /** Its author, another user, and an App's installation token. */
  const CALLERS: ReadonlyArray<Record<string, string> | undefined> = [
    undefined,
    { cookie: "mp_session=bob" },
    { authorization: "Bearer ghs_bot" },
  ];

  it.effect("the PR closed: 400 whoever asks, before its author is checked, nothing written", () =>
    Effect.gen(function* () {
      for (const who of CALLERS) {
        const gh = new FakeGitHub({
          pulls: [{ number: 7, head: "b", base: "main", title: "t", body: "", user: ADA }],
        });
        for (const p of gh.pulls) p.open = false;
        const reviews = [sentBack(givenUp)];
        const shut = yield* retryAs(world(reviews, { repo: gh }), who);
        expect([shut.status, shut.text, shut.retried], JSON.stringify(who)).toEqual([
          400,
          "The PR is closed: reopen it and queue it, then retry posting its review.",
          [],
        ]);
        expect([reviews[0]?.postEnded, reviews[0]?.attempts]).toEqual(["given_up", 0]);
      }
    }),
  );

  it.effect(
    "an open PR in no lane, decided with the update after its author: another user or an App's token 403, its author 400, no retry spent",
    () =>
      Effect.gen(function* () {
        for (const who of CALLERS.slice(1)) {
          const reviews = [sentBack(givenUp)];
          const r = yield* retryAs(world(reviews, { queued: [] }), who);
          expect([r.status, r.retried], JSON.stringify(who)).toEqual([403, []]);
          expect([reviews[0]?.postEnded, reviews[0]?.attempts]).toEqual(["given_up", 0]);
        }
        const reviews = [sentBack(givenUp)];
        const out = yield* retryAs(world(reviews, { queued: [] }));
        expect([out.status, out.text]).toEqual([
          400,
          "The PR is not in the queue: queue it again, then retry posting its review.",
        ]);
        expect([reviews[0]?.postEnded, reviews[0]?.attempts]).toEqual(["given_up", 0]);
      }),
  );

  it.effect(
    "only its author, a person: another user, or an App's token, 403, nothing written",
    () =>
      Effect.gen(function* () {
        for (const who of [
          { cookie: "mp_session=bob" },
          { authorization: "Bearer ghs_bot" },
        ] as ReadonlyArray<Record<string, string>>) {
          const reviews = [sentBack(givenUp)];
          const r = yield* retryAs(world(reviews), who);
          expect([r.status, r.retried], JSON.stringify(who)).toEqual([403, []]);
          expect(reviews[0]?.postEnded).toBe("given_up");
        }
      }),
  );

  it.effect("its author's retries, which runs and posts share, spent: 409", () =>
    Effect.gen(function* () {
      const reviews = [sentBack({ ...givenUp, attempts: AUTHOR_REVIEW_RETRIES })];
      const r = yield* retryAs(world(reviews));
      expect([r.status, r.text]).toEqual([409, "The review retry limit has been reached."]);
      expect(reviews[0]?.postEnded).toBe("given_up");
    }),
  );

  it.effect("the review changed as it was retried: 400, saying to read it again", () =>
    Effect.gen(function* () {
      const r = yield* retryAs(world([sentBack(givenUp)], { postRetried: "changed" }));
      expect([r.status, r.text]).toEqual([
        400,
        "Its review changed meanwhile: read it with `get_agent_review`, then retry if it still needs one.",
      ]);
    }),
  );
});
