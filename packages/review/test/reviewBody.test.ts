// The review's summary, held byte for byte to what the Rust writes of the same inputs
// (`fixtures/texts.rust.jsonl`, made by `fixtures/regenerate.sh`), each by its id.
import { readFileSync } from "node:fs";
import { PrNumber, RepoName, Review } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { type Done, reviewBody } from "../src/ReviewBody.ts";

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
      ).toBe(rust.get(e.id as string));
    });
});
