// A review run's decisions: the Rust's own tests of `refused`, `carried`, `rounds_spent`,
// `sent_back_before` and `owners_of` by name, what the Rust writes of each `ended`, `carried`,
// `refused` and limit case of the text fixtures, byte for byte, and what the post clears.
import { readFileSync } from "node:fs";
import { Review, ReviewSettings } from "@mergeloop/core";
import { CodeOwners } from "@mergeloop/github";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  answeredBefore,
  askees,
  budgetOf,
  carried,
  clears,
  dismisses,
  type Earlier,
  ended,
  FILES_MAX,
  judge,
  ownersOf,
  REVIEW_TIME_SECS,
  reached,
  refused,
  roundsSpent,
  sameBudget,
  sentBackBefore,
} from "../src/Decide.ts";
import { MARK, threadBody } from "../src/ThreadText.ts";

const dir = new URL("./fixtures/", import.meta.url);
const jsonl = (name: string): Array<Record<string, unknown>> =>
  readFileSync(new URL(name, dir), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));
const rust = new Map(jsonl("texts.rust.jsonl").map((e) => [e.id as string, e.out]));
const inputs = jsonl("texts.inputs.jsonl");
const of = (fn: string) => inputs.filter((e) => e.fn === fn);

const judged = Schema.decodeUnknownSync(Review.Judged);
const ranOutOf = Schema.decodeUnknownSync(Review.RanOut);
const budgetDecoded = Schema.decodeUnknownSync(Review.Budget);
const sentBackFinding = judged(inputs.find((e) => e.id === "thread/sent-back-evidence")?.finding);

/** The Rust tests' `review(id, sent_back, answered_by)`. */
const review = (id: number, sentBack: boolean, answeredBy?: string): Earlier => ({
  headSha: `head${id}`,
  ranOut: Option.none(),
  answeredBy: Option.fromUndefinedOr(answeredBy),
  findings: [{ ...sentBackFinding, sent_back: sentBack }],
  answers: new Map(),
});

describe("the Rust's texts of a run's decisions", () => {
  for (const e of of("ended"))
    it(`${e.id}`, () => {
      const d = e.done as Record<string, unknown>;
      const done = {
        error: Option.fromNullishOr(d.error as string | null),
        findings: (d.findings as Array<unknown>).map((f) => judged(f)),
      };
      const [kind, message] = ended(done, e.status as never);
      expect({ kind, message }).toEqual(rust.get(e.id as string));
    });

  for (const e of of("carried"))
    it(`${e.id}`, () => {
      const earlier = (e.earlier as Array<Record<string, unknown>>).map(
        (x): Earlier => ({
          headSha: x.head_sha as string,
          ranOut: x.ran_out === null ? Option.none() : Option.some(ranOutOf(x.ran_out)),
          answeredBy: Option.none(),
          findings: [],
          answers: new Map(),
        }),
      );
      const spent = carried(earlier, budgetDecoded(e.budget));
      expect(Option.getOrNull(Option.map(spent, (s) => s.why))).toEqual(rust.get(e.id as string));
    });

  for (const e of of("refused"))
    it(`${e.id}`, () => {
      expect(Option.getOrNull(refused(e.fork as boolean, e.changed as number))).toEqual(
        rust.get(e.id as string),
      );
    });

  for (const e of of("ran_out"))
    it(`${e.id}`, () => {
      expect(Review.displayRanOut(ranOutOf(e.ran_out))).toBe(rust.get(e.id as string));
    });

  for (const e of of("reached"))
    it(`${e.id}`, () => {
      expect(reached(ranOutOf(e.ran_out), e.why as string).why).toBe(rust.get(e.id as string));
    });
});

describe("whether the agent reviews a PR", () => {
  it("aPrTooLargeForOneReviewerIsRefusedBeforeAnyAgentRuns", () => {
    expect(refused(false, FILES_MAX)).toEqual(Option.none());
    expect(Option.getOrThrow(refused(false, 914))).toContain("changes 914 files");
    expect(Option.getOrThrow(refused(true, 1))).toContain("forks");
  });
});

describe("a run on an earlier head's budget", () => {
  const budget: Review.Budget = {
    provider: "anthropic",
    model: "opus",
    effort: "high",
    depth: "standard",
    timeout_secs: 900,
    max_turns: 40,
  };
  const ranOut = (b: Review.Budget): Review.RanOut => ({ limit: "turns", budget: b });

  it("aLimitReachedOnTheSameBudgetCarriesToTheNextHead", () => {
    const last: Earlier = { ...review(1, false), ranOut: Option.some(ranOut(budget)) };
    const spent = Option.getOrThrow(carried([last], budget));
    expect(spent.ranOut).toEqual(ranOut(budget));
    expect(spent.why).toContain("went over its 40 turns");
    expect(spent.why).toContain("on head1;");
    // One more changed file is one more turn: a new budget, which runs.
    expect(carried([last], { ...budget, max_turns: 41 })).toEqual(Option.none());
    // Another time is a new budget, as another model, effort or depth is.
    for (const other of [
      { timeout_secs: 901 },
      { model: "sonnet" },
      { effort: "low" },
      { depth: "deep" as const },
    ])
      expect(carried([last], { ...budget, ...other })).toEqual(Option.none());
    expect(sameBudget(budget, { ...budget })).toBe(true);
    // The same model on another provider is a new budget too.
    expect(carried([last], { ...budget, provider: "openrouter" })).toEqual(Option.none());
    // Only the newest earlier review counts.
    expect(carried([review(2, false), last], budget)).toEqual(Option.none());
    expect(carried([{ ...last, ranOut: Option.none() }], budget)).toEqual(Option.none());
    expect(carried([], budget)).toEqual(Option.none());
  });

  it("runs for the review's time, and its base turns and three per file", () => {
    const b = budgetOf({ provider: "anthropic", model: "m", effort: "e", depth: "deep" }, 7);
    expect(b).toEqual({
      provider: "anthropic",
      model: "m",
      effort: "e",
      depth: "deep",
      timeout_secs: REVIEW_TIME_SECS,
      max_turns: 271,
    });
    expect(REVIEW_TIME_SECS).toBe(900);
  });
});

describe("the author's rounds", () => {
  it("theAuthorGetsThreeRoundsBeforeAHumanStepsIn", () => {
    const back = (id: number) => review(id, true);
    expect(roundsSpent([back(2), back(1)])).toBe(false);
    expect(roundsSpent([back(3), back(2), back(1)])).toBe(true);
    // A round that sent nothing back, or that a human answered, starts the count over.
    expect(roundsSpent([back(3), review(2, false), back(1)])).toBe(false);
    expect(roundsSpent([back(3), review(2, true, "mona"), back(1)])).toBe(false);
    // The next review checks the fix, and reads only what changed since the head it was of.
    const before = Option.getOrThrow(sentBackBefore([back(3), back(2)]));
    expect([before.head, before.findings.length]).toEqual(["head3", 1]);
    expect(sentBackBefore([review(3, false), back(2)])).toEqual(Option.none());
    expect(sentBackBefore([])).toEqual(Option.none());
  });

  it("past them, what would go back to the author is asked of a human", () => {
    const bars = ReviewSettings.DEFAULT_SETTINGS;
    const output = { kind: "reviewed" as const, summary: "s", findings: [sentBackFinding.finding] };
    const back = (id: number) => review(id, true);
    expect(judge(bars, output, [back(2), back(1)])).toMatchObject({ status: "changes" });
    const past = judge(bars, output, [back(3), back(2), back(1)]);
    expect(past.status).toBe("asks");
    expect(past.findings.map((f) => [f.asked, f.sent_back])).toEqual([[true, false]]);
    const failed = judge(bars, { kind: "unreviewed", why: "no", ranOut: Option.none() }, []);
    expect(failed).toMatchObject({ status: "failed", error: Option.some("no"), findings: [] });
  });

  it("what humans answered last is carried to the next review", () => {
    const answered: Earlier = {
      ...review(2, false, "mona"),
      answers: new Map([["f1", { call: "fine" } as const]]),
    };
    expect(answeredBefore([review(3, true), answered])).toEqual([
      { finding: sentBackFinding.finding, answer: { call: "fine" }, by: "mona" },
    ]);
    expect(answeredBefore([review(1, true)])).toEqual([]);
  });
});

describe("whom the agent asks", () => {
  const ask = (file: string, also: ReadonlyArray<string>): Review.Judged => ({
    ...sentBackFinding,
    asked: true,
    sent_back: false,
    finding: {
      ...sentBackFinding.finding,
      file: Option.some(file),
      also_at: also.map((f) => ({ file: f, line: Option.none(), code: [] })),
    },
  });

  it("aHumanIsAskedByTheCodeOwnersOfEveryPlaceAFindingIs", () => {
    const owners = CodeOwners.parse("main", "/a.rs @ann\n/b.rs @org/bees\n/c.rs bo@x.io\n");
    const sent = { ...ask("z.rs", []), asked: false, sent_back: true };
    expect(ownersOf(owners, [ask("a.rs", ["b.rs", "c.rs"]), sent])).toEqual(["ann", "org/bees"]);
    // What goes back to the author asks no owner, even of a file with one.
    const owned = CodeOwners.parse("main", "/z.rs @zed\n");
    expect(ownersOf(owned, [sent])).toEqual([]);
  });

  it("is the reviewers the PR asked when no owner is found, never its author, each once", () => {
    const owners = CodeOwners.parse("main", "/a.rs @Ann @ann @mona\n");
    expect(
      askees({
        codeOwners: Option.some(owners),
        requested: ["zed"],
        author: Option.some("MONA"),
        findings: [ask("a.rs", [])],
      }),
    ).toEqual(["Ann"]);
    expect(
      askees({
        codeOwners: Option.none(),
        requested: ["zed", "Zed", "mona"],
        author: Option.some("mona"),
        findings: [ask("q.rs", [])],
      }),
    ).toEqual(["zed"]);
  });
});

describe("what a review's post clears", () => {
  const thread = (title: string, resolved = false) => ({
    id: title,
    resolved,
    body: `x\n\n${MARK}${Review.threadTitle(title)} -->`,
  });
  const holding = { error: Option.none<string>(), findings: [sentBackFinding] };
  const fixed = thread("A bug it found fixed");

  it("is each open thread whose finding no longer holds; it dismisses only once nothing does", () => {
    const own = thread(sentBackFinding.finding.title);
    expect(threadBody(sentBackFinding, "abc")).toContain(own.body.split("\n\n")[1]);
    expect(clears(holding, [own, fixed, thread("Resolved already", true)])).toEqual([fixed]);
    expect(dismisses(holding)).toBe(false);
    expect(dismisses({ error: Option.none(), findings: [] })).toBe(true);
    // A review that only asks a human holds nothing for the author: its request for changes goes.
    expect(
      dismisses({
        error: Option.none(),
        findings: [{ ...sentBackFinding, asked: true, sent_back: false }],
      }),
    ).toBe(true);
    // A thread that is no finding of MergeLoop's is not its to clear.
    expect(
      clears({ error: Option.none(), findings: [] }, [{ ...fixed, body: "a human's" }]),
    ).toEqual([]);
  });

  it("is never a thread whose own finding holds, whatever mark its text quotes", () => {
    const quoting: Review.Judged = {
      ...sentBackFinding,
      finding: {
        ...sentBackFinding.finding,
        finding: "See `<!-- mergeloop-finding: sql injection -->`.",
      },
    };
    const body = threadBody(quoting, "abc");
    expect(
      clears({ error: Option.none(), findings: [quoting] }, [{ resolved: false, body }]),
    ).toEqual([]);
  });

  it("is nothing for a review that did not judge, and it dismisses nothing (unlike the Rust)", () => {
    for (const why of [
      "The agent does not review PRs from forks.",
      "the review ran out of its 15 minutes, by m at high effort and standard depth: timed out",
      "the job wrote no review",
    ]) {
      const unjudged = { error: Option.some(why), findings: [] };
      expect(clears(unjudged, [fixed])).toEqual([]);
      expect(dismisses(unjudged)).toBe(false);
    }
  });
});
