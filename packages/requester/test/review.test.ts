// What the runner is asked for a review and for an answer, and what a delivered attempt of each
// comes to: the review's spec as the Rust's `Reviewing::run` and `question` fill it, each request
// one the runner takes, every ending the runner gives mapped, and the review's requester and the
// queue's each refusing the other's deliveries.

import { describe, expect, it } from "@effect/vitest";
import { RepoName, Review } from "@mergeloop/core";
import { type Front, Job, type Runner } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { make } from "../src/adapter.ts";
import type { Delivered } from "../src/contract.ts";
import { memoryJobLock } from "../src/jobLock.ts";
import { fromRequesterId } from "../src/request.ts";
import {
  answerEnded,
  answerRequest,
  type Built,
  CUT,
  fromReviewId,
  held,
  heldIn,
  REVIEW_BASE_TURNS,
  REVIEW_TAG,
  REVIEW_TIME_SECS,
  REVIEW_TURNS_PER_FILE,
  type ReviewAsk,
  reviewDeliveryOf,
  reviewEnded,
  reviewIdOf,
  reviewRequest,
} from "../src/review.ts";
import { memoryStackRecords } from "../src/stackRun.ts";
import { FakeRunner } from "./fakeRunner.ts";
import {
  delivered,
  failure,
  HEAD,
  output,
  PLACE,
  rebaseJob,
  rebaseOf,
  settings,
  TRUNK_SHA,
  unfinished,
} from "./support.ts";

const finding = Schema.decodeUnknownSync(Review.Finding)({
  id: "f1",
  title: "Retry loop has no cap",
  file: "src/retry.ts",
  line: 42,
  confidence: 90,
  lean: "change",
  finding: "The loop retries forever.",
});

const ask = (over: Partial<ReviewAsk> = {}): ReviewAsk => ({
  place: PLACE,
  repo: "o/r",
  pr: 7,
  review: 12,
  attempt: 1,
  head: HEAD,
  trunk: "main",
  onto: TRUNK_SHA,
  below: null,
  fork: false,
  settings: settings({ model: "claude-x" }),
  onPlan: false,
  depth: "standard",
  since: null,
  reviewed: null,
  answered: [],
  sentBack: [],
  files: 9,
  ...over,
});

/** Whether the runner takes `r`, with the tag the review's front binds. */
const takes = (r: Front.Asked) =>
  expect(
    Job.decodeRequest(JSON.parse(JSON.stringify({ ...r, requesterTag: REVIEW_TAG })))._tag,
  ).toBe("Request");

/** The request built, which the runner takes; fails the test if none could be. */
const made = (b: Built): Front.Asked => {
  if (b._tag !== "Request") throw new Error(b.why);
  takes(b.request);
  return b.request;
};

/** A finding as heavy as a review keeps one: every field the job reads, and all it does not. */
const heavy: Review.Finding = Schema.decodeUnknownSync(Review.Finding)({
  id: "f3",
  kind: "security",
  title: "Token compared loosely",
  file: "src/auth.ts",
  line: 7,
  confidence: 80,
  lean: "change",
  finding: "It compares with ==.",
  unsure: "Whether the caller already checks.",
  checked: ["the callers"],
  would_clear: "a test",
  suggestion: "Use a constant-time compare.",
  evidence: {
    command: "pnpm test auth",
    files: ["test/auth.test.ts"],
    patch: "+".repeat(5_000),
    output: "o".repeat(5_000),
    failed: true,
  },
  needs_human: true,
  verified: { needed: 2, votes: [{ verdict: "holds", why: "it is ==" }] },
  code: [{ number: 7, kind: "added", text: "if (a == b)", hot: true }],
  related: [{ file: "src/b.ts", line: 3, why: "caller", code: [] }],
  also_at: [{ file: "src/c.ts", line: 9, code: [{ number: 9, kind: "context", text: "x" }] }],
});

describe("a review's and an answer's requester ids", () => {
  it("name the review row, the question and the attempt, and read back", () => {
    const review = { kind: "review", pr: 7, review: 12, attempt: 2 } as const;
    const answer = { kind: "answer", pr: 7, review: 12, question: "q3", attempt: 1 } as const;
    expect(reviewIdOf(review)).toBe("r/7/12/2");
    expect(reviewIdOf(answer)).toBe("a/7/12/q3/1");
    expect(fromReviewId("r/7/12/2")).toEqual(review);
    expect(fromReviewId("a/7/12/q3/1")).toEqual(answer);
    const big = 10 ** 15 - 1;
    const longest = reviewIdOf({
      kind: "answer",
      pr: big,
      review: big,
      question: `q${big}`,
      attempt: big,
    });
    expect(Job.bytesOf(longest)).toBeLessThanOrEqual(66);
    expect(Job.bytesOf(longest)).toBeLessThanOrEqual(Job.TAG_MAX);
  });

  it("are never the queue's, nor the queue's theirs, nor any other shape", () => {
    for (const id of ["r/7/12/2", "a/7/12/q3/1"]) expect(fromRequesterId(id)).toBeUndefined();
    for (const id of [
      "q/1/1/0",
      "q/1/1/0~merge",
      "r/07/1/1",
      "r/1/1",
      "a/1/1/3/1",
      "a/1/1/q/1",
      "r/1/1/1/1",
    ])
      expect(fromReviewId(id), id).toBeUndefined();
    expect(() =>
      reviewIdOf({ kind: "answer", pr: 1, review: 1, question: "x", attempt: 1 }),
    ).toThrow(/another shape/);
  });
});

describe("a review's request, as the Rust's Reviewing::run fills its spec", () => {
  it("names its head, the base it reads from, the review's model, the repo's checks and its settings page", () => {
    const r = made(reviewRequest(ask()));
    // No tag: the review's front binds its own.
    expect(r).not.toHaveProperty("requesterTag");
    expect(r).toMatchObject({
      installationId: PLACE.installationId,
      repoId: PLACE.repoId,
      requesterId: "r/7/12/1",
      prNumber: 7,
      expectedHead: HEAD,
      task: "review",
      agent: true,
      trunk: "main",
      trunkSha: TRUNK_SHA,
      base: null,
      upstream: null,
      settings: {
        model: "claude-x",
        effort: "medium",
        verify: ["pnpm test"],
        settingsUrl: "https://mergeloop.test/o/settings",
      },
    });
    // A fork PR's job gets no page to add a key on.
    expect(made(reviewRequest(ask({ fork: true }))).settings.settingsUrl).toBeNull();
  });

  it("says whether its agent runs on the workspace's ChatGPT login, for a review and an answer", () => {
    const openai = settings({ provider: "openai", model: "gpt-x" });
    const review = made(reviewRequest(ask({ settings: openai, onPlan: true })));
    expect(review.settings).toMatchObject({ provider: "openai", onPlan: true });
    const answer = made(
      answerRequest({
        ...ask({ settings: openai, onPlan: true }),
        question: "q1",
        finding,
        text: "?",
        sentBack: false,
      }),
    );
    expect(answer.settings).toMatchObject({ provider: "openai", onPlan: true });
    expect(made(reviewRequest(ask())).settings.onPlan).toBe(false);
    // A plan for another provider's model is none the runner takes: no request is made.
    expect(reviewRequest(ask({ onPlan: true }))).toMatchObject({
      _tag: "Unbuildable",
      why: expect.stringContaining("not what the job runner takes"),
    });
  });

  it("runs on the review's own model where the repo sets one, for a review and an answer", () => {
    const own = settings({
      model: "claude-x",
      overrides: {
        rebase: Option.some({ provider: "anthropic" as const, model: "for-rebases" }),
        fix: Option.none(),
        review: Option.some({ provider: "openai" as const, model: "for-reviews" }),
      },
    });
    const expected = { provider: "openai", model: "for-reviews" };
    expect(made(reviewRequest(ask({ settings: own }))).settings).toMatchObject(expected);
    const q = answerRequest({
      ...ask({ settings: own }),
      question: "q1",
      finding,
      text: "?",
      sentBack: false,
    });
    expect(made(q).settings).toMatchObject(expected);
  });

  it("aStackLayersReviewReadsItsChangesFromTheLayerBelow", () => {
    const r = made(reviewRequest(ask({ below: "feature-1", onto: "c".repeat(40) })));
    expect(r).toMatchObject({ base: "feature-1", trunkSha: "c".repeat(40) });
  });

  it("aReviewEnforcesTheTurnLimitFromTheOrchestrator: its base turns and three per file", () => {
    const r = made(reviewRequest(ask({ files: 9 })));
    expect(r.task === "review" && r.params.max_turns).toBe(
      REVIEW_BASE_TURNS + 9 * REVIEW_TURNS_PER_FILE,
    );
    expect(REVIEW_BASE_TURNS).toBe(250);
    expect(REVIEW_TURNS_PER_FILE).toBe(3);
    expect(REVIEW_TIME_SECS).toBe(15 * 60);
  });

  it("aReviewSinceAnApprovalNamesOnlyTheQueuesCommits, and aReviewAfterFindingsWentBack reads what changed since", () => {
    const r = made(
      reviewRequest(ask({ since: "5".repeat(40), reviewed: "6".repeat(40), depth: "deep" })),
    );
    expect(r.task === "review" && r.params).toMatchObject({
      since: "5".repeat(40),
      reviewed: "6".repeat(40),
      depth: "deep",
    });
  });

  it("carries of earlier findings only what the job reads (unlike the Rust, which sent them whole)", () => {
    const r = made(
      reviewRequest(
        ask({
          answered: [
            { finding: heavy, answer: { call: "change", note: "cap it at 3" }, by: "mona" },
          ],
          sentBack: [{ finding: heavy, reply: "fixed in abc", resolved: true }],
        }),
      ),
    );
    if (r.task !== "review") throw new Error("not a review");
    const places = {
      title: "Token compared loosely",
      file: "src/auth.ts",
      line: 7,
      also_at: [{ file: "src/c.ts", line: 9, code: [] }],
    };
    const nothingElse = {
      finding: "",
      unsure: "",
      checked: [],
      would_clear: "",
      code: [],
      related: [],
      needs_human: false,
    };
    expect(r.params.sent_back).toEqual([
      {
        finding: expect.objectContaining({
          ...places,
          ...nothingElse,
          suggestion: "Use a constant-time compare.",
          evidence: { command: "pnpm test auth", files: [], patch: "", output: "", failed: true },
        }),
        reply: "fixed in abc",
        resolved: true,
      },
    ]);
    const sentFinding = (r.params.sent_back[0] as { finding: Record<string, unknown> }).finding;
    expect(sentFinding).not.toHaveProperty("verified");
    expect(r.params.answered).toEqual([
      {
        finding: expect.objectContaining({ ...places, ...nothingElse, suggestion: "" }),
        answer: { call: "change", note: "cap it at 3" },
        by: "mona",
      },
    ]);
  });

  it("cuts an author's reply once to its bound, ending so; a title, a path and a human's answer never", () => {
    const long = "é".repeat(20_000);
    const r = made(
      reviewRequest(ask({ sentBack: [{ finding: heavy, reply: long, resolved: false }] })),
    );
    const reply = r.task === "review" ? (r.params.sent_back[0] as { reply: string }).reply : "";
    expect(Job.bytesOf(reply)).toBeLessThanOrEqual(Job.TEXT_MAX);
    expect(reply.endsWith(CUT)).toBe(true);
    expect(held("short")).toBe("short");
    // A human's answer the runner cannot carry whole is not cut: no request is made, saying why.
    const note = "n".repeat(Job.TEXT_MAX + 1);
    const refused = reviewRequest(
      ask({ answered: [{ finding: heavy, answer: { call: "change", note }, by: "mona" }] }),
    );
    expect(refused).toMatchObject({
      _tag: "Unbuildable",
      why: expect.stringContaining("earlier heads"),
    });
  });

  it("fits however long the replies in its threads, each to an equal share of the room left", () => {
    // GitHub's longest comment, of text the request's JSON escapes most: quotes, breaks, controls.
    const nasty = '"\\\n\u0001é🦀'.repeat(Math.ceil(65_536 / 7)).slice(0, 65_536);
    const sentBack = Array.from({ length: 25 }, (_, i) => ({
      finding: { ...heavy, title: `finding ${i}` },
      reply: nasty,
      resolved: false,
    }));
    const r = made(reviewRequest(ask({ sentBack })));
    const replies =
      r.task === "review" ? r.params.sent_back.map((x) => (x as { reply: string }).reply) : [];
    expect(replies).toHaveLength(25);
    for (const reply of replies) {
      expect(reply.endsWith(CUT)).toBe(true);
      expect(Job.bytesOf(reply)).toBeLessThanOrEqual(Job.TEXT_MAX);
    }
    expect(Job.bytesOf(JSON.stringify(r))).toBeLessThanOrEqual(Job.REQUEST_MAX_BYTES);
  });

  it("fits with its tag, which the room is measured with: no slack is left beside it", () => {
    // Twenty-four plain replies, each held to its share, fill the room to the byte: measured
    // without the tag the front binds, the request would pass the runner's bound by the tag.
    const sentBack = Array.from({ length: 24 }, (_, i) => ({
      finding: { ...heavy, title: `finding ${i}` },
      reply: "x".repeat(20_000),
      resolved: false,
    }));
    const r = made(reviewRequest(ask({ sentBack })));
    const sent = Job.bytesOf(JSON.stringify({ ...r, requesterTag: REVIEW_TAG }));
    expect(sent).toBeLessThanOrEqual(Job.REQUEST_MAX_BYTES);
    expect(sent).toBeGreaterThan(Job.REQUEST_MAX_BYTES - 24);
  });

  it("leaves a short reply whole when another is long, as its share holds it", () => {
    const sentBack = [
      { finding: heavy, reply: "x".repeat(400_000), resolved: false },
      ...Array.from({ length: 24 }, (_, i) => ({
        finding: { ...heavy, title: `short ${i}` },
        reply: `fixed in commit ${i}`,
        resolved: true,
      })),
    ];
    const r = made(reviewRequest(ask({ sentBack })));
    const replies =
      r.task === "review" ? r.params.sent_back.map((x) => (x as { reply: string }).reply) : [];
    expect(replies[0]?.endsWith(CUT)).toBe(true);
    expect(replies.slice(1)).toEqual(Array.from({ length: 24 }, (_, i) => `fixed in commit ${i}`));
  });

  it("carries a review's every finding, sent back and answered, at the sizes reviews come in", () => {
    const typical = (i: number): Review.Finding => ({
      ...heavy,
      id: `f${i}`,
      title: `${"t".repeat(80)} ${i}`,
      suggestion: "s".repeat(400),
      also_at: [
        { file: "src/x.ts", line: Option.some(1), code: [] },
        { file: "src/y.ts", line: Option.some(2), code: [] },
      ],
    });
    const r = made(
      reviewRequest(
        ask({
          sentBack: Array.from({ length: 25 }, (_, i) => ({
            finding: typical(i),
            reply: "r".repeat(600),
            resolved: false,
          })),
          answered: Array.from({ length: 25 }, (_, i) => ({
            finding: typical(i),
            answer: { call: "change" as const, note: "n".repeat(300) },
            by: "mona",
          })),
        }),
      ),
    );
    expect(r.task === "review" && [r.params.sent_back.length, r.params.answered.length]).toEqual([
      25, 25,
    ]);
  });

  it("carries a sent-back finding's command only when it failed", () => {
    const passed: Review.Finding = Schema.decodeUnknownSync(Review.Finding)({
      ...Schema.encodeSync(Review.Finding)(heavy),
      evidence: { command: "pnpm test auth", files: [], patch: "", output: "", failed: false },
    });
    const r = made(
      reviewRequest(ask({ sentBack: [{ finding: passed, reply: "", resolved: false }] })),
    );
    const f = r.task === "review" ? (r.params.sent_back[0] as { finding: object }).finding : {};
    expect(f).not.toHaveProperty("evidence");
  });

  it("cuts a sent-back finding's change and command past their bound, ending so", () => {
    const long: Review.Finding = Schema.decodeUnknownSync(Review.Finding)({
      ...Schema.encodeSync(Review.Finding)(heavy),
      suggestion: "s".repeat(Job.TEXT_MAX + 1),
      evidence: {
        command: "c".repeat(Job.TEXT_MAX + 1),
        files: [],
        patch: "",
        output: "",
        failed: true,
      },
    });
    const r = made(
      reviewRequest(ask({ sentBack: [{ finding: long, reply: "", resolved: false }] })),
    );
    const f =
      r.task === "review"
        ? (
            r.params.sent_back[0] as {
              finding: { suggestion: string; evidence: { command: string } };
            }
          ).finding
        : undefined;
    for (const text of [f?.suggestion ?? "", f?.evidence.command ?? ""]) {
      expect(text.endsWith(CUT)).toBe(true);
      expect(Job.bytesOf(text)).toBeLessThanOrEqual(Job.TEXT_MAX);
    }
  });

  it("makes a reply well formed and without NUL, which the runner refuses", () => {
    const reply = "a\uD800b\0c";
    const r = made(reviewRequest(ask({ sentBack: [{ finding: heavy, reply, resolved: false }] })));
    const got = r.task === "review" ? (r.params.sent_back[0] as { reply: string }).reply : "";
    expect(got).toBe("a\uFFFDb\uFFFDc");
    expect(heldIn(reply, Job.TEXT_MAX, 3)).toBe("");
  });

  it("shares the room among the replies there are: an empty one takes none", () => {
    const sentBack = (empty: number) => [
      ...Array.from({ length: 2 }, (_, i) => ({
        finding: { ...heavy, title: `long ${i}` },
        reply: '"'.repeat(Job.TEXT_MAX),
        resolved: false,
      })),
      ...Array.from({ length: empty }, (_, i) => ({
        finding: { ...heavy, title: `empty ${i}` },
        reply: "",
        resolved: false,
      })),
    ];
    const replies = (r: Front.Asked) =>
      r.task === "review" ? r.params.sent_back.map((x) => (x as { reply: string }).reply) : [];
    // Two replies of quotes, each escaped to twice its bytes: the room is shared by two, so each
    // is the same length whether 0 or 23 empty ones stand beside them.
    const alone = replies(made(reviewRequest(ask({ sentBack: sentBack(0) }))));
    const among = replies(made(reviewRequest(ask({ sentBack: sentBack(23) }))));
    expect(among.slice(0, 2)).toEqual(alone);
    expect(among.slice(2)).toEqual(Array.from({ length: 23 }, () => ""));
  });

  it("says the runner's own reason when a refusal is not about size", () => {
    const b = reviewRequest(
      ask({ sentBack: [{ finding: { ...heavy, title: "a\0b" }, reply: "", resolved: false }] }),
    );
    expect(b).toMatchObject({ _tag: "Unbuildable" });
    expect(b._tag === "Unbuildable" && b.why).toMatch(
      /^what the review is told of earlier heads is not what the job runner takes \(params\./,
    );
  });

  it("is not made when what earlier heads carry, at their bounds, is more than the runner takes", () => {
    const big: Review.Finding = {
      ...heavy,
      title: "t".repeat(Job.TEXT_MAX),
      also_at: Array.from({ length: Job.PLACES_MAX }, () => ({
        file: "p".repeat(Job.TEXT_MAX),
        line: Option.some(1),
        code: [],
      })),
    };
    // One fits; a review's 25 at their bounds do not.
    expect(
      reviewRequest(ask({ sentBack: [{ finding: big, reply: "", resolved: false }] }))._tag,
    ).toBe("Request");
    const b = reviewRequest(
      ask({
        sentBack: Array.from({ length: 25 }, () => ({ finding: big, reply: "", resolved: false })),
      }),
    );
    expect(b).toMatchObject({
      _tag: "Unbuildable",
      why: expect.stringContaining("more than the job runner takes"),
    });
  });
});

describe("an answer's request, as the Rust's question fills its spec", () => {
  it("names the finding asked about by what its prompt reads, the question, and whether it went back", () => {
    const r = made(
      answerRequest({ ...ask(), question: "q2", finding: heavy, text: "why?", sentBack: true }),
    );
    expect(r).toMatchObject({ requesterId: "a/7/12/q2/1", task: "answer", expectedHead: HEAD });
    expect(r.task === "answer" && r.params).toMatchObject({
      question: "why?",
      sent_back: true,
      finding: {
        title: "Token compared loosely",
        file: "src/auth.ts",
        line: 7,
        finding: "It compares with ==.",
        suggestion: "Use a constant-time compare.",
        unsure: "",
        checked: [],
        code: [],
        related: [],
        also_at: [{ file: "src/c.ts", line: 9, code: [] }],
      },
    });
    const f = r.task === "answer" ? (r.params.finding as Record<string, unknown>) : {};
    expect(f).not.toHaveProperty("evidence");
    expect(f).not.toHaveProperty("verified");
    // A question about a finding not sent back reads what the agent could not tell instead.
    const q = made(
      answerRequest({ ...ask(), question: "q2", finding: heavy, text: "why?", sentBack: false }),
    );
    expect(q.task === "answer" && q.params.finding).toMatchObject({
      suggestion: "",
      unsure: "Whether the caller already checks.",
    });
  });

  it("cuts a long question and a long finding once to their bound, ending so", () => {
    const long = { ...heavy, finding: "f".repeat(20_000) };
    const r = made(
      answerRequest({
        ...ask(),
        question: "q2",
        finding: long,
        text: "?".repeat(100_000),
        sentBack: false,
      }),
    );
    if (r.task !== "answer") throw new Error("not an answer");
    expect(r.params.question.endsWith(CUT)).toBe(true);
    expect((r.params.finding as { finding: string }).finding.endsWith(CUT)).toBe(true);
  });
});

/** A delivery of the review's request, ended so. */
const reviewed = (
  ending: Runner.Result,
  ran: ReturnType<typeof unfinished> | null = null,
  more: Partial<Delivered> = {},
) => ({
  ...delivered(made(reviewRequest(ask({ depth: "deep", files: 9 }))), ending, ran, REVIEW_TAG),
  ...more,
});
const answered = (
  ending: Runner.Result,
  ran: ReturnType<typeof unfinished> | null = null,
  more: Partial<Delivered> = {},
) => ({
  ...delivered(
    made(answerRequest({ ...ask(), question: "q1", finding, text: "why?", sentBack: false })),
    ending,
    ran,
    REVIEW_TAG,
  ),
  ...more,
});

describe("a delivered review attempt, as the Rust's run_job read the job's end", () => {
  const budget: Review.Budget = {
    provider: "anthropic",
    model: "claude-x",
    effort: "medium",
    depth: "deep",
    timeout_secs: REVIEW_TIME_SECS,
    max_turns: REVIEW_BASE_TURNS + 9 * REVIEW_TURNS_PER_FILE,
  };
  const out = { summary: "s", findings: [] };

  it("done is its findings; done with none is a failure", () => {
    expect(reviewEnded(reviewed(output(), null, { review: out }))).toEqual({
      kind: "reviewed",
      output: out,
    });
    expect(reviewEnded(reviewed(output()))).toEqual({
      kind: "failed",
      why: "the job wrote no review",
    });
  });

  it("out of its time or turns is a limit of the budget it ran on", () => {
    const time: Review.RanOut = { limit: "time", budget };
    const turns: Review.RanOut = { limit: "turns", budget };
    expect(
      reviewEnded(reviewed(failure("Unfinished", "x"), unfinished("timed_out", "15 min"))),
    ).toEqual({
      kind: "ranOut",
      ranOut: time,
      why: `${Review.displayRanOut(time)}: 15 min`,
    });
    expect(
      reviewEnded(reviewed(failure("Unfinished", "x"), unfinished("over_turns", "109 turns"))),
    ).toEqual({
      kind: "ranOut",
      ranOut: turns,
      why: `${Review.displayRanOut(turns)}: 109 turns`,
    });
    // The runner's own ceiling is not the agent's time: tried again, as the Rust's executor's.
    expect(reviewEnded(reviewed(failure("DeadlineExceeded", "past 42 min")))).toEqual({
      kind: "failed",
      why: "the job did not finish in the job runner's time: past 42 min",
    });
  });

  it("each other end: unavailable, out of date, never run, or failed with why", () => {
    expect(
      reviewEnded(reviewed(failure("Unfinished", "x"), unfinished("unavailable", "no credit"))),
    ).toEqual({
      kind: "unavailable",
      why: "no credit",
    });
    // Only the program's report says so (`ran.outcome`): an ending's `agentUnavailable` does not.
    expect(reviewEnded(reviewed(failure("Unfinished", "no credit", "anthropic")))).toEqual({
      kind: "failed",
      why: "no credit",
    });
    expect(
      reviewEnded(reviewed(failure("Unfinished", "x"), unfinished("failed", "no answer"))),
    ).toEqual({
      kind: "failed",
      why: "no answer",
    });
    expect(reviewEnded(reviewed(failure("HeadMoved", "head moved")))).toEqual({ kind: "outdated" });
    for (const f of [
      "NotStarted",
      "BootFailed",
      "Lost",
      "Cancelled",
      "MoveFailed",
      "MoveUnknown",
      "Refused",
    ] as const)
      expect(reviewEnded(reviewed(failure(f, "why")))).toEqual({
        kind: "failed",
        why: "the job did not run: why",
      });
    for (const f of ["Conflict", "Rejected", "Invalid", "Unfinished"] as const)
      expect(reviewEnded(reviewed(failure(f, "why")))).toEqual({ kind: "failed", why: "why" });
  });

  it("takes every ending the runner gives", () => {
    // Every failure of the runner's, checked against its type: one added there fails to build here.
    const every: Record<Runner.Failure | "Unfinished", true> = {
      NotStarted: true,
      BootFailed: true,
      Lost: true,
      DeadlineExceeded: true,
      Cancelled: true,
      HeadMoved: true,
      MoveFailed: true,
      MoveUnknown: true,
      Refused: true,
      Conflict: true,
      Rejected: true,
      Invalid: true,
      Unfinished: true,
    };
    for (const f of Object.keys(every) as Array<keyof typeof every>) {
      expect(reviewEnded(reviewed(failure(f, "w"))).kind).not.toBe("reviewed");
      expect(reviewEnded(reviewed(failure(f, "w"))).kind).not.toBe("ranOut");
      expect(answerEnded(answered(failure(f, "w"))).kind).toBe("failed");
    }
  });
});

describe("a delivered answer attempt", () => {
  it("is the agent's answer, or why it gave none", () => {
    expect(answerEnded(answered(output(), null, { answer: "It holds." }))).toEqual({
      kind: "answered",
      text: "It holds.",
    });
    expect(answerEnded(answered(output()))).toEqual({
      kind: "failed",
      why: "the job wrote no answer",
    });
    expect(
      answerEnded(answered(failure("Unfinished", "x"), unfinished("timed_out", "late"))),
    ).toEqual({
      kind: "failed",
      why: "late",
    });
    expect(
      answerEnded(answered(failure("Unfinished", "x"), unfinished("unavailable", "no credit"))),
    ).toEqual({ kind: "unavailable", why: "no credit" });
    // Only the program's report says so (`ran.outcome`): an ending's `agentUnavailable` does not.
    expect(answerEnded(answered(failure("Unfinished", "no credit", "anthropic")))).not.toEqual({
      kind: "unavailable",
      why: "no credit",
    });
    expect(answerEnded(answered(failure("DeadlineExceeded", "late")))).toEqual({
      kind: "failed",
      why: "the job did not finish in the job runner's time: late",
    });
    expect(answerEnded(answered(failure("HeadMoved", "head moved")))).toEqual({
      kind: "failed",
      why: "The PR moved on since the review: its new head gets a review of its own.",
    });
    expect(answerEnded(answered(failure("Lost", "gone")))).toEqual({
      kind: "failed",
      why: "the job did not run: gone",
    });
    expect(answerEnded(answered(failure("Invalid", "bad file")))).toEqual({
      kind: "failed",
      why: "bad file",
    });
  });
});

describe("the review's requester and the queue's", () => {
  it("the review's takes its own, and leaves the queue's and another place's", () => {
    expect(reviewDeliveryOf(PLACE, reviewed(output()))).toEqual(
      Option.some({ kind: "review", pr: 7, review: 12, attempt: 1 }),
    );
    expect(reviewDeliveryOf(PLACE, answered(output()))).toMatchObject(
      Option.some({ kind: "answer" }),
    );
    const queues = delivered(rebaseOf(rebaseJob()), output());
    expect(reviewDeliveryOf(PLACE, queues)).toEqual(Option.none());
    const d = reviewed(output());
    for (const who of [
      { requesterTag: "queue" },
      { installationId: 8 },
      { repoId: 71 },
      { requesterId: "q/1/1/0" },
    ])
      expect(reviewDeliveryOf(PLACE, { ...d, who: { ...d.who, ...who } })).toEqual(Option.none());
    // An answer's id on a review's request is not one this requester made.
    expect(
      reviewDeliveryOf(PLACE, { ...d, who: { ...d.who, requesterId: "a/7/12/q1/1" } }),
    ).toEqual(Option.none());
  });

  it.effect("the queue's leaves the review's unacked, as not its own", () =>
    Effect.gen(function* () {
      const fake = new FakeRunner();
      const runner = fake.port;
      const nothing = () => Effect.die("never asked");
      const adapter = make({
        place: PLACE,
        repo: Option.getOrThrow(RepoName.parse("o/r")),
        repoNodeId: Effect.succeed("R"),
        runs: { counted: () => Effect.void, takenBack: () => Effect.void },
        lock: memoryJobLock(),
        runner,
        github: {
          behind: nothing,
          branchRules: nothing,
          branchSha: nothing,
          pullRequest: nothing,
          stackLayers: nothing,
          commitTree: nothing,
          commit: nothing,
        },
        gitData: {
          createCommit: nothing,
          forceUpdateBranch: nothing,
          setTitle: nothing,
          updateBranches: nothing,
          createRef: nothing,
          deleteRef: nothing,
        },
        stacks: memoryStackRecords(),
        onPlan: nothing,
        hasKey: nothing,
        job: nothing,
        finished: nothing,
        asked: () => Effect.void,
        extended: nothing,
        history: { record: nothing, spent: nothing },
      });
      for (const d of [
        reviewed(output(), null, { review: { summary: "s", findings: [] } }),
        answered(output()),
      ])
        expect([yield* adapter.delivered(d), adapter.started(d.who)]).toEqual(["leave", false]);
      // Its tag alone keeps it the review's, whatever its id looks like.
      const queues = delivered(rebaseOf(rebaseJob()), output());
      const reviews = { ...queues, who: { ...queues.who, requesterTag: REVIEW_TAG } };
      expect([yield* adapter.delivered(reviews), adapter.started(reviews.who)]).toEqual([
        "leave",
        false,
      ]);
      expect(fake.calls).toEqual([]);
    }),
  );
});
