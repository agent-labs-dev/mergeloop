// The review's summary, held byte for byte to what the Rust writes of the same inputs
// (`fixtures/texts.rust.jsonl`, made by `fixtures/regenerate.sh`), each by its id.
import { readFileSync } from "node:fs";
import { PrNumber, RepoName, Review } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { AGENT_ANSWERS, type Done, reviewBody } from "../src/ReviewBody.ts";
import { TEXT_CHARS } from "../src/ThreadText.ts";

const dir = new URL("./fixtures/", import.meta.url);
const jsonl = (name: string): Array<Record<string, unknown>> =>
  readFileSync(new URL(name, dir), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));
const rust = new Map(jsonl("texts.rust.jsonl").map((e) => [e.id as string, e.out]));
const bodies = jsonl("texts.inputs.jsonl").filter((e) => e.fn === "review_body");

const judged = Schema.decodeUnknownSync(Review.Judged);
const ranOut = Schema.decodeUnknownSync(Review.RanOut);

/** The Rust's `ReviewDone` as the inputs write it, in this module's terms. */
const doneOf = (d: Record<string, unknown>): Done => ({
  error: Option.fromNullishOr(d.error as string | null),
  refused: d.refused as boolean,
  ranOut: d.ran_out === null ? Option.none() : Option.some(ranOut(d.ran_out)),
  summary: d.summary as string,
  findings: (d.findings as Array<unknown>).map((f) => judged(f)),
  asked: d.asked as Array<string>,
});

describe("the review's summary, as the Rust writes it", () => {
  it("has a case of each state a review ends in", () => {
    expect(bodies.length).toBeGreaterThanOrEqual(20);
  });

  for (const e of bodies)
    it(`${e.id}`, () => {
      const repo = Option.getOrThrow(RepoName.parse(e.repo as string));
      const number = Schema.decodeSync(PrNumber)(e.number as number);
      expect(
        reviewBody(e.mention as string, repo, number, doneOf(e.done as Record<string, unknown>)),
      ).toBe(withoutAsking(rust.get(e.id as string) as string));
    });
});

/** The Rust's offer of a question to the agent in a thread, as it writes it after a sentence. */
const ASKING =
  / To have the agent look again (?:first|before you push), reply in the thread with @[\w-]+ and (?:your question|why)\./g;
/** The Rust's text, less its offer of a question to the agent. */
const withoutAsking = (text: string): string => text.replace(ASKING, "");

describe("the review's summary, unlike the Rust's", () => {
  it("differs from the Rust on purpose: offers no question to the agent, which nothing answers yet", () => {
    expect(AGENT_ANSWERS).toBe(false);
    // The Rust offers it wherever it sends a finding back or asks a human.
    const offers = new RegExp(ASKING.source);
    const offered = bodies.filter((e) => offers.test(rust.get(e.id as string) as string));
    expect(offered.map((e) => e.id)).toEqual(
      expect.arrayContaining(["body/sent-back", "body/asks-anyone"]),
    );
    for (const e of offered) {
      const repo = Option.getOrThrow(RepoName.parse(e.repo as string));
      const number = Schema.decodeSync(PrNumber)(e.number as number);
      const body = reviewBody(
        e.mention as string,
        repo,
        number,
        doneOf(e.done as Record<string, unknown>),
      );
      expect(body, e.id as string).not.toContain(e.mention as string);
      expect(body, e.id as string).not.toContain("look again");
    }
  });
});

describe("the review's summary, past what the Rust's fixtures reach", () => {
  it("cuts a long reason the agent does not review the PR to its length", () => {
    const repo = Option.getOrThrow(RepoName.parse("acme/app"));
    const number = Schema.decodeSync(PrNumber)(7);
    const why = "e".repeat(5_000);
    const body = reviewBody("@mergeloop", repo, number, {
      error: Option.some(why),
      refused: true,
      ranOut: Option.none(),
      summary: "",
      findings: [],
      asked: [],
    });
    expect(body).toContain(
      `The agent does not review this PR: ${Review.clip(why, TEXT_CHARS)}\n\n`,
    );
    expect(body).not.toContain("e".repeat(TEXT_CHARS));
  });
});
