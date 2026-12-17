// What the runner delivers for an attempt: how the done check's answer becomes the machine's
// result, the program's outcome as the refund rule allows it, and the delivery's worst-case size.
import { describe, expect, it } from "@effect/vitest";
import type { Metered } from "@mergeloop/core";
import type { JobOutcome, JobResult } from "@mergeloop/protocol";
import * as D from "../src/delivered.ts";
import * as J from "../src/job.ts";
import * as M from "../src/mailbox.ts";
import type * as R from "../src/runner.ts";
import { requestOf } from "./support/request.ts";

const part = (name: M.Part["name"], seq: number, digit: string): M.Part => ({
  name,
  seq,
  length: 1,
  sha256: digit.repeat(64),
});
const result = (outcome: JobOutcome): JobResult => ({
  outcome,
  events: [{ kind: "verify", message: "make test" }],
});
const accepted = (outcome: JobOutcome): D.Checked => ({
  _tag: "Accepted",
  result: result(outcome),
});

describe("the done check's answer, as the machine takes it", () => {
  it("is the checks' reason when they refused the files", () => {
    expect(D.endingOf({ _tag: "Invalid", reason: "no result.json" }, [])).toEqual({
      _tag: "Failure",
      failure: "Invalid",
      reason: "no result.json",
    });
  });

  it("is Unfinished, with the program's reason, for every outcome but done", () => {
    for (const type of ["failed", "timed_out", "over_turns", "unavailable"] as const)
      expect(D.endingOf(accepted({ type, reason: `why ${type}` }), []), type).toEqual({
        _tag: "Failure",
        failure: "Unfinished",
        reason: `why ${type}`,
      });
  });

  it("is the parts it handed back, in the order uploaded, when done", () => {
    const parts = [
      part("result.bundle", 2, "2"),
      part("result.json", 0, "0"),
      part("result.bundle", 1, "1"),
    ];
    expect(D.endingOf(accepted({ type: "done" }), parts)).toEqual({
      _tag: "Output",
      output: ["0", "1", "2"].map((d) => d.repeat(64)).join(","),
    });
  });
});

describe("the program's outcome, as the requester is told it", () => {
  const unavailable: JobOutcome = { type: "unavailable", reason: "credit balance is too low" };
  const failed: JobOutcome = { type: "failed", reason: "credit balance is too low" };

  it("is unavailable only when a provider refused and no model ever answered", () => {
    expect(D.allowed(unavailable, { refusals: 1, responses: 0 })).toEqual(unavailable);
    expect(D.allowed(unavailable, { refusals: 0, responses: 0 })).toEqual(failed);
    expect(D.allowed(unavailable, { refusals: 3, responses: 1 })).toEqual(failed);
    // A job granted no model was never refused by a provider.
    expect(D.allowed(unavailable, null)).toEqual(failed);
  });

  it("is every other outcome as the program said it", () => {
    for (const o of [
      { type: "done" },
      { type: "failed", reason: "r" },
      { type: "timed_out", reason: "r" },
      { type: "over_turns", reason: "r" },
    ] as const)
      expect(D.allowed(o, null)).toEqual(o);
  });
});

describe("a delivery", () => {
  const job = {
    request: requestOf("fix"),
    digest: "d".repeat(64),
    attempt: 3,
    acceptedAt: 0,
    runs: 1,
    checks: 0,
    phase: { _tag: "Accepting", leased: true },
  } as unknown as R.Job;

  /** What the proxy's record metered: a model answered twice. */
  const metered: Metered.Summary = {
    unit: "usd",
    amount: 0.25,
    tokens: { input: 10, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 4 },
    model: "claude-opus-5-5",
    refusals: 0,
    responses: 2,
    cut: 0,
  };

  it("names its job, its attempt and the request it ran, with the program's report as allowed, and what it spent", () => {
    const ending: R.Result = { _tag: "Failure", failure: "Unfinished", reason: "out of credit" };
    const ran = result({ type: "unavailable", reason: "out of credit" });
    expect(D.deliveredOf(job, ending, { result: ran }, metered)).toEqual({
      who: {
        requesterTag: job.request.requesterTag,
        installationId: job.request.installationId,
        repoId: job.request.repoId,
        requesterId: job.request.requesterId,
      },
      attempt: 3,
      request: job.request,
      digest: "d".repeat(64),
      ending,
      ran: { ...ran, outcome: { type: "failed", reason: "out of credit" } },
      review: null,
      answer: null,
      metered,
    });
    // A provider that refused and no model that answered: the program's word stands.
    const refused = { ...metered, refusals: 1, responses: 0 };
    expect(D.deliveredOf(job, ending, { result: ran }, refused).ran?.outcome).toEqual(ran.outcome);
    // Never granted the proxy: nothing metered, and never unavailable.
    const none = D.deliveredOf(job, ending, { result: ran }, undefined);
    expect([none.metered, none.ran?.outcome.type]).toEqual([null, "failed"]);
    expect(
      D.deliveredOf(job, { _tag: "Output", output: "a".repeat(40) }, null, undefined).ran,
    ).toBeNull();
  });

  it("carries a done review's findings and a done question's answer, as the done check decoded them", () => {
    const done = result({ type: "done" });
    const review = { summary: "s", findings: [] } as unknown as D.Handed["review"];
    const reviewed = D.deliveredOf(
      job,
      { _tag: "Output", output: "o" },
      { result: done, review },
      undefined,
    );
    expect([reviewed.review, reviewed.answer]).toEqual([review, null]);
    const answered = D.deliveredOf(
      job,
      { _tag: "Output", output: "o" },
      { result: done, answer: "a" },
      undefined,
    );
    expect([answered.review, answered.answer]).toEqual([null, "a"]);
  });

  it("is within one RPC's limit at its worst, and past what one queue message holds", () => {
    // Its worst: the request at its bound; the program's report at `result.json`'s budget, which
    // its compact encoding never exceeds; an ending's reason at the done checks' longest string,
    // each byte escaped into six; and room for the rest.
    const STRING_MAX = 16_384;
    // A review's findings or an answer, at its file's budget: never both, one task's own file.
    const file = Math.max(M.FILE_MAX["review.json"], M.FILE_MAX["answer.md"]);
    const worst = J.REQUEST_MAX_BYTES + M.FILE_MAX["result.json"] + file + 6 * STRING_MAX + 4096;
    console.log(`a delivery at its worst: ${worst} bytes`);
    expect(worst).toBe(3_641_344);
    // Workers RPC takes 32 MiB; a Cloudflare Queues message, 128 KB.
    expect(worst).toBeLessThan((32 * 1024 * 1024) / 8);
    expect(worst).toBeGreaterThan(128 * 1000);
  });
});
