// Requests for the tests: every task's shape, a review's and an answer's with their parameters.
import type * as J from "../../src/job.ts";

/** The commit a test's job goes onto. */
export const TRUNK_SHA = "7".repeat(40);

export const PARAMS = {
  review: { base: "main", since: null, settings: { model: "m" } },
  answer: {
    reviewId: 1,
    question: { id: "q1", finding: null, body: "why?" },
    settings: { model: "m" },
  },
} as const satisfies { review: J.ReviewParams; answer: J.AnswerParams };

/** A request for `task`, with what `more` gives over the defaults. */
export const requestOf = (task: J.Task = "review", more: Partial<J.Request> = {}): J.Request => {
  const params = task === "review" || task === "answer" ? { params: PARAMS[task] } : {};
  return {
    requesterTag: "queue",
    installationId: 7,
    repoId: 42,
    requesterId: "w1",
    prNumber: 5,
    expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
    agent: true,
    publishMode: "move",
    trunk: "main",
    trunkSha: TRUNK_SHA,
    base: null,
    upstream: null,
    update: "rebase",
    ...params,
    ...more,
    task,
  } as J.Request;
};
