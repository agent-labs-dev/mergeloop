// The plan of a concluded review's post (`Post.ts`): every step, in order, as the Rust's `post`
// and `publish` write them, less what the same end wrote already. Each test of a plan asserts it
// whole, but the bounds tests, which assert every body's length and its marks.
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review } from "@mergeloop/core";
import { COMMENT_CHARS, fitBefore } from "@mergeloop/github";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { REVIEW_MARKS } from "../src/Pass.ts";
import {
  openedMark,
  opening,
  type PostComment,
  type PostInput,
  type PostThread,
  planPost,
  postMark,
  readOpened,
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

/**
 * A thread about `title`, started by `commentId` (MergeLoop's comment, unless `person`), its later
 * comments after.
 */
const thread = (
  id: string,
  title: string,
  o: {
    resolved?: boolean;
    replies?: ReadonlyArray<PostComment>;
    first?: string;
    person?: boolean;
  } = {},
): PostThread => {
  const first =
    o.first ?? `a finding\n\n${Review.FINDING_MARKS[0]}${Review.threadTitle(title)} -->`;
  return {
    id,
    resolved: o.resolved ?? false,
    commentId: Number(id.slice(1)),
    comments: [o.person === true ? theirs(first) : ours(first), ...(o.replies ?? [])],
  };
};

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
      status: "changes",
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
/** The review's body: its summary, then what it opened (by place in its findings) and its marks. */
const summary = (i: PostInput, opened: ReadonlyArray<number> = []) =>
  marked(
    `${reviewBody(i.mention, i.repo, i.number, i.review)}\n\n${openedMark(opened)}\n${REVIEW_MARKS[0]}`,
  );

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
        body: summary(i, [0]),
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
        body: summary(i, [0]),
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
        body: summary(i, [0]),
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

describe("what the review says it opened", () => {
  it("lists, by place in its findings, those it opens on their lines: not a reply, nor one in its body", () => {
    const fine = judged("f3", "A note", { lean: "fine" });
    const replied = judged("f2", "The lock is held twice", { sent_back: true });
    const opened = judged("f1", "The loop never ends", { sent_back: true });
    const about = judged("f4", "The PR as a whole", { sent_back: true, file: null });
    const i = input({
      findings: [fine, replied, about, opened],
      threads: [thread("t21", "The lock is held twice")],
      firstFile: Option.none(),
    });
    const review = planPost(i).find((s) => s.kind === "review");
    if (review?.kind !== "review") throw new Error("no review");
    expect(review.comments).toHaveLength(1);
    expect(review.body.endsWith(`\n\n${openedMark([3])}\n${REVIEW_MARKS[0]}\n${MARK}`)).toBe(true);
    expect(openedMark([0, 3])).toBe("<!-- mergeloop-opened 0,3 -->");
    expect(readOpened(openedMark([0, 3]))).toEqual(Option.some([0, 3]));
    expect(readOpened(openedMark([]))).toEqual(Option.some([]));
    expect(readOpened("<!-- mergeloop-opened x -->")).toEqual(Option.none());
  });
});

describe("a finding about the whole PR", () => {
  // A line with no file is none, as the Rust's `file.and(line)`.
  const whole = judged("f4", "The PR as a whole", { sent_back: true, file: null, line: 5 });
  const TAIL = `\n\n${openedMark([])}\n${REVIEW_MARKS[0]}\n${MARK}`;
  const ends = (f: Review.Judged) =>
    `\n\n${Review.FINDING_MARKS[0]}${Review.threadTitle(f.finding.title)} -->`;
  /** Its text in the review's body: without its own marks. */
  const inBody = (f: Review.Judged) => {
    const text = threadBody(f, SHORT);
    expect(text.endsWith(ends(f))).toBe(true);
    return `\n\n**\`the whole PR\`**\n${text.slice(0, text.length - ends(f).length)}`;
  };
  const byTitle = (title: string) =>
    `\n\n**\`the whole PR\`**\n**${title}**: too long to show here with the rest; the PR's review in MergeLoop shows it whole.`;
  /** The summary, saying some findings are in the review's body. */
  const said = (i: PostInput) => reviewBody(i.mention, i.repo, i.number, i.review, true);
  const review = (body: string) =>
    ({ kind: "review", head: HEAD, verdict: "REQUEST_CHANGES", body, comments: [] }) as const;
  const noFiles = (...findings: ReadonlyArray<Review.Judged>) =>
    input({ findings, firstFile: Option.none() });
  /** A finding about the whole PR whose text in the review's body is `n` characters. */
  const sized = (title: string, n: number) => {
    const of = (k: number) => judged("x".repeat(k), title, { sent_back: true, file: null });
    const per = [...inBody(of(2))].length - [...inBody(of(1))].length;
    const k = (n - [...inBody(of(1))].length) / per + 1;
    expect(Number.isInteger(k) && k > 0).toBe(true);
    const f = of(k);
    expect([...inBody(f)].length).toBe(n);
    return f;
  };
  const ROOM = COMMENT_CHARS - [...TAIL].length;

  it("goes on the PR's first file, the summary saying so in the Rust's words", () => {
    const i = input({ findings: [whole] });
    expect(summary(i)).toContain("each in a thread on its line. For each");
    expect(planPost(i)).toEqual([
      {
        kind: "review",
        head: HEAD,
        verdict: "REQUEST_CHANGES",
        body: summary(i, [0]),
        comments: [
          { path: "src/first.rs", line: Option.none(), body: marked(threadBody(whole, SHORT)) },
        ],
      },
    ]);
  });

  it("differs from the Rust on purpose: on a PR with no files, it goes in the review's body", () => {
    // The Rust gave it no thread, and it was nowhere a person reads.
    const i = noFiles(whole);
    expect(said(i)).toContain(
      "each in a thread on its line, or below where it is about the whole PR, as this PR has no file to start a thread on",
    );
    expect(said(i)).toContain("One below holds the PR until a push fixes it");
    const body = `${said(i)}${inBody(whole)}${TAIL}`;
    // The review's marks, once, at its end; none of the finding's.
    expect(body).not.toContain(Review.FINDING_MARKS[0]);
    expect(body.split(MARK).length).toBe(2);
    expect(planPost(i)).toEqual([review(body)]);
    // It has no thread.
    expect(threadedAmong([whole], i.threads)).toEqual([]);
  });

  it("asked about, on a PR with no files: the summary says where it is", () => {
    const ask = judged("f6", "Is the whole design intended", { asked: true, file: null });
    const i = noFiles(ask);
    expect(said(i)).toContain(
      "It asks a human about 1, each in a thread on its line, or below where it is about the whole PR, as this PR has no file to start a thread on.",
    );
    expect(planPost(i)).toEqual([
      { ...review(`${said(i)}${inBody(ask)}${TAIL}`), verdict: "COMMENT" },
      dismiss,
    ]);
  });

  it("goes in whole when it fills the room exactly, the summary taking none, and by its title one over", () => {
    const exact = noFiles(sized("The PR as a whole", ROOM));
    const [f] = exact.review.findings;
    if (f === undefined) throw new Error("no finding");
    expect(planPost(exact)).toEqual([review(`${inBody(f)}${TAIL}`)]);
    const over = noFiles(sized("The PR as a whole", ROOM + 1));
    expect(planPost(over)).toEqual([review(`${said(over)}${byTitle("The PR as a whole")}${TAIL}`)]);
  });

  it("goes in by its title clipped to its bound", () => {
    const title = "T".repeat(1_000);
    const i = noFiles(judged("x".repeat(70_000), title, { sent_back: true, file: null }));
    const clipped = Review.clip(title, Review.TITLE_CHARS);
    expect([...clipped].length).toBeLessThan(1_000);
    expect(planPost(i)).toEqual([review(`${said(i)}${byTitle(clipped)}${TAIL}`)]);
  });

  it("keeps its room before the summary's: a summary over the room is cut, the finding whole", () => {
    const noted = Array.from({ length: 60 }, (_, n) =>
      judged(`n${n}`, `An old bug ${n}`, { lean: "pre_existing", finding: "x".repeat(1_200) }),
    );
    const i = noFiles(whole, ...noted);
    expect([...said(i)].length).toBeGreaterThan(ROOM);
    const body = fitBefore(said(i), `${inBody(whole)}${TAIL}`);
    expect([...body].length).toBe(COMMENT_CHARS);
    expect(body).toContain("**The PR as a whole**");
    expect(planPost(i)).toEqual([review(body)]);
  });

  it("keeps room for every title before any goes in whole", () => {
    // Whole, the first fits the room alone; beside the second's title, it does not.
    const second = judged("f5", "Second whole", { sent_back: true, file: null });
    const first = sized("First whole", ROOM - [...byTitle("Second whole")].length + 1);
    const i = noFiles(first, second);
    expect(planPost(i)).toEqual([
      review(fitBefore(said(i), `${byTitle("First whole")}${inBody(second)}${TAIL}`)),
    ]);
  });

  it("past the titles that fit, leaves the rest out, a shorter one after them too, and still requests changes", () => {
    const title = (n: number, width: number) =>
      `F${String(n).padStart(3, "0")} `.padEnd(width, "x");
    const line = (width: number) => [...byTitle(title(0, width))].length;
    // A width whose lines leave room enough after them for a short finding whole.
    const least = [...inBody(judged("x", "Short whole", { sent_back: true, file: null }))].length;
    const width = Array.from({ length: 200 }, (_, k) => 100 + k).find(
      (w) => ROOM % line(w) >= least,
    );
    if (width === undefined) throw new Error("no width");
    const fit = Math.floor(ROOM / line(width));
    const long = Array.from({ length: fit + 1 }, (_, n) =>
      judged(`w${n}`, title(n, width), { sent_back: true, file: null, finding: "y".repeat(3_000) }),
    );
    // Whole, it fits what the titles leave: left out all the same, after the one that did not fit.
    const short = sized("Short whole", ROOM % line(width));
    const i = noFiles(...long, short);
    const titles = long.slice(0, fit).map((f) => byTitle(f.finding.title));
    expect(planPost(i)).toEqual([review(fitBefore(said(i), `${titles.join("")}${TAIL}`))]);
  });

  it("puts each in whole where it fits, after one that does not", () => {
    const one = judged("f1", "One whole", { sent_back: true, file: null });
    const two = judged("x".repeat(70_000), "Two whole", { sent_back: true, file: null });
    const three = judged("f3", "Three whole", { sent_back: true, file: null });
    const i = noFiles(one, two, three);
    expect(planPost(i)).toEqual([
      review(fitBefore(said(i), `${inBody(one)}${byTitle("Two whole")}${inBody(three)}${TAIL}`)),
    ]);
  });

  it("keeps room for every one's title: where the first fills the room, the next goes by its title", () => {
    const second = judged("f5", "Second whole", { sent_back: true, file: null });
    const first = sized("First whole", ROOM - [...byTitle("Second whole")].length - 10);
    const i = noFiles(first, second);
    const body = fitBefore(said(i), `${inBody(first)}${byTitle("Second whole")}${TAIL}`);
    expect(body).toContain("**First whole**");
    expect(body).toContain("**Second whole**: too long");
    expect(planPost(i)).toEqual([review(body)]);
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
        body: summary(i, [0]),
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
        body: summary(i, [0]),
        comments: [
          { path: "src/a.rs", line: Option.some(3), body: marked(threadBody(ask, SHORT)) },
        ],
      },
      dismiss,
    ]);
  });

  it("approved by a person's answer: posts as an approval, its findings settled, whatever they still say", () => {
    // Its findings still say what was asked or sent back; the answer settled them. An earlier
    // thread of the same finding is cleared, and the request for changes dismissed.
    const back = judged("f2", "The loop never ends", { sent_back: true });
    const i = input({
      findings: [ask, back],
      threads: [thread("t31", "The loop never ends")],
      review: { asked: ["mona"], answeredBy: Option.some("mona"), status: "approved" },
    });
    expect(planPost(i)).toEqual([
      { kind: "clear", commentId: 31, body: cleared },
      { kind: "resolve", thread: "t31" },
      dismiss,
    ]);
    // What it opens, read as the plan reads it: nothing.
    expect(opening(i)).toEqual([]);
    expect(opening({ ...i, review: { ...i.review, status: "changes" } })).toEqual(["f1"]);
    // One the agent could not review, approved by a person: it says nothing of its failure.
    const failed = input({
      threads: [thread("t31", "The loop never ends")],
      review: {
        error: Option.some("the run failed"),
        answeredBy: Option.some("mona"),
        status: "approved",
      },
    });
    expect(planPost(failed)).toEqual([
      { kind: "clear", commentId: 31, body: cleared },
      { kind: "resolve", thread: "t31" },
      dismiss,
    ]);
    // Answered, but sending changes back: what it found still holds, and opens.
    const changes = planPost({ ...i, review: { ...i.review, status: "changes" } });
    expect(changes.map((x) => x.kind)).toContain("review");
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

  it("reads a mark at a comment's end past whitespace GitHub may leave after it", () => {
    const i = input({
      findings: [back, again],
      posted: true,
      threads: [
        thread("t11", "The loop never ends", { first: `${marked(threadBody(back, SHORT))}\n` }),
        thread("t21", "The lock is held twice", {
          resolved: true,
          replies: [ours(`${marked(stillHolds(again, SHORT))} \r\n`)],
        }),
        thread("t31", "Fixed since", { replies: [ours(`${cleared}\n\n`)] }),
      ],
    });
    expect(planPost(i)).toEqual([{ kind: "resolve", thread: "t31" }]);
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

describe("a thread a person started", () => {
  const back = judged("f1", "The loop never ends", { sent_back: true });

  it("is about none of MergeLoop's findings, whatever finding's mark it quotes", () => {
    const i = input({
      findings: [back],
      threads: [
        thread("t11", "The loop never ends", { person: true, resolved: true }),
        thread("t31", "Fixed since", { person: true }),
      ],
    });
    expect(threadedAmong([back], i.threads)).toEqual([]);
    // Not reopened, replied in, cleared or resolved: the finding gets a thread of its own.
    expect(planPost(i)).toEqual([
      {
        kind: "review",
        head: HEAD,
        verdict: "REQUEST_CHANGES",
        body: summary(i, [0]),
        comments: [
          { path: "src/a.rs", line: Option.some(3), body: marked(threadBody(back, SHORT)) },
        ],
      },
    ]);
    expect(planPost(input({ threads: [thread("t31", "Fixed since", { person: true })] }))).toEqual([
      dismiss,
    ]);
  });
});

describe("a thread a person started, MergeLoop replying in it later", () => {
  it("is not MergeLoop's", () => {
    const back = judged("f1", "The loop never ends", { sent_back: true });
    const mark = `${Review.FINDING_MARKS[0]}${Review.threadTitle("The loop never ends")} -->`;
    const t = thread("t11", "The loop never ends", {
      person: true,
      resolved: true,
      replies: [ours(`a finding\n\n${mark}`)],
    });
    const i = input({ findings: [back], threads: [t] });
    expect(threadedAmong([back], i.threads)).toEqual([]);
    expect(planPost(i)).toEqual([
      {
        kind: "review",
        head: HEAD,
        verdict: "REQUEST_CHANGES",
        body: summary(i, [0]),
        comments: [
          { path: "src/a.rs", line: Option.some(3), body: marked(threadBody(back, SHORT)) },
        ],
      },
    ]);
    expect(planPost(input({ threads: [t] }))).toEqual([dismiss]);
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
        bodies.push([s.body, `\n${REVIEW_MARKS[0]}\n${MARK}`]);
        for (const c of s.comments) {
          bodies.push([c.body, ` -->\n${MARK}`]);
          expect(Option.isSome(Review.findingTitle(c.body))).toBe(true);
        }
      }
      if (s.kind === "reply") bodies.push([s.body, `\n\n${REPLY_MARK}\n${MARK}`]);
    }
    for (const [b, end] of bodies) {
      expect([...b].length).toBeLessThanOrEqual(COMMENT_CHARS);
      expect(b.isWellFormed()).toBe(true);
      expect(b.endsWith(end)).toBe(true);
    }
    return bodies.map(([b]) => [...b].length);
  };

  it("fits a finding's long id in a new thread before its marks", () => {
    const fresh = judged("🦀".repeat(70_000), "The loop never ends", { sent_back: true });
    const steps = planPost(input({ findings: [fresh] }));
    expect(steps.map((s) => s.kind)).toEqual(["review"]);
    expect(bounded(steps)).toEqual([expect.any(Number), COMMENT_CHARS]);
    const [review] = steps;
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
