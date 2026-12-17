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
    no("fix", { failures: [failure("n".repeat(J.CHECK_NAME_MAX + 1), "d")] }, "params.name");
    no("fix", { failures: [failure("t", "d".repeat(J.DETAILS_MAX + 1))] }, "params.details");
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
      answered: [answered("n".repeat(J.TEXT_MAX))],
      sent_back: [sentBack("r".repeat(J.TEXT_MAX))],
      since: "5".repeat(40),
      reviewed: "6".repeat(40),
    });
    for (const depth of ["quick", "standard", "deep"]) ok("review", { ...PARAMS.review, depth });
  });

  it("are refused past them, or not as the spec has them", () => {
    const many = Array.from({ length: J.EARLIER_MAX + 1 }, () => answered("n"));
    no("review", { ...PARAMS.review, answered: many }, "params.answered");
    no(
      "review",
      { ...PARAMS.review, sent_back: many.map(() => sentBack("r")) },
      "params.sent_back",
    );
    no(
      "review",
      { ...PARAMS.review, answered: [answered("n".repeat(J.TEXT_MAX + 1))] },
      "params.note",
    );
    no(
      "review",
      { ...PARAMS.review, sent_back: [sentBack("r".repeat(J.TEXT_MAX + 1))] },
      "params.reply",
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
    ok("answer", { ...PARAMS.answer, question: "q".repeat(J.TEXT_MAX), sent_back: true });
  });

  it("are refused past them, or not as the spec has them", () => {
    no("answer", { ...PARAMS.answer, question: "q".repeat(J.TEXT_MAX + 1) }, "params.question");
    no("answer", { ...PARAMS.answer, finding: { ...finding, confidence: "high" } }, "params");
    no("answer", { ...PARAMS.answer, sent_back: "yes" }, "params");
    const { sent_back: _, ...noSentBack } = PARAMS.answer;
    no("answer", noSentBack, "params");
    no("answer", { ...PARAMS.answer, reviewId: 1 }, "params");
  });
});

describe("what any task's parameters hold", () => {
  const place = (file: string) => ({ file });
  const line = { kind: "added", number: 1, text: "x" };
  const sentBack = (f: Record<string, unknown>) => ({
    finding: { ...finding, ...f },
    reply: "",
    resolved: false,
  });
  const review = (f: Record<string, unknown>) => ({ ...PARAMS.review, sent_back: [sentBack(f)] });

  it("are held to the bounds their bodies say", () => {
    expect([
      J.TEXT_MAX,
      J.LIST_MAX,
      J.FAILURES_MAX,
      J.CHECK_NAME_MAX,
      J.DETAILS_MAX,
      J.EARLIER_MAX,
      J.BY_MAX,
      J.PLACES_MAX,
      J.VOTES_MAX,
      J.TAG_MAX,
      J.PARAMS_MAX_BYTES,
      J.REQUEST_MAX_BYTES,
    ]).toEqual([16_384, 200, 32, 256, 32_768, 100, 256, 20, 9, 256, 524_288, 393_216]);
  });

  it("hold every text in bytes of UTF-8, with no NUL and no lone surrogate", () => {
    const at = "漢".repeat(Math.floor(J.DETAILS_MAX / 3));
    ok("fix", { failures: [failure("t", at)] });
    no("fix", { failures: [failure("t", `${at}漢`)] }, "params.details");
    no("fix", { failures: [failure("t", "a\u0000b")] }, "params.details");
    no("fix", { failures: [failure("t\ud800", "d")] }, "params.name");
    no("answer", { ...PARAMS.answer, question: "why\u0000" }, "params.question");
    no("review", review({ finding: "f\u0000" }), "params.finding");
    ok("answer", { ...PARAMS.answer, question: "" });
  });

  it("hold every list within its bound, a finding's own among them", () => {
    const n = (k: number, make: (i: number) => unknown) =>
      Array.from({ length: k }, (_, i) => make(i));
    ok(
      "review",
      review({ also_at: n(J.PLACES_MAX, (i) => place(`a${i}`)), code: n(J.LIST_MAX, () => line) }),
    );
    no("review", review({ also_at: n(J.PLACES_MAX + 1, (i) => place(`a${i}`)) }), "params.also_at");
    no(
      "review",
      review({ related: n(J.PLACES_MAX + 1, () => ({ file: "r", why: "w" })) }),
      "params.related",
    );
    no("review", review({ code: n(J.LIST_MAX + 1, () => line) }), "params.code");
    no(
      "review",
      review({
        verified: { needed: 2, votes: n(J.VOTES_MAX + 1, () => ({ verdict: "holds", why: "" })) },
      }),
      "params.votes",
    );
    no(
      "review",
      review({ evidence: { command: "c", files: n(J.PLACES_MAX + 1, (i) => `f${i}`) } }),
      "params.files",
    );
    no(
      "review",
      {
        ...PARAMS.review,
        answered: [{ finding, answer: { call: "fine" }, by: "b".repeat(J.BY_MAX + 1) }],
      },
      "params.by",
    );
  });

  it("are within the request's bound in bytes of UTF-8, not in its characters", () => {
    // Three-byte characters: within the bound in characters, past it in bytes.
    const details = "漢".repeat(Math.floor(J.DETAILS_MAX / 3));
    const k = Math.ceil(J.REQUEST_MAX_BYTES / J.DETAILS_MAX) + 1;
    const request = {
      ...requestOf("fix"),
      params: { failures: Array.from({ length: k }, () => failure("t", details)) },
    };
    expect(JSON.stringify(request).length).toBeLessThan(J.REQUEST_MAX_BYTES);
    expect(J.decodeRequest(request)).toEqual({ _tag: "Invalid", reason: "too large" });
  });

  it("take an answer with no note, and refuse parameters that are no object", () => {
    ok("review", {
      ...PARAMS.review,
      answered: [{ finding, answer: { call: "fine" }, by: "ada" }],
    });
    for (const params of [null, 1, "x", [PARAMS.fix]]) no("fix", params, "params");
  });

  it("name a review's approved and reviewed heads by their ids", () => {
    for (const bad of ["since0", "", "-evil", "0".repeat(40), "A".repeat(40)]) {
      no("review", { ...PARAMS.review, since: bad }, "params.since");
      no("review", { ...PARAMS.review, reviewed: bad }, "params.reviewed");
    }
    ok("review", { ...PARAMS.review, since: "5".repeat(64), reviewed: "6".repeat(40) });
  });

  it("say a finding's settled as the protocol has it, or not at all", () => {
    for (const settled of ["fixed", "wrong", "intended", null]) ok("review", review({ settled }));
    for (const settled of ["done", 1, { a: 1 }, ["fixed"]]) {
      no("review", review({ settled }), "params.settled");
      no("answer", { ...PARAMS.answer, finding: { ...finding, settled } }, "params.settled");
    }
  });

  it("are counted as the spec carries them, every default filled in", () => {
    // Places of one character each, which the spec writes with their line and their code, and
    // code to fill the request: within the request's own bound, past the parameters' once filled in.
    const item = (k: number, make: () => unknown) => Array.from({ length: k }, make);
    const big = sentBack({
      also_at: item(J.PLACES_MAX, () => place("x")),
      related: item(J.PLACES_MAX, () => ({ file: "x", why: "" })),
      code: item(75, () => line),
    });
    const params = { ...PARAMS.review, sent_back: item(J.EARLIER_MAX, () => big) };
    expect(JSON.stringify({ ...requestOf("review"), params }).length).toBeLessThan(
      J.REQUEST_MAX_BYTES,
    );
    no("review", params, "params.size");
    // Half as many, filled in, are within it.
    ok("review", { ...params, sent_back: item(J.EARLIER_MAX / 2, () => big) });
  });
});
