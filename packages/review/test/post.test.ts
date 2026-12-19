// The plan of a concluded review's post (`Post.ts`): every step, in order, as the Rust's `post`
// and `publish` write them, less what the same end wrote already. Each test of a plan asserts it
// whole; the bounds test asserts every body's length and its marks.
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review } from "@mergeloop/core";
import { COMMENT_CHARS } from "@mergeloop/github";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { REVIEW_MARKS } from "../src/Pass.ts";
import {
  type PostComment,
  type PostInput,
  type PostThread,
  planPost,
  postMark,
  threadedAmong,
} from "../src/Post.ts";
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

/** A comment of MergeLoop's. */
const ours = (body: string): PostComment => ({ body, ours: true });
/** A comment of a person's. */
const theirs = (body: string): PostComment => ({ body, ours: false });

/** A thread of MergeLoop's about `title`, started by `commentId`, its later comments after. */
const thread = (
  id: string,
  title: string,
  o: { resolved?: boolean; replies?: ReadonlyArray<PostComment>; first?: string } = {},
): PostThread => ({
  id,
  resolved: o.resolved ?? false,
  commentId: Number(id.slice(1)),
  comments: [
    ours(o.first ?? `a finding\n\n${Review.FINDING_MARKS[0]}${Review.threadTitle(title)} -->`),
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

const cleared = marked(`Cleared by the review of \`${SHORT}\`.\n\n${REPLY_MARK}`);
const dismiss = {
  kind: "dismiss",
  message: `Nothing it asked for holds since the review of \`${SHORT}\`.`,
} as const;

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
    expect(planPost(i)).toEqual([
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
      { kind: "clear", commentId: 31, body: cleared },
      { kind: "resolve", thread: "t31" },
    ]);
  });

  it("shows on a new thread the evidence that failed on the head it reviewed", () => {
    const failing = judged("f1", "The loop never ends", {
      sent_back: true,
      evidence: { command: "pnpm test", output: "1 failed", failed: true },
    });
    const i = input({ findings: [failing] });
    const comment = marked(threadBody(failing, SHORT));
    expect(comment).toContain(SHORT);
    expect(planPost(i)).toEqual([
      {
        kind: "review",
        head: HEAD,
        verdict: "REQUEST_CHANGES",
        body: summary(i),
        comments: [{ path: "src/a.rs", line: Option.some(3), body: comment }],
      },
    ]);
  });

  it("notes in the review a bug the PR did not bring, linked to file it from this PR", () => {
    const old = judged("f5", "An old overflow", { lean: "pre_existing" });
    const i = input({ findings: [back, old] });
    expect(summary(i)).toContain(encodeURIComponent("review of #7"));
    expect(planPost(i)).toEqual([
      {
        kind: "review",
        head: HEAD,
        verdict: "REQUEST_CHANGES",
        body: summary(i),
        comments: [
          { path: "src/a.rs", line: Option.some(3), body: marked(threadBody(back, SHORT)) },
        ],
      },
    ]);
  });

  it("posts on the head it reviewed, its texts naming that head", () => {
    const i = input({ findings: [back], threads: [thread("t11", "The loop never ends")] });
    const reply = marked(stillHolds(back, SHORT));
    expect(reply).toContain(`Still holds on \`${SHORT}\``);
    expect(planPost(i)).toEqual([
      { kind: "reply", finding: "f1", commentId: 11, body: reply },
      { kind: "review", head: HEAD, verdict: "REQUEST_CHANGES", body: summary(i), comments: [] },
    ]);
  });
});

describe("a finding about the whole PR", () => {
  // A line with no file is none, as the Rust's `file.and(line)`.
  const whole = judged("f4", "The PR as a whole", { sent_back: true, file: null, line: 5 });

  it("goes on the PR's first file", () => {
    const i = input({ findings: [whole] });
    expect(planPost(i)).toEqual([
      {
        kind: "review",
        head: HEAD,
        verdict: "REQUEST_CHANGES",
        body: summary(i),
        comments: [
          { path: "src/first.rs", line: Option.none(), body: marked(threadBody(whole, SHORT)) },
        ],
      },
    ]);
  });

  it("differs from the Rust on purpose: on a PR with no files, it goes in the review's body", () => {
    // The Rust gave it no thread, and it was nowhere a person reads.
    const i = input({ findings: [whole], firstFile: Option.none() });
    const said = reviewBody(i.mention, i.repo, i.number, i.review);
    expect(planPost(i)).toEqual([
      {
        kind: "review",
        head: HEAD,
        verdict: "REQUEST_CHANGES",
        body: marked(
          `${said}\n\n**\`the whole PR\`**\n${marked(threadBody(whole, SHORT))}\n\n${REVIEW_MARKS[0]}`,
        ),
        comments: [],
      },
    ]);
    // It has no thread.
    expect(threadedAmong([whole], i.threads)).toEqual([]);
  });

  it("too long to go in the review's body whole, goes in it by its title", () => {
    const huge = judged("x".repeat(70_000), "The PR as a whole", { sent_back: true, file: null });
    const i = input({ findings: [huge], firstFile: Option.none() });
    const said = reviewBody(i.mention, i.repo, i.number, i.review);
    expect(planPost(i)).toEqual([
      {
        kind: "review",
        head: HEAD,
        verdict: "REQUEST_CHANGES",
        body: marked(
          `${said}\n\n**\`the whole PR\`**\n**The PR as a whole**: too long to show here with the rest; the PR's review in MergeLoop shows it whole.\n\n${REVIEW_MARKS[0]}`,
        ),
        comments: [],
      },
    ]);
  });
  it("goes in whole only with room left for the review's marks", () => {
    // Its id's length sets how long the body is with it whole: one character over the room.
    const at = (n: number) => {
      const f = judged("x".repeat(n), "The PR as a whole", { sent_back: true, file: null });
      const i = input({ findings: [f], firstFile: Option.none() });
      const said = reviewBody(i.mention, i.repo, i.number, i.review);
      return {
        i,
        n: [...`${said}\n\n**\`the whole PR\`**\n${marked(threadBody(f, SHORT))}`].length,
      };
    };
    const per = at(2).n - at(1).n;
    const room = COMMENT_CHARS - [...`\n\n${REVIEW_MARKS[0]}\n${MARK}`].length;
    const over = (room + 1 - at(1).n) / per + 1;
    expect(Number.isInteger(over)).toBe(true);
    const { i, n } = at(over);
    expect(n).toBe(room + 1);
    const [review] = planPost(i);
    if (review?.kind !== "review") throw new Error("no review");
    expect(review.body).toContain("**The PR as a whole**: too long to show here with the rest");
    expect(review.body.endsWith(`\n\n${REVIEW_MARKS[0]}\n${MARK}`)).toBe(true);
  });
});

describe("the post of a review that asks, or that approves", () => {
  const ask = judged("f1", "Is this intended", { asked: true });

  it("asks as a comment, and asks for reviews from whom it asks", () => {
    const i = input({ findings: [ask], review: { asked: ["mona", "octo/team"] } });
    expect(planPost(i)).toEqual([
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
      dismiss,
      { kind: "request", asked: ["mona", "octo/team"] },
    ]);
  });

  it("differs from the Rust on purpose: once a person answered it, asks no one", () => {
    // The answer settles the review; the Rust asked the others still.
    const i = input({
      findings: [ask],
      review: { asked: ["mona", "hubot", "octo/team"], answeredBy: Option.some("Hubot") },
    });
    expect(planPost(i)).toEqual([
      {
        kind: "review",
        head: HEAD,
        verdict: "COMMENT",
        body: summary(i),
        comments: [
          { path: "src/a.rs", line: Option.some(3), body: marked(threadBody(ask, SHORT)) },
        ],
      },
      dismiss,
    ]);
  });

  it("posts no review where nothing holds, clears what held, and dismisses its request for changes", () => {
    const i = input({ threads: [thread("t31", "Fixed since")] });
    expect(planPost(i)).toEqual([
      { kind: "clear", commentId: 31, body: cleared },
      { kind: "resolve", thread: "t31" },
      dismiss,
    ]);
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
    expect(summary(i)).toContain("The agent could not review this PR: the run ran out of time");
    expect(planPost(i)).toEqual([
      { kind: "review", head: HEAD, verdict: "COMMENT", body: summary(i), comments: [] },
      { kind: "request", asked: ["mona"] },
    ]);
  });
});

describe("the post of a review that is no longer the PR's newest", () => {
  it("differs from the Rust on purpose: writes nothing", () => {
    const back = judged("f1", "The loop never ends", { sent_back: true });
    const added = judged("f2", "A new finding", { sent_back: true });
    const i = input({
      findings: [back, added],
      newest: false,
      review: { asked: ["mona"] },
      threads: [
        thread("t11", "The loop never ends", { resolved: true }),
        thread("t31", "The newer review's own"),
      ],
    });
    expect(planPost(i)).toEqual([]);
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
        thread("t11", "The loop never ends", { first: marked(threadBody(back, SHORT)) }),
        // Replied in by this end, then by a person after it; the person resolved it.
        thread("t21", "The lock is held twice", {
          resolved: true,
          replies: [ours(marked(stillHolds(again, SHORT))), theirs("I disagree")],
        }),
        // Cleared by this end, not yet resolved.
        thread("t31", "Fixed since", { replies: [ours(cleared)] }),
      ],
    });
    expect(planPost(i)).toEqual([{ kind: "resolve", thread: "t31" }]);
    expect(threadedAmong([back, again], i.threads)).toEqual(["f1", "f2"]);
  });

  it("reads only MergeLoop's own comments for its marks, and a mark only at a comment's end", () => {
    const i = input({
      findings: [again],
      posted: true,
      threads: [
        thread("t21", "The lock is held twice", {
          resolved: true,
          replies: [theirs(`quoted\n${MARK}`), ours(`said earlier: ${MARK} and more`)],
        }),
        thread("t31", "Fixed since", { replies: [theirs(cleared)] }),
      ],
    });
    expect(planPost(i)).toEqual([
      { kind: "reopen", finding: "f2", thread: "t21" },
      { kind: "reply", finding: "f2", commentId: 21, body: marked(stillHolds(again, SHORT)) },
      { kind: "clear", commentId: 31, body: cleared },
      { kind: "resolve", thread: "t31" },
    ]);
  });

  it("takes another end's marks for that end's: this end's post still writes its own", () => {
    const i = input({
      findings: [again],
      threads: [
        thread("t21", "The lock is held twice", {
          replies: [ours(`said before\n${postMark(12, 1)}`)],
        }),
      ],
    });
    expect(planPost(i)).toEqual([
      { kind: "reply", finding: "f2", commentId: 21, body: marked(stillHolds(again, SHORT)) },
      { kind: "review", head: HEAD, verdict: "REQUEST_CHANGES", body: summary(i), comments: [] },
    ]);
  });
});

describe("the findings that have a thread", () => {
  it("are those whose title a thread among these is about", () => {
    const a = judged("f1", "The loop never ends");
    const b = judged("f2", "The lock is held twice");
    expect(threadedAmong([a, b], [thread("t21", "the LOCK is held twice")])).toEqual(["f2"]);
    expect(threadedAmong([a, b], [])).toEqual([]);
  });
});

describe("the marks and bounds of a post", () => {
  it("is the review's id and its end", () => {
    expect(postMark(12, 2)).toBe("<!-- mergeloop-post 12:2 -->");
  });

  /** Every body of `steps` within what GitHub takes, whole code points, its marks at its end. */
  const bounded = (steps: ReadonlyArray<ReturnType<typeof planPost>[number]>) => {
    const bodies: Array<readonly [string, string]> = [];
    for (const s of steps) {
      if (s.kind === "review") {
        bodies.push([s.body, `\n\n${REVIEW_MARKS[0]}\n${MARK}`]);
        for (const c of s.comments) {
          bodies.push([c.body, ` -->\n${MARK}`]);
          expect(Option.isSome(Review.findingTitle(c.body))).toBe(true);
        }
      }
      if (s.kind === "reply" || s.kind === "clear")
        bodies.push([s.body, `\n\n${REPLY_MARK}\n${MARK}`]);
    }
    for (const [b, end] of bodies) {
      expect([...b].length).toBeLessThanOrEqual(COMMENT_CHARS);
      expect(b.isWellFormed()).toBe(true);
      expect(b.endsWith(end)).toBe(true);
    }
    return bodies.map(([b]) => [...b].length);
  };

  it("fits a finding's long id, in a new thread and in a reply, before its marks", () => {
    const id = "🦀".repeat(70_000);
    const fresh = judged(id, "The loop never ends", { sent_back: true });
    const held = judged(id, "The lock is held twice", { sent_back: true });
    const steps = planPost(
      input({ findings: [fresh, held], threads: [thread("t21", "The lock is held twice")] }),
    );
    expect(steps.map((s) => s.kind)).toEqual(["reply", "review"]);
    const [, comment] = bounded(steps).slice(1);
    expect(comment).toBe(COMMENT_CHARS);
    const [, review] = steps;
    if (review?.kind !== "review") throw new Error("no review");
    expect(Review.findingTitle(review.comments[0]?.body ?? "")).toEqual(
      Option.some(Review.threadTitle("The loop never ends")),
    );
  });

  it("fits a panel's many votes, in a reply and in a new thread, before their marks", () => {
    const votes = Array.from({ length: 18 }, () => ({ verdict: "holds", why: "🦀".repeat(4_000) }));
    const checked = (id: string, title: string) =>
      judged(id, title, { sent_back: true, verified: { needed: 2, votes } });
    const steps = planPost(
      input({
        findings: [checked("f1", "Security check"), checked("f2", "Another check")],
        threads: [thread("t11", "Security check")],
      }),
    );
    expect(steps.map((s) => s.kind)).toEqual(["reply", "review"]);
    expect(bounded(steps)).toEqual([COMMENT_CHARS, expect.any(Number), COMMENT_CHARS]);
  });

  it("fits a review's long list of whom it asks, and of the bugs it notes, before its marks", () => {
    const ask = judged("f1", "Is this intended", { asked: true });
    const asked = Array.from({ length: 2_500 }, (_, n) => `org/team-name-number-${n}`);
    const long = planPost(input({ findings: [ask], review: { asked } }));
    expect(long.map((s) => s.kind)).toEqual(["review", "dismiss", "request"]);
    expect(bounded(long)[0]).toBe(COMMENT_CHARS);
    const noted = Array.from({ length: 60 }, (_, n) =>
      judged(`n${n}`, `An old bug ${n}`, { lean: "pre_existing", finding: "x".repeat(1_200) }),
    );
    const many = planPost(input({ findings: [ask, ...noted] }));
    expect(many.map((s) => s.kind)).toEqual(["review", "dismiss"]);
    expect(bounded(many)[0]).toBe(COMMENT_CHARS);
  });
});
