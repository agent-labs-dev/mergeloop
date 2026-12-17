// Each task's own parameters, as its job spec's task carries them on the wire, decoded exactly by
// the protocol's `Task`, with what GitHub shows bounded: a failed check's name and details, an
// author's reply, a human's answer and question. Each is taken at its bound and refused past it.
import { describe, expect, it } from "@effect/vitest";
import * as J from "../src/job.ts";
import { PARAMS, requestOf } from "./support/request.ts";

const finding = { title: "t", confidence: 80, lean: "change", finding: "f" };
const decode = (task: J.Task, params: unknown) => J.decodeRequest({ ...requestOf(task), params });
const ok = (task: J.Task, params: unknown) => expect(decode(task, params)._tag).toBe("Request");
const no = (task: J.Task, params: unknown, reason: string) =>
  expect(decode(task, params), JSON.stringify(params).slice(0, 100)).toEqual({
    _tag: "Invalid",
    reason,
  });
const failure = (name: string, details: string) => ({ name, details });

describe("a fix's failed checks", () => {
  it("are taken at their bounds", () => {
    ok("fix", { failures: Array.from({ length: J.FAILURES_MAX }, () => failure("t", "d")) });
    ok("fix", { failures: [failure("n".repeat(J.CHECK_NAME_MAX), "d".repeat(J.DETAILS_MAX))] });
    ok("fix", { failures: [] });
  });

  it("are refused past them, or not as the spec has them", () => {
    no(
      "fix",
      { failures: Array.from({ length: J.FAILURES_MAX + 1 }, () => failure("t", "d")) },
      "params.failures",
    );
    no("fix", { failures: [failure("n".repeat(J.CHECK_NAME_MAX + 1), "d")] }, "params.failures");
    no("fix", { failures: [failure("t", "d".repeat(J.DETAILS_MAX + 1))] }, "params.failures");
    no("fix", { failures: [{ ...failure("t", "d"), extra: 1 }] }, "params");
    no("fix", { failures: [{ name: "t" }] }, "params");
    no("fix", { failures: "1 failed" }, "params");
    no("fix", {}, "params");
    no("fix", { ...PARAMS.fix, more: 1 }, "params");
    const { params: _, ...without } = requestOf("fix") as Extract<J.Request, { task: "fix" }>;
    expect(J.decodeRequest(without)).toEqual({ _tag: "Invalid", reason: "fields" });
  });
});

describe("a review's own", () => {
  const answered = (note: string) => ({ finding, answer: { call: "change", note }, by: "ada" });
  const sentBack = (reply: string) => ({ finding, reply, resolved: false });

  it("are taken at their bounds", () => {
    ok("review", {
      ...PARAMS.review,
      answered: Array.from({ length: J.EARLIER_MAX }, () => answered("n")),
      sent_back: Array.from({ length: J.EARLIER_MAX }, () => sentBack("r")),
    });
    ok("review", {
      ...PARAMS.review,
      answered: [answered("n".repeat(J.SAID_MAX))],
      sent_back: [sentBack("r".repeat(J.SAID_MAX))],
      since: "since0",
      reviewed: "reviewed0",
    });
    for (const depth of ["quick", "standard", "deep"]) ok("review", { ...PARAMS.review, depth });
  });

  it("are refused past them, or not as the spec has them", () => {
    const many = Array.from({ length: J.EARLIER_MAX + 1 }, () => answered("n"));
    no("review", { ...PARAMS.review, answered: many }, "params.earlier");
    no("review", { ...PARAMS.review, sent_back: many.map(() => sentBack("r")) }, "params.earlier");
    no(
      "review",
      { ...PARAMS.review, answered: [answered("n".repeat(J.SAID_MAX + 1))] },
      "params.earlier",
    );
    no(
      "review",
      { ...PARAMS.review, sent_back: [sentBack("r".repeat(J.SAID_MAX + 1))] },
      "params.earlier",
    );
    no("review", { ...PARAMS.review, answered: [{ ...answered("n"), extra: 1 }] }, "params");
    no(
      "review",
      { ...PARAMS.review, sent_back: [{ ...sentBack("r"), finding: { ...finding, extra: 1 } }] },
      "params",
    );
    no("review", { ...PARAMS.review, depth: "deepest" }, "params");
    no("review", { ...PARAMS.review, max_turns: 1.5 }, "params");
    no("review", { ...PARAMS.review, max_turns: -1 }, "params");
    no("review", { ...PARAMS.review, max_turns: null }, "params");
    const { max_turns: _, ...noTurns } = PARAMS.review;
    no("review", noTurns, "params");
    no("review", { ...PARAMS.review, base: "main" }, "params");
  });
});

describe("an answer's own", () => {
  it("are taken at their bounds", () => {
    ok("answer", { ...PARAMS.answer, question: "q".repeat(J.SAID_MAX), sent_back: true });
  });

  it("are refused past them, or not as the spec has them", () => {
    no("answer", { ...PARAMS.answer, question: "q".repeat(J.SAID_MAX + 1) }, "params.question");
    no("answer", { ...PARAMS.answer, finding: { ...finding, confidence: "high" } }, "params");
    no("answer", { ...PARAMS.answer, sent_back: "yes" }, "params");
    const { sent_back: _, ...noSentBack } = PARAMS.answer;
    no("answer", noSentBack, "params");
    no("answer", { ...PARAMS.answer, reviewId: 1 }, "params");
  });
});
