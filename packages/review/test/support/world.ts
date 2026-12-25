// A repo with one PR as GitHub answers the review's reads and writes, scripted: its threads, its
// reviews and its code owners kept as the writes change them, a rate limit or a refusal on any
// request named. Shared by the review's end-to-end test and the server's live wake's.
import { type PrNumber, Review } from "@mergeloop/core";
import * as Schema from "effect/Schema";
import { DEFAULT_BRANCH_FILE } from "../../../github/src/files.ts";
import * as Q from "../../../github/src/graphql/queries.ts";
import { THREAD_COMMENTS, THREADS } from "../../../github/src/Reviewing.ts";
import { answeredBy, type Call, type Scripted } from "../../../github/test/support/fake.ts";
import { REVIEW_MARKS } from "../../src/Pass.ts";
import { postMark } from "../../src/Post.ts";

export const PR = 7 as PrNumber;
export const OLD_HEAD = "a".repeat(40);
export const HEAD = "b".repeat(40);
export const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];
export const LIMIT_RESET = 4102444800;
export const limited: Scripted = [
  403,
  `x-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${LIMIT_RESET}\r\n`,
  "{}",
];

export const finding = (
  id: string,
  title: string,
  file: string,
  line: number,
  needsHuman: boolean,
) =>
  Schema.decodeUnknownSync(Review.Finding)({
    id,
    kind: "other",
    title,
    file,
    line,
    confidence: 95,
    lean: "change",
    needs_human: needsHuman,
    finding: `bug for ${title}`,
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "fix it",
    evidence: needsHuman
      ? undefined
      : { command: "pnpm test", output: "FAIL", failed: true, files: [], patch: "" },
  });

/** A person's standing review of the PR, as GitHub lists it. */
export interface Opinion {
  state: string;
  login: string;
  commit: string;
  /** Its author's kind, as GraphQL names it: a person unless given. */
  type?: string;
}

export const prNode = (
  head = HEAD,
  authorLogin = "ada",
  opinions: ReadonlyArray<Opinion> = [],
) => ({
  number: 7,
  state: "OPEN",
  title: "t",
  body: "",
  isDraft: false,
  isCrossRepository: false,
  reviewDecision: null,
  baseRefName: "main",
  headRefName: "b7",
  headRefOid: head,
  labels: { nodes: [{ name: "mergeloop" }] },
  files: { nodes: [] },
  stack: null,
  url: "u",
  createdAt: "2026-10-01T00:00:00Z",
  additions: 10,
  deletions: 2,
  changedFiles: 2,
  author: { __typename: "User", login: authorLogin, avatarUrl: "" },
  latestOpinionatedReviews: { nodes: [] },
  standingReviews: {
    nodes: opinions.map((o) => ({
      state: o.state,
      author: { __typename: o.type ?? "User", login: o.login },
      commit: { oid: o.commit },
    })),
  },
  reviewRequests: { nodes: [] },
  commits: { nodes: [] },
});

export const named = (c: Call): string => {
  if (c.path !== "/graphql") return `${c.method} ${c.path}`;
  const parsed = JSON.parse(c.body);
  const q = (parsed.query as string).replace(" rateLimit { cost remaining resetAt } ", "");
  if (q === Q.PULL_REQUEST) return "graphql pull";
  if (q === Q.CONFIG_FILE) return "graphql config";
  if (q === THREADS) return "graphql threads";
  if (q === THREAD_COMMENTS) return "graphql thread comments";
  if (q === DEFAULT_BRANCH_FILE) return `graphql codeowners ${parsed.variables.path}`;
  if (q.includes("unresolveReviewThread")) return `graphql unresolve ${parsed.variables.id}`;
  if (q.includes("resolveReviewThread")) return `graphql resolve ${parsed.variables.id}`;
  return `graphql ${q.slice(0, 60)}`;
};

export const makeWorld = (
  opts: {
    limitOn?: ReadonlySet<string>;
    limitNth?: ReadonlyMap<string, number>;
    fail500On?: ReadonlySet<string>;
    fail403On?: ReadonlySet<string>;
    /** Writes GitHub refuses for what they ask, by name. */
    fail422On?: ReadonlySet<string>;
    loseFirstReviewPost?: boolean;
    codeowners?: string | null;
    author?: string;
    /** Who may write to the repo, as its collaborators' permission answers: none unless named. */
    writers?: ReadonlyArray<string>;
    initialThreads?: Array<{
      id: string;
      isResolved: boolean;
      resolvedBy?: string;
      first: { databaseId: number; body: string; author: { __typename: string; login: string } };
      rest: Array<{
        databaseId: number;
        body: string;
        author: { __typename: string; login: string };
      }>;
    }>;
    initialReviews?: Array<{
      id: number;
      state: string;
      body: string;
      user: { login: string; type: string };
    }>;
    head?: string;
  } = {},
) => {
  const seen: Array<string> = [];
  const counts = new Map<string, number>();
  const bodies: Array<{ name: string; body: unknown }> = [];
  const threads = structuredClone(opts.initialThreads ?? []);
  const reviews = structuredClone(opts.initialReviews ?? []);
  let head = opts.head ?? HEAD;
  let nextCommentId = 500;
  let nextReviewId = 900;
  let lostOnce = false;
  const requested: Array<string> = [];
  /** The comments the App posted on the PR's conversation, each body. */
  const issueComments: Array<string> = [];
  /** The reviews that stand on the PR, as the test sets them. */
  const opinions: Array<Opinion> = [];

  const answer = (c: Call): Scripted => {
    const name = named(c);
    seen.push(name);
    const n = (counts.get(name) ?? 0) + 1;
    counts.set(name, n);
    if (c.body) {
      try {
        bodies.push({ name, body: JSON.parse(c.body) });
      } catch {
        bodies.push({ name, body: c.body });
      }
    }
    if (opts.limitOn?.has(name)) return limited;
    if (opts.limitNth?.get(name) === n) return limited;
    if (opts.fail500On?.has(name)) return [500, "", JSON.stringify({ message: "boom" })];
    if (opts.fail403On?.has(name)) return [403, "", JSON.stringify({ message: "Forbidden" })];
    if (opts.fail422On?.has(name))
      return [422, "", JSON.stringify({ message: "Unprocessable Entity" })];

    if (name === "GET /app") return ok({ slug: "mergeloop" });
    if (name.startsWith("POST /app/installations/") && name.endsWith("/access_tokens"))
      return [
        201,
        "",
        JSON.stringify({ token: "ghs_fake_minted", expires_at: "2099-01-01T00:00:00Z" }),
      ];
    if (name === "graphql pull")
      return ok({
        data: {
          repository: {
            pullRequest: prNode(head, opts.author ?? "ada", opinions),
            defaultBranchRef: { name: "main", rules: { nodes: [] } },
            codeowners0: null,
            codeowners1: null,
            codeowners2: null,
          },
        },
      });
    if (name === "graphql config")
      return ok({
        data: {
          repository: {
            defaultBranchRef: { name: "main", target: { oid: "t", c0: null, c1: null } },
          },
        },
      });
    if (name === "graphql threads")
      return ok({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: threads.map((t) => ({
                  id: t.id,
                  isResolved: t.isResolved,
                  resolvedBy:
                    t.isResolved && t.resolvedBy !== undefined ? { login: t.resolvedBy } : null,
                  first: {
                    nodes: [
                      {
                        databaseId: t.first.databaseId,
                        body: t.first.body,
                        author: {
                          __typename: t.first.author.__typename,
                          login: t.first.author.login,
                        },
                      },
                    ],
                  },
                  last: {
                    nodes: [t.rest.at(-1) ?? t.first].map((x) => ({
                      databaseId: x.databaseId,
                      body: x.body,
                      author: { __typename: x.author.__typename, login: x.author.login },
                    })),
                  },
                })),
              },
            },
          },
        },
      });
    if (name === "graphql thread comments")
      return ok({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: threads.map((t) => ({
                  id: t.id,
                  isResolved: t.isResolved,
                  first: { nodes: [t.first] },
                  rest: { nodes: t.rest },
                })),
              },
            },
          },
        },
      });
    if (name.startsWith("graphql codeowners ")) {
      const p = name.slice("graphql codeowners ".length);
      const text = p === ".github/CODEOWNERS" ? (opts.codeowners ?? null) : null;
      return ok({
        data: {
          repository: {
            defaultBranchRef: {
              name: "main",
              target: { oid: "t", file: text === null ? null : { object: { text } } },
            },
          },
        },
      });
    }
    if (name === "GET /repositories/42") return ok({ id: 42, node_id: "R_kgDOrepo" });
    const permission = /^GET \/repos\/o\/r\/collaborators\/([^/]+)\/permission$/.exec(name);
    if (permission !== null)
      return (opts.writers ?? []).includes(decodeURIComponent(permission[1] ?? ""))
        ? ok({ permission: "write" })
        : [404, "", JSON.stringify({ message: "Not Found" })];
    if (name === "GET /repos/o/r/git/ref/heads/main")
      return ok({ object: { sha: "e".repeat(40) } });
    if (name === "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1") return ok(reviews);
    if (name === "GET /repos/o/r/pulls/7/files?per_page=1") return ok([{ filename: "src/a.ts" }]);
    if (name.startsWith("POST /repos/o/r/pulls/7/comments/") && name.endsWith("/replies")) {
      const commentId = Number(c.path.split("/")[7]);
      const parsed = JSON.parse(c.body);
      const t = threads.find((x) => x.first.databaseId === commentId);
      if (t) {
        t.rest.push({
          databaseId: nextCommentId++,
          body: parsed.body,
          author: { __typename: "Bot", login: "mergeloop" },
        });
      }
      return ok({ id: nextCommentId });
    }
    if (name.startsWith("graphql unresolve ")) {
      const id = name.slice("graphql unresolve ".length);
      const t = threads.find((x) => x.id === id);
      if (t) t.isResolved = false;
      return ok({ data: { unresolveReviewThread: { thread: { id } } } });
    }
    if (name.startsWith("graphql resolve ")) {
      const id = name.slice("graphql resolve ".length);
      const t = threads.find((x) => x.id === id);
      if (t) t.isResolved = true;
      return ok({ data: { resolveReviewThread: { thread: { id } } } });
    }
    if (name === "POST /repos/o/r/pulls/7/reviews") {
      const parsed = JSON.parse(c.body);
      reviews.push({
        id: nextReviewId++,
        state: parsed.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED",
        body: parsed.body,
        user: { login: "mergeloop[bot]", type: "Bot" },
      });
      for (const cm of parsed.comments ?? []) {
        const cid = nextCommentId++;
        threads.push({
          id: `T_NEW_${cid}`,
          isResolved: false,
          first: {
            databaseId: cid,
            body: cm.body,
            author: { __typename: "Bot", login: "mergeloop" },
          },
          rest: [],
        });
      }
      if (opts.loseFirstReviewPost && !lostOnce) {
        lostOnce = true;
        return [502, "", JSON.stringify({ message: "Bad Gateway after accept" })];
      }
      return ok({ id: nextReviewId - 1 });
    }
    if (name.startsWith("PUT /repos/o/r/pulls/7/reviews/") && name.endsWith("/dismissals")) {
      const id = Number(c.path.split("/")[7]);
      const r = reviews.find((x) => x.id === id);
      if (r) r.state = "DISMISSED";
      return ok({ id, state: "DISMISSED" });
    }
    if (name === "POST /repos/o/r/issues/7/comments") {
      issueComments.push((JSON.parse(c.body) as { body: string }).body);
      return [201, "", JSON.stringify({ id: nextCommentId++ })];
    }
    if (name === "POST /repos/o/r/pulls/7/requested_reviewers") {
      const parsed = JSON.parse(c.body) as {
        reviewers?: Array<string>;
        team_reviewers?: Array<string>;
      };
      const more = [...(parsed.reviewers ?? []), ...(parsed.team_reviewers ?? [])];
      if (requested.length + more.length > 15)
        return [422, "", JSON.stringify({ message: "too many reviewers" })];
      requested.push(...more);
      return ok({});
    }
    if (name.startsWith("GET /repos/o/r/compare/"))
      return ok({ files: [{ filename: "src/a.ts" }, { filename: "src/b.ts" }] });
    return [404, "", JSON.stringify({ message: `no answer for ${name}` })];
  };

  const { http, calls } = answeredBy(answer);
  return {
    http,
    calls,
    seen,
    bodies,
    threads,
    reviews,
    issueComments,
    opinions,
    setHead: (h: string) => {
      head = h;
    },
  };
};

export const THREAD = (id: string, databaseId: number, title: string, isResolved: boolean) => ({
  id,
  isResolved,
  first: {
    databaseId,
    body: `a finding\n\n${Review.FINDING_MARKS[0]}${Review.threadTitle(title)} -->`,
    author: { __typename: "Bot", login: "mergeloop" },
  },
  rest: [],
});
export const OURS = (id: number) => ({
  id,
  state: "CHANGES_REQUESTED",
  body: `Earlier head\n\n${REVIEW_MARKS[0]}\n${postMark(99, 1)}`,
  user: { login: "mergeloop[bot]", type: "Bot" },
});
