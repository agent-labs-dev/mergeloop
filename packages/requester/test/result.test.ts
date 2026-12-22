// What a delivered attempt means to the queue, as the Rust's `rebase_and_publish`,
// `fix_and_publish` and `run_sandboxed` map their job's outcome; and where it differs on purpose.
import { describe, expect, it } from "@effect/vitest";
import { FIRST, fixRequest } from "../src/request.ts";
import { GAVE_UP, LEFT_CONFLICT, nextOf, RETITLED, validTitle } from "../src/result.ts";
import {
  delivered,
  failure,
  fixJob,
  HEAD,
  NEW,
  output,
  PLACE,
  rebaseJob,
  rebaseOf,
  TRUNK_SHA,
  unfinished,
} from "./support.ts";

const rebase = rebaseOf(rebaseJob());
const leave = rebaseOf(rebaseJob({ conflicts: "leave" }));
const either = rebaseOf(rebaseJob(), FIRST, true);
const beforeFix = { beforeFix: true, merge: false };
const fix = fixRequest(PLACE, fixJob(), false);

const event = (e: unknown) => ({ kind: "result", result: { kind: "event", event: e } });
const error = (reason: string, agentUnavailable: string | null = null) => ({
  kind: "result",
  result: { kind: "error", reason, agentUnavailable },
});

describe("a rebase's attempt", () => {
  it("that moved the branch: rebased onto the trunk's head it asked for", () => {
    expect(nextOf(delivered(rebase, output()), FIRST, "main")).toEqual(
      event({ kind: "Rebased", head: NEW, base: TRUNK_SHA }),
    );
  });

  it("whose head moved: head moved, as the runner found it at its start or at the move", () => {
    for (const ending of [failure("HeadMoved"), failure("Refused", "head moved")])
      expect(nextOf(delivered(rebase, ending), FIRST, "main")).toEqual(
        event({ kind: "HeadMoved" }),
      );
  });

  it("left with a conflict and no agent asked for: the conflict, for off the lane, on the head it read", () => {
    expect(nextOf(delivered(leave, failure("Conflict")), FIRST, "main")).toEqual(
      event({ kind: "RebaseConflict", heads: [leave.expectedHead] }),
    );
    const left = unfinished("failed", `${LEFT_CONFLICT} in a.rs`);
    expect(nextOf(delivered(leave, failure("Unfinished"), left), FIRST, "main")).toEqual(
      event({ kind: "RebaseConflict", heads: [leave.expectedHead] }),
    );
  });

  it("whose program failed: the rebase failed, why, on the head it was for", () => {
    const ran = unfinished("failed", "the agent could not resolve it");
    expect(nextOf(delivered(rebase, failure("Unfinished"), ran), FIRST, "main")).toEqual(
      event({ kind: "RebaseFailed", reason: "the agent could not resolve it", heads: [HEAD] }),
    );
  });

  it("refused by the Publisher's checks: the rebase failed, why", () => {
    expect(
      nextOf(delivered(rebase, failure("Rejected", "a.rs is outside")), FIRST, "main"),
    ).toEqual(event({ kind: "RebaseFailed", reason: "a.rs is outside", heads: [HEAD] }));
  });

  it("whose agent the provider would not run, or timed out: run again, not the PR's", () => {
    expect(
      nextOf(
        delivered(rebase, failure("Unfinished"), unfinished("unavailable", "no credit")),
        FIRST,
        "main",
      ),
    ).toEqual(error("no credit", "no credit"));
    // Only the program's own report says the provider would not run the agent (`ran.outcome`),
    // as the Rust's: the runner's `agentUnavailable`, never set, changes nothing.
    expect(nextOf(delivered(rebase, failure("Lost", "x", "no credit")), FIRST, "main")).toEqual(
      error("the job did not run: x", null),
    );
    expect(
      nextOf(
        delivered(rebase, failure("Unfinished"), unfinished("timed_out", "40 minutes")),
        FIRST,
        "main",
      ),
    ).toEqual(error("40 minutes"));
  });

  it("past its deadline: run again; asked again as a merge where it may merge", () => {
    expect(
      nextOf(delivered(rebase, failure("DeadlineExceeded", "past 42 min")), FIRST, "main"),
    ).toEqual(error("past 42 min"));
    expect(
      nextOf(delivered(either, failure("DeadlineExceeded", "past 42 min")), FIRST, "main"),
    ).toEqual({
      kind: "again",
      variant: { beforeFix: false, merge: true },
      reason: "past 42 min",
      why: "past 42 min: merging `main` in instead",
    });
  });

  it("unlike the Rust, one the platform ended is run again, never the PR's failure", () => {
    for (const f of [
      "NotStarted",
      "BootFailed",
      "Lost",
      "MoveFailed",
      "MoveUnknown",
      "Cancelled",
    ] as const) {
      const next = nextOf(delivered(rebase, failure(f, "why")), FIRST, "main");
      expect(next, f).toEqual(error("the job did not run: why"));
    }
  });

  it("before a fix, failing: the restack failed, saying it was before the fix", () => {
    const request = rebaseOf(fixJob(), beforeFix);
    const ran = unfinished("failed", "it would not apply");
    expect(nextOf(delivered(request, failure("Unfinished"), ran), beforeFix, "main")).toEqual(
      event({
        kind: "RestackFailed",
        reason: "rebasing onto `main` before the fix: it would not apply",
        heads: [HEAD],
      }),
    );
    expect(nextOf(delivered(request, output()), beforeFix, "main")).toEqual(
      event({ kind: "Rebased", head: NEW, base: TRUNK_SHA }),
    );
  });
});

describe("each ending of a rebase, one by one", () => {
  it("past its turns fails the rebase, as failing does: never run again", () => {
    const ran = unfinished("over_turns", "went over 5 turns");
    expect(nextOf(delivered(rebase, failure("Unfinished"), ran), FIRST, "main")).toEqual(
      event({ kind: "RebaseFailed", reason: "went over 5 turns", heads: [HEAD] }),
    );
  });

  it("refused by the runner for a reason not the PR's is run again", () => {
    expect(nextOf(delivered(rebase, failure("Refused", "fork push")), FIRST, "main")).toEqual(
      error("the job did not run: fork push"),
    );
  });

  it("refused at done fails the rebase, why", () => {
    expect(
      nextOf(delivered(rebase, failure("Invalid", "a file not of the task")), FIRST, "main"),
    ).toEqual(event({ kind: "RebaseFailed", reason: "a file not of the task", heads: [HEAD] }));
  });

  it("a conflict where the agent was asked for fails the rebase: only one asked for none is left", () => {
    expect(nextOf(delivered(rebase, failure("Conflict")), FIRST, "main")).toEqual(
      event({ kind: "RebaseFailed", reason: LEFT_CONFLICT, heads: [HEAD] }),
    );
    const left = unfinished("failed", `${LEFT_CONFLICT} in a.rs`);
    expect(nextOf(delivered(rebase, failure("Unfinished"), left), FIRST, "main")).toEqual(
      event({ kind: "RebaseFailed", reason: `${LEFT_CONFLICT} in a.rs`, heads: [HEAD] }),
    );
  });
});

describe("each ending of a fix, one by one", () => {
  it("a conflict fails the fix", () => {
    expect(nextOf(delivered(fix, failure("Conflict")), FIRST, "main")).toEqual(
      event({ kind: "FixFailed", reason: LEFT_CONFLICT }),
    );
  });

  it("an agent the provider would not run is run again, saying so: by the program's report alone", () => {
    expect(
      nextOf(
        delivered(fix, failure("Unfinished"), unfinished("unavailable", "no credit")),
        FIRST,
        "main",
      ),
    ).toEqual(error("no credit", "no credit"));
    // The runner's `agentUnavailable`, never set, says nothing: a lost job is the platform's.
    expect(nextOf(delivered(fix, failure("Lost", "x", "no credit")), FIRST, "main")).toEqual(
      error("the job did not run: x", null),
    );
  });
});

describe("a fix's attempt", () => {
  it("that moved the branch: fixed, with its new head", () => {
    expect(nextOf(delivered(fix, output()), FIRST, "main")).toEqual(
      event({ kind: "Fixed", head: NEW }),
    );
  });

  it("whose program failed: the fix failed, why; gave up; or proposes a title", () => {
    const at = (reason: string) =>
      nextOf(delivered(fix, failure("Unfinished"), unfinished("failed", reason)), FIRST, "main");
    expect(at("the tests still fail")).toEqual(
      event({ kind: "FixFailed", reason: "the tests still fail" }),
    );
    expect(at(`${GAVE_UP}: flaky`)).toEqual(
      event({ kind: "FixGaveUp", reason: `${GAVE_UP}: flaky` }),
    );
    expect(at(`${RETITLED}fix: the title`)).toEqual({ kind: "retitle", title: "fix: the title" });
  });

  it("past the job's deadline is its failure, as the Rust's; only the agent's own time runs it again", () => {
    expect(
      nextOf(delivered(fix, failure("DeadlineExceeded", "past 42 min")), FIRST, "main"),
    ).toEqual(event({ kind: "FixFailed", reason: "past 42 min" }));
    expect(
      nextOf(
        delivered(fix, failure("Unfinished"), unfinished("timed_out", "the agent")),
        FIRST,
        "main",
      ),
    ).toEqual(error("the agent"));
  });

  it("whose head moved: head moved", () => {
    expect(nextOf(delivered(fix, failure("HeadMoved")), FIRST, "main")).toEqual(
      event({ kind: "HeadMoved" }),
    );
  });
});

describe("a title a fix proposes", () => {
  it("goes on a PR only as GitHub takes one", () => {
    expect(validTitle("fix: a title")).toBe(true);
    expect(validTitle("  ")).toBe(false);
    expect(validTitle("t".repeat(257))).toBe(false);
    expect(validTitle("a\nb")).toBe(false);
    // Counted in characters, as the Rust's `chars().count()`: an emoji is one.
    expect(validTitle("\u{1F600}".repeat(256))).toBe(true);
    expect(validTitle("\u{1F600}".repeat(257))).toBe(false);
  });
});
