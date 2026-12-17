// What the runner is asked for a review and for an answer, and what a delivered attempt of each
// comes to: the review's spec as the Rust's `Reviewing::run` and `question` fill it, each request
// one the runner takes, every ending the runner gives mapped, and the review's requester and the
// queue's each refusing the other's deliveries.
import { describe, expect, it } from "@effect/vitest";
import { RepoName, Review } from "@mergeloop/core";
import { Job, type Runner } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { make } from "../src/adapter.ts";
import type { Delivered, Ending, RunnerPort } from "../src/contract.ts";
import { fromRequesterId } from "../src/request.ts";
import {
  answerEnded,
  answerRequest,
  fromReviewId,
  REVIEW_BASE_TURNS,
  REVIEW_TAG,
  REVIEW_TIME_SECS,
  type ReviewAsk,
  reviewDeliveryOf,
  reviewEnded,
  reviewIdOf,
  reviewRequest,
} from "../src/review.ts";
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
  depth: "standard",
  since: null,
  reviewed: null,
  answered: [],
  sentBack: [],
  files: 9,
  ...over,
});

const takes = (r: Job.Request) =>
  expect(Job.decodeRequest(JSON.parse(JSON.stringify(r)))._tag).toBe("Request");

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
  it("names its head, the base it reads from, the review's model and its settings page", () => {
    const r = reviewRequest(ask());
    expect(r).toMatchObject({
      requesterTag: REVIEW_TAG,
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
        settingsUrl: "https://mergeloop.test/o/settings",
      },
    });
    takes(r);
    // A fork PR's job gets no page to add a key on.
    expect(reviewRequest(ask({ fork: true })).settings.settingsUrl).toBeNull();
  });

  it("aStackLayersReviewReadsItsChangesFromTheLayerBelow", () => {
    const r = reviewRequest(ask({ below: "feature-1", onto: "c".repeat(40) }));
    expect(r).toMatchObject({ base: "feature-1", trunkSha: "c".repeat(40) });
    takes(r);
  });

  it("aReviewEnforcesTheTurnLimitFromTheOrchestrator: its base turns and one per file", () => {
    const r = reviewRequest(ask({ files: 9 }));
    expect(r.task === "review" && r.params.max_turns).toBe(REVIEW_BASE_TURNS + 9);
    expect(REVIEW_BASE_TURNS).toBe(100);
    expect(REVIEW_TIME_SECS).toBe(15 * 60);
  });

  it("aReviewSinceAnApprovalNamesOnlyTheQueuesCommits, and aReviewAfterFindingsWentBack reads what changed since", () => {
    const r = reviewRequest(
      ask({ since: "5".repeat(40), reviewed: "6".repeat(40), depth: "deep" }),
    );
    expect(r.task === "review" && r.params).toMatchObject({
      since: "5".repeat(40),
      reviewed: "6".repeat(40),
      depth: "deep",
    });
    takes(r);
  });

  it("carries what humans answered and what went back, with the author's reply", () => {
    const r = reviewRequest(
      ask({
        answered: [{ finding, answer: { call: "change", note: "cap it at 3" }, by: "mona" }],
        sentBack: [{ finding, reply: "fixed in abc", resolved: true }],
      }),
    );
    takes(r);
    expect(r.task === "review" && r.params.answered).toEqual([
      expect.objectContaining({ answer: { call: "change", note: "cap it at 3" }, by: "mona" }),
    ]);
    expect(r.task === "review" && r.params.sent_back).toEqual([
      expect.objectContaining({ reply: "fixed in abc", resolved: true }),
    ]);
  });

  it("holds earlier heads' findings and replies to the runner's bounds (unlike the Rust, which sent them whole)", () => {
    const heavy: Review.Finding = {
      ...finding,
      finding: "f".repeat(100_000),
      evidence: Option.some({
        command: "c",
        files: Array.from({ length: 40 }, (_, i) => `t${i}.ts`),
        patch: "+".repeat(500_000),
        output: "o".repeat(70_000),
        failed: true,
        truncated: Option.none(),
      }),
    };
    const r = reviewRequest(
      ask({
        sentBack: Array.from({ length: 150 }, () => ({
          finding: heavy,
          reply: "r".repeat(50_000),
          resolved: false,
        })),
        answered: Array.from({ length: 150 }, () => ({
          finding: heavy,
          answer: { call: "fine" },
          by: "b".repeat(1_000),
        })),
      }),
    );
    takes(r);
    expect(r.task === "review" && r.params.sent_back.length).toBe(Job.EARLIER_MAX);
    expect(Job.bytesOf(JSON.stringify(r))).toBeLessThanOrEqual(Job.REQUEST_MAX_BYTES);
  });
});

describe("an answer's request, as the Rust's question fills its spec", () => {
  it("names the finding asked about, the question, and whether it went back", () => {
    const r = answerRequest({ ...ask(), question: "q2", finding, text: "why?", sentBack: true });
    expect(r).toMatchObject({ requesterId: "a/7/12/q2/1", task: "answer", expectedHead: HEAD });
    expect(r.task === "answer" && r.params).toMatchObject({
      question: "why?",
      sent_back: true,
      finding: expect.objectContaining({ id: "f1", title: "Retry loop has no cap" }),
    });
    takes(r);
    // A question as long as anything a person writes is held to the runner's bound.
    const long = answerRequest({
      ...ask(),
      question: "q2",
      finding,
      text: "?".repeat(100_000),
      sentBack: false,
    });
    takes(long);
  });
});

/** A delivery of the review's request, ended so. */
const reviewed = (
  ending: Ending,
  ran: ReturnType<typeof unfinished> | null = null,
  more: Partial<Delivered> = {},
) => ({
  ...delivered(reviewRequest(ask({ depth: "deep", files: 9 })), ending, ran),
  ...more,
});
const answered = (
  ending: Ending,
  ran: ReturnType<typeof unfinished> | null = null,
  more: Partial<Delivered> = {},
) => ({
  ...delivered(
    answerRequest({ ...ask(), question: "q1", finding, text: "why?", sentBack: false }),
    ending,
    ran,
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
    max_turns: REVIEW_BASE_TURNS + 9,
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
    // The runner's own deadline: out of its time too.
    expect(reviewEnded(reviewed(failure("DeadlineExceeded", "past 42 min")))).toMatchObject({
      kind: "ranOut",
      ranOut: time,
    });
  });

  it("each other end: unavailable, out of date, never run, or failed with why", () => {
    expect(
      reviewEnded(reviewed(failure("Unfinished", "x"), unfinished("unavailable", "no credit"))),
    ).toEqual({
      kind: "unavailable",
      why: "no credit",
    });
    expect(reviewEnded(reviewed(failure("Unfinished", "no credit", "anthropic")))).toEqual({
      kind: "unavailable",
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
    const failures: ReadonlyArray<Extract<Runner.Result, { _tag: "Failure" }>["failure"]> = [
      "NotStarted",
      "BootFailed",
      "Lost",
      "DeadlineExceeded",
      "Cancelled",
      "HeadMoved",
      "MoveFailed",
      "MoveUnknown",
      "Refused",
      "Conflict",
      "Rejected",
      "Invalid",
    ];
    for (const f of failures) {
      expect(reviewEnded(reviewed(failure(f, "w"))).kind).not.toBe("reviewed");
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
      const acks: Array<string> = [];
      const runner: RunnerPort = {
        start: () => Effect.succeed({ _tag: "Accepted", acceptedAt: 0 }),
        status: () => Effect.succeed(undefined),
        cancel: () => Effect.void,
        ack: (who) => Effect.sync(() => void acks.push(who.requesterId)),
      };
      const nothing = () => Effect.die("never asked");
      const adapter = make({
        place: PLACE,
        repo: Option.getOrThrow(RepoName.parse("o/r")),
        repoNodeId: Effect.succeed("R"),
        runner,
        github: {
          behind: nothing,
          branchRules: nothing,
          branchSha: nothing,
          commitTree: nothing,
          commit: nothing,
        },
        gitData: { createCommit: nothing, forceUpdateBranch: nothing, setTitle: nothing },
        hasKey: nothing,
        job: nothing,
        finished: nothing,
        extended: nothing,
        history: { record: nothing, spent: nothing },
      });
      for (const d of [
        reviewed(output(), null, { review: { summary: "s", findings: [] } }),
        answered(output()),
      ])
        expect(yield* adapter.delivered(d)).toBe("not ours");
      // Its tag alone keeps it the review's, whatever its id looks like.
      const queues = delivered(rebaseOf(rebaseJob()), output());
      expect(
        yield* adapter.delivered({ ...queues, who: { ...queues.who, requesterTag: REVIEW_TAG } }),
      ).toBe("not ours");
      expect(acks).toEqual([]);
    }),
  );
});
