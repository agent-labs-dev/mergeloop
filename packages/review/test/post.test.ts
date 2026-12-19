// The plan of a concluded review's post (`Post.ts`): every step, in order, and the findings that
// then have a thread, as the Rust's `post` and `publish` write them, less what the same end wrote
// already. Each test asserts the whole plan.
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { REVIEW_MARKS } from "../src/Pass.ts";
import { type PostInput, type PostThread, planPost, postMark } from "../src/Post.ts";
import { reviewBody } from "../src/ReviewBody.ts";
import { REPLY_MARK, stillHolds, threadBody } from "../src/ThreadText.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const PR = 7 as PrNumber;
const HEAD = "abcdef0123456789".padEnd(40, "0");
const SHORT = "abcdef0";
const MARK = postMark(12, 2);

const judged = (id: string, title: string, o: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id,
    kind: "other",
    title,
    file: "src/a.rs",
    line: 3,
    confidence: 90,
    lean: "change",
    finding: "the loop never ends",
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "bound it",
    asked: false,
    sent_back: false,
    bar: 50,
    ...o,
  });

/** A thread of MergeLoop's about `title`, started by `commentId`, its later comments after. */
const thread = (
  id: string,
  title: string,
  o: { resolved?: boolean; replies?: ReadonlyArray<string>; first?: string } = {},
): PostThread => ({
  id,
  resolved: o.resolved ?? false,
  commentId: Number(id.slice(1)),
  bodies: [
    o.first ?? `a finding\n\n${Review.FINDING_MARKS[0]}${Review.threadTitle(title)} -->`,
    ...(o.replies ?? []),
  ],
});

const input = (
  o: Omit<Partial<PostInput>, "review"> & {
    findings?: ReadonlyArray<Review.Judged>;
    review?: Partial<PostInput["review"]>;
  } = {},
): PostInput => {
  const { findings, review, ...rest } = o;
  return {
    review: {
      id: 12,
      headSha: HEAD,
      error: Option.none(),
      refused: false,
      ranOut: Option.none(),
      summary: "it reads well",
      findings: findings ?? [],
      asked: [],
      answeredBy: Option.none(),
      ...review,
    },
    end: 2,
    repo: REPO,
    number: PR,
    mention: "@mergeloop",
    threads: [],
    posted: false,
    newest: true,
    firstFile: Option.some("src/first.rs"),
    ...rest,
  };
};

const marked = (body: string) => `${body}\n${MARK}`;
const summary = (i: PostInput) =>
  marked(`${reviewBody(i.mention, i.repo, i.number, i.review)}\n\n${REVIEW_MARKS[0]}`);

describe("the post of a review that sends findings back", () => {
  const back = judged("f1", "The loop never ends", { sent_back: true });
  const again = judged("f2", "The lock is held twice", { sent_back: true });
  const fine = judged("f3", "A note", { lean: "fine" });

  it("replies where a finding holds still, opens new threads in one review, and clears the rest", () => {
    const i = input({
      findings: [back, again, fine],
      threads: [
        thread("t21", "The lock is held twice", { resolved: true }),
        thread("t31", "An old finding fixed since"),
        thread("t41", "Resolved already", { resolved: true }),
      ],
    });
    expect(planPost(i)).toEqual({
      steps: [
        { kind: "reopen", finding: "f2", thread: "t21" },
        { kind: "reply", finding: "f2", commentId: 21, body: marked(stillHolds(again, SHORT)) },
        {
          kind: "review",
          head: HEAD,
          verdict: "REQUEST_CHANGES",
          body: summary(i),
          comments: [
            { path: "src/a.rs", line: Option.some(3), body: marked(threadBody(back, SHORT)) },
          ],
        },
        {
          kind: "clear",
          commentId: 31,
          body: marked(`Cleared by the review of \`${SHORT}\`.\n\n${REPLY_MARK}`),
        },
        { kind: "resolve", thread: "t31" },
      ],
      threaded: ["f2"],
    });
  });

  it("puts a finding about the whole PR on its first file, and none where it has no file", () => {
    // A line with no file is none, as the Rust's `file.and(line)`.
    const whole = judged("f4", "The PR as a whole", { sent_back: true, file: null, line: 5 });
    const withFile = input({ findings: [whole] });
    expect(planPost(withFile).steps).toEqual([
      {
        kind: "review",
        head: HEAD,
        verdict: "REQUEST_CHANGES",
        body: summary(withFile),
        comments: [
          { path: "src/first.rs", line: Option.none(), body: marked(threadBody(whole, SHORT)) },
        ],
      },
    ]);
    const none = input({ findings: [whole], firstFile: Option.none() });
    expect(planPost(none).steps).toEqual([
      { kind: "review", head: HEAD, verdict: "REQUEST_CHANGES", body: summary(none), comments: [] },
    ]);
  });

  it("posts on the head it reviewed, its texts naming that head", () => {
    const i = input({ findings: [back], threads: [thread("t11", "The loop never ends")] });
    const [reply, review] = planPost(i).steps;
    expect(review).toMatchObject({ kind: "review", head: HEAD });
    if (reply?.kind !== "reply") throw new Error("no reply");
    expect(reply.body).toContain(`Still holds on \`${SHORT}\``);
  });
});

describe("the post of a review that asks, or that approves", () => {
  it("asks as a comment, and asks for reviews from whom it asks, less who answered already", () => {
    const ask = judged("f1", "Is this intended", { asked: true });
    const i = input({
      findings: [ask],
      review: { asked: ["mona", "Hubot", "octo/team"], answeredBy: Option.some("hubot") },
    });
    expect(planPost(i)).toEqual({
      steps: [
        {
          kind: "review",
          head: HEAD,
          verdict: "COMMENT",
          body: summary(i),
          comments: [
            { path: "src/a.rs", line: Option.some(3), body: marked(threadBody(ask, SHORT)) },
          ],
        },
        // Nothing sent back: MergeLoop's earlier request for changes goes, as the Rust's.
        {
          kind: "dismiss",
          message: `Nothing it asked for holds since the review of \`${SHORT}\`.`,
        },
        { kind: "request", asked: ["mona", "octo/team"] },
      ],
      threaded: [],
    });
  });

  it("posts no review where nothing holds, clears what held, and dismisses its request for changes", () => {
    const i = input({ threads: [thread("t31", "Fixed since")] });
    expect(planPost(i)).toEqual({
      steps: [
        {
          kind: "clear",
          commentId: 31,
          body: marked(`Cleared by the review of \`${SHORT}\`.\n\n${REPLY_MARK}`),
        },
        { kind: "resolve", thread: "t31" },
        {
          kind: "dismiss",
          message: `Nothing it asked for holds since the review of \`${SHORT}\`.`,
        },
      ],
      threaded: [],
    });
  });
});

describe("the post of a review that did not judge", () => {
  it("differs from the Rust on purpose: says why, and clears and dismisses nothing", () => {
    // The Rust cleared every open thread and dismissed its request for changes on a failed
    // review: unfixed findings looked fixed. Here a review with its error set touches neither.
    const i = input({
      review: { error: Option.some("the run ran out of time"), asked: ["mona"] },
      threads: [thread("t31", "Still open")],
    });
    expect(planPost(i)).toEqual({
      steps: [
        { kind: "review", head: HEAD, verdict: "COMMENT", body: summary(i), comments: [] },
        { kind: "request", asked: ["mona"] },
      ],
      threaded: [],
    });
    expect(summary(i)).toContain("The agent could not review this PR: the run ran out of time");
  });
});

describe("the post of an older head's review, owed after a newer head's", () => {
  it("opens, clears and dismisses nothing of the newer one's, and still says its own", () => {
    const back = judged("f1", "The loop never ends", { sent_back: true });
    const i = input({
      findings: [back],
      newest: false,
      threads: [
        thread("t11", "The loop never ends", { resolved: true }),
        thread("t31", "The newer review's own"),
      ],
    });
    expect(planPost(i)).toEqual({
      steps: [
        { kind: "reply", finding: "f1", commentId: 11, body: marked(stillHolds(back, SHORT)) },
        { kind: "review", head: HEAD, verdict: "REQUEST_CHANGES", body: summary(i), comments: [] },
      ],
      threaded: ["f1"],
    });
    // Nothing held: no dismiss either.
    expect(planPost(input({ newest: false })).steps).toEqual([]);
  });
});

describe("a post built again after it was cut short", () => {
  const back = judged("f1", "The loop never ends", { sent_back: true });
  const again = judged("f2", "The lock is held twice", { sent_back: true });

  it("leaves out the review, the threads it opened and the replies it made, found by its mark", () => {
    const i = input({
      findings: [back, again],
      posted: true,
      threads: [
        // Opened by this end's review.
        thread("t11", "The loop never ends", {
          first: marked(threadBody(back, SHORT)),
        }),
        // Replied in by this end, then by a person after it; the person resolved it.
        thread("t21", "The lock is held twice", {
          resolved: true,
          replies: [marked(stillHolds(again, SHORT)), "I disagree"],
        }),
        // Cleared by this end, not yet resolved.
        thread("t31", "Fixed since", {
          replies: [marked(`Cleared by the review of \`${SHORT}\`.\n\n${REPLY_MARK}`)],
        }),
      ],
    });
    expect(planPost(i)).toEqual({
      steps: [{ kind: "resolve", thread: "t31" }],
      threaded: ["f1", "f2"],
    });
  });

  it("takes another end's marks for that end's: this end's post still writes its own", () => {
    const other = postMark(12, 1);
    const i = input({
      findings: [again],
      threads: [thread("t21", "The lock is held twice", { replies: [`said before\n${other}`] })],
    });
    expect(planPost(i).steps.map((s) => s.kind)).toEqual(["reply", "review"]);
  });
});

describe("the marks and bounds of a post", () => {
  it("marks every comment with its review and end, and keeps a finding's title readable", () => {
    expect(postMark(12, 2)).toBe("<!-- mergeloop-post 12:2 -->");
    const back = judged("f1", "The loop never ends", { sent_back: true });
    const [review] = planPost(input({ findings: [back] })).steps;
    if (review?.kind !== "review") throw new Error("no review");
    const body = review.comments[0]?.body ?? "";
    expect(body.endsWith(MARK)).toBe(true);
    expect(review.body.endsWith(MARK)).toBe(true);
    expect(Review.findingTitle(body)).toEqual(
      Option.some(Review.threadTitle("The loop never ends")),
    );
  });

  it("keeps every comment within what GitHub takes, whatever the run wrote", () => {
    const huge = "x".repeat(200_000);
    const back = judged("f1", huge, { sent_back: true, finding: huge, suggestion: huge });
    const i = input({
      findings: [back],
      review: { summary: huge },
      threads: [thread("t11", huge)],
    });
    for (const s of planPost(i).steps) {
      const bodies =
        s.kind === "review"
          ? [s.body, ...s.comments.map((c) => c.body)]
          : s.kind === "reply" || s.kind === "clear"
            ? [s.body]
            : [];
      for (const b of bodies) expect([...b].length).toBeLessThanOrEqual(65_536);
    }
  });
});
