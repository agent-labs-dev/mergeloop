import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import * as Job from "../src/job.ts";

const cont = (t: Job.Transition): Job.Job => {
  if (t.kind !== "Continue") throw new Error(`expected Continue, got ${JSON.stringify(t)}`);
  return t.job;
};

const rebased = (job: Job.Job): Job.Job =>
  cont(Job.step(job, { kind: "Rebased", head: "h1", base: "b1" }));

const failed = (job: Job.Job): Job.Transition =>
  Job.step(job, { kind: "ChecksFailed", failed: ["ci"] });

const rerunnable = (job: Job.Job): Job.Transition =>
  Job.step(job, { kind: "ChecksRerunnable", failed: ["ci"], runs: [9] });

describe("job", () => {
  it("happyPath", () => {
    const job = cont(Job.step(rebased(Job.start(7, 0)), { kind: "ChecksPassed" }));
    expect(job.phase).toEqual({ kind: "Merging", head: "h1", base: "b1" });
    expect(Job.step(job, { kind: "Merged" })).toEqual({ kind: "Merged" });
    // Checks that run again when the merge is asked for are waited on, not ejected for.
    const again = cont(Job.step(job, { kind: "ChecksRestarted" }));
    expect(again.phase).toEqual({ kind: "AwaitingChecks", head: "h1", base: "b1" });
  });

  it("aConflictLeftForOffTheLaneHoldsThePr", () => {
    expect(Job.step(Job.start(7, 2), { kind: "RebaseConflict" })).toEqual({
      kind: "Held",
      hold: { kind: "prep_rebasing" },
    });
  });

  it("baseMovesOnceThenEjects", () => {
    const job = cont(Job.step(rebased(Job.start(7, 0)), { kind: "BaseMoved" }));
    expect(job.phase).toEqual({ kind: "Rebasing" });
    expect(Job.step(rebased(job), { kind: "BaseMoved" })).toEqual({
      kind: "Ejected",
      reason: { kind: "BaseMovedOutsideQueue" },
    });
  });

  it("authorPushRestartsWithoutCountingAsChurn", () => {
    const job = cont(Job.step(rebased(Job.start(7, 0)), { kind: "HeadMoved" }));
    expect([job.phase, job.baseMoves]).toEqual([{ kind: "Rebasing" }, 0]);
    expect(Job.step(rebased(job), { kind: "BaseMoved" }).kind).toBe("Continue");
  });

  it("withoutFixesAFailedCheckEjects", () => {
    expect(failed(rebased(Job.start(7, 0)))).toEqual({
      kind: "Ejected",
      reason: { kind: "ChecksFailed", names: ["ci"], fixes: 0 },
    });
  });

  it("aRebaseWhereAFixWasToGoSpendsNoFix", () => {
    const fixing = cont(failed(rebased(Job.start(7, 1))));
    expect(fixing.fixes).toBe(1);
    const again = cont(Job.step(fixing, { kind: "Rebased", head: "r1", base: "b2" }));
    expect(again.fixes).toBe(0);
    expect(Job.canFix(again)).toBe(true);
    expect(again.phase).toEqual({ kind: "AwaitingChecks", head: "r1", base: "b2" });
  });

  it("failedChecksAreFixedUntilTheAttemptsRunOut", () => {
    let job = rebased(Job.start(7, 2));
    for (const n of [1, 2]) {
      const fixing = cont(failed(job));
      expect(fixing.phase.kind === "Fixing" && fixing.phase.base === "b1").toBe(true);
      const fixed = cont(Job.step(fixing, { kind: "Fixed", head: `f${n}` }));
      expect(fixed.phase).toEqual({ kind: "AwaitingChecks", head: `f${n}`, base: "b1" });
      job = fixed;
    }
    expect(failed(job)).toEqual({
      kind: "Ejected",
      reason: { kind: "ChecksFailed", names: ["ci"], fixes: 2 },
    });
  });

  it("aFixGivenUpOnRunsTheChecksAgainOnceAndANewFailureEjects", () => {
    const fixing = cont(failed(rebased(Job.start(7, 2))));
    const rechecking = cont(Job.step(fixing, { kind: "FixGaveUp", reason: "flaky" }));
    expect(rechecking.phase.kind).toBe("Rechecking");
    const again = cont(Job.step(rechecking, { kind: "Fixed", head: "c" }));
    expect(again.phase).toEqual({ kind: "AwaitingChecks", head: "c", base: "b1" });
    expect(failed(again)).toEqual({
      kind: "Ejected",
      reason: { kind: "ChecksFailed", names: ["ci"], fixes: 1 },
    });
  });

  it("aNewTitleRunsTheChecksAgainOnceAndANewFailureEjects", () => {
    const fixing = cont(failed(rebased(Job.start(7, 2))));
    const rechecking = cont(Job.step(fixing, { kind: "Retitled" }));
    expect(rechecking.phase.kind).toBe("Rechecking");
    const again = cont(Job.step(rechecking, { kind: "Fixed", head: "c" }));
    expect(failed(again).kind).toBe("Ejected");
  });

  it("aFailedCheckRunsAgainBeforeAFixAndWaitsForItsChecks", () => {
    const rerunning = cont(rerunnable(rebased(Job.start(7, 2))));
    expect(rerunning.phase).toEqual({
      kind: "Rerunning",
      head: "h1",
      base: "b1",
      failed: ["ci"],
      runs: [9],
    });
    expect(rerunning.fixes, "a rerun is no fix").toBe(0);
    const again = cont(Job.step(rerunning, { kind: "ChecksRerun" }));
    expect(again.phase).toEqual({ kind: "AwaitingChecks", head: "h1", base: "b1" });
    expect(cont(failed(again)).phase.kind).toBe("Fixing");
  });

  it("aFailedCheckWithNoFixesRunsAgainBeforeItEjects", () => {
    const rerunning = cont(rerunnable(rebased(Job.start(7, 0))));
    expect(rerunning.phase.kind).toBe("Rerunning");
    const again = cont(Job.step(rerunning, { kind: "ChecksRerun" }));
    expect(failed(again).kind).toBe("Ejected");
  });

  it("aRerunGithubRefusesGoesOnAsAFailure", () => {
    const rerunning = cont(rerunnable(rebased(Job.start(7, 2))));
    const refused: Job.Event = { kind: "RerunFailed", reason: "403" };
    const fixing = cont(Job.step(rerunning, refused));
    expect(fixing.phase.kind === "Fixing" && fixing.phase.failed).toEqual(["ci"]);
    const noFixes: Job.Job = { ...rerunning, fixAttempts: 0 };
    expect(Job.step(noFixes, refused)).toEqual({
      kind: "Ejected",
      reason: { kind: "ChecksFailed", names: ["ci"], fixes: 0 },
    });
  });

  it("checksThatNeverFinishEjectWithoutAFix", () => {
    const job = rebased(Job.start(7, 2));
    expect(Job.step(job, { kind: "ChecksTimedOut", names: ["ci"] })).toEqual({
      kind: "Ejected",
      reason: { kind: "ChecksTimedOut", names: ["ci"] },
    });
  });

  it("checksThatNeverReportEjectWithoutAFixAndNameThem", () => {
    const job = rebased(Job.start(7, 2));
    const reason: Job.EjectReason = { kind: "ChecksMissing", names: ["sift"] };
    expect(Job.step(job, { kind: "ChecksMissing", names: ["sift"] })).toEqual({
      kind: "Ejected",
      reason,
    });
    expect(Job.reasonKind(reason)).toBe("checks-missing");
    expect(Job.display(reason)).toContain("30 minutes");
    expect(Job.display(reason)).toContain(": sift.");
  });

  it("aFixThatFailsEjects", () => {
    const job = cont(failed(rebased(Job.start(7, 2))));
    expect(Job.step(job, { kind: "FixFailed", reason: "flaky" })).toEqual({
      kind: "Ejected",
      reason: { kind: "FixFailed", checks: ["ci"], reason: "flaky" },
    });
  });

  it("anAuthorPushResetsTheFixes", () => {
    const job = cont(Job.step(cont(failed(rebased(Job.start(7, 1)))), { kind: "HeadMoved" }));
    expect(job.fixes).toBe(0);
    expect(failed(rebased(job)).kind).toBe("Continue");
  });

  it("dismissedApprovalHolds", () => {
    const job = rebased(Job.start(7, 0));
    expect(Job.step(job, { kind: "OnHold", hold: { kind: "review_required" } })).toEqual({
      kind: "Held",
      hold: { kind: "review_required" },
    });
  });
});

// Not in the Rust suite: pins every arm of `step`, so a change to one cannot go unnoticed.
describe("job transitions", () => {
  const PHASES: { readonly [K in Job.Phase["kind"]]: Extract<Job.Phase, { kind: K }> } = {
    Rebasing: { kind: "Rebasing" },
    AwaitingChecks: { kind: "AwaitingChecks", head: "h", base: "b" },
    Rerunning: { kind: "Rerunning", head: "h", base: "b", failed: ["ci"], runs: [9] },
    Fixing: { kind: "Fixing", head: "h", base: "b", failed: ["ci"] },
    Rechecking: { kind: "Rechecking", head: "h", base: "b", failed: ["ci"] },
    Merging: { kind: "Merging", head: "h", base: "b" },
  };
  const EVENTS: { readonly [K in Job.Event["kind"]]: Extract<Job.Event, { kind: K }> } = {
    Rebased: { kind: "Rebased", head: "h2", base: "b2" },
    RebaseFailed: { kind: "RebaseFailed", reason: "r", heads: ["x"] },
    RebaseConflict: { kind: "RebaseConflict" },
    ChecksPassed: { kind: "ChecksPassed" },
    ChecksFailed: { kind: "ChecksFailed", failed: ["ci"] },
    ChecksRerunnable: { kind: "ChecksRerunnable", failed: ["ci"], runs: [9] },
    ChecksRerun: { kind: "ChecksRerun" },
    RerunFailed: { kind: "RerunFailed", reason: "403" },
    ChecksTimedOut: { kind: "ChecksTimedOut", names: ["ci"] },
    ChecksMissing: { kind: "ChecksMissing", names: ["ci"] },
    Fixed: { kind: "Fixed", head: "f" },
    FixFailed: { kind: "FixFailed", reason: "r" },
    RestackFailed: { kind: "RestackFailed", reason: "r", heads: ["x"] },
    FixGaveUp: { kind: "FixGaveUp", reason: "r" },
    Retitled: { kind: "Retitled" },
    HeadMoved: { kind: "HeadMoved" },
    BaseMoved: { kind: "BaseMoved" },
    OnHold: { kind: "OnHold", hold: { kind: "draft" } },
    Merged: { kind: "Merged" },
    MergeRejected: { kind: "MergeRejected", reason: "r" },
    ChecksRestarted: { kind: "ChecksRestarted" },
  };
  type Outcome = Job.Transition["kind"] | "throws";
  // Read off the match in `Job::step`, with a job that has a fix left and no base move yet.
  // Anything not listed throws, as the Rust panics. `ChecksFailed`/`RerunFailed` go on to
  // `Fixing` here because a fix is left; with none they eject (tested above).
  const common = { HeadMoved: "Continue", BaseMoved: "Continue", OnHold: "Held" } as const;
  const TABLE: {
    readonly [P in Job.Phase["kind"]]: { readonly [E in Job.Event["kind"]]?: Outcome };
  } = {
    Rebasing: { Rebased: "Continue", RebaseFailed: "Ejected", RebaseConflict: "Held", ...common },
    AwaitingChecks: {
      ChecksPassed: "Continue",
      ChecksRerunnable: "Continue",
      ChecksFailed: "Continue",
      ChecksTimedOut: "Ejected",
      ChecksMissing: "Ejected",
      ...common,
    },
    Rerunning: { ChecksRerun: "Continue", RerunFailed: "Continue", ...common },
    Fixing: {
      Fixed: "Continue",
      Rebased: "Continue",
      FixFailed: "Ejected",
      RestackFailed: "Ejected",
      FixGaveUp: "Continue",
      Retitled: "Continue",
      ...common,
    },
    Rechecking: { Fixed: "Continue", FixFailed: "Ejected", RestackFailed: "Ejected", ...common },
    Merging: { Merged: "Merged", MergeRejected: "Ejected", ChecksRestarted: "Continue", ...common },
  };
  const NEXT_PHASE: {
    readonly [P in Job.Phase["kind"]]?: { readonly [E in Job.Event["kind"]]?: Job.Phase["kind"] };
  } = {
    Rebasing: { Rebased: "AwaitingChecks" },
    AwaitingChecks: {
      ChecksPassed: "Merging",
      ChecksRerunnable: "Rerunning",
      ChecksFailed: "Fixing",
    },
    Rerunning: { ChecksRerun: "AwaitingChecks", RerunFailed: "Fixing" },
    Fixing: {
      Fixed: "AwaitingChecks",
      Rebased: "AwaitingChecks",
      FixGaveUp: "Rechecking",
      Retitled: "Rechecking",
    },
    Rechecking: { Fixed: "AwaitingChecks" },
    Merging: { ChecksRestarted: "AwaitingChecks" },
  };

  for (const phase of Object.values(PHASES)) {
    for (const event of Object.values(EVENTS)) {
      const expected = TABLE[phase.kind][event.kind] ?? "throws";
      it(`${phase.kind} × ${event.kind} → ${expected}`, () => {
        const job: Job.Job = { ...Job.start(7, 2), phase, fixes: 1 };
        if (expected === "throws") {
          expect(() => Job.step(job, event)).toThrow(/^event .* is not valid in phase /);
          return;
        }
        const t = Job.step(job, event);
        expect(t.kind).toBe(expected);
        if (t.kind === "Continue") {
          const next =
            event.kind === "HeadMoved" || event.kind === "BaseMoved"
              ? "Rebasing"
              : NEXT_PHASE[phase.kind]?.[event.kind];
          expect(t.job.phase.kind).toBe(next);
        }
      });
    }
  }

  it("BaseMovedEjectsInEveryPhaseOnceTheBaseMoved", () => {
    for (const phase of Object.values(PHASES)) {
      const job: Job.Job = { ...Job.start(7, 2), phase, baseMoves: 1 };
      expect(Job.step(job, EVENTS.BaseMoved)).toEqual({
        kind: "Ejected",
        reason: { kind: "BaseMovedOutsideQueue" },
      });
    }
  });

  it("aStepLeavesItsJobAsItWas", () => {
    const deepFreeze = <T>(v: T): T => {
      if (typeof v === "object" && v !== null) {
        for (const x of Object.values(v)) deepFreeze(x);
        Object.freeze(v);
      }
      return v;
    };
    for (const phase of Object.values(PHASES)) {
      for (const event of Object.values(EVENTS)) {
        const job = deepFreeze<Job.Job>({
          ...Job.start(7, 2),
          phase: structuredClone(phase),
          fixes: 1,
        });
        const before = structuredClone(job);
        try {
          Job.step(job, event);
        } catch {
          // An event the phase cannot take.
        }
        expect(job).toEqual(before);
      }
    }
  });

  it("theInvalidEventMessageIsRustDebug", () => {
    expect(() => Job.step(Job.start(7, 0), { kind: "Merged" })).toThrow(
      "event Merged is not valid in phase Rebasing",
    );
    const fixing: Job.Job = { ...Job.start(7, 0), phase: PHASES.Fixing };
    expect(() => Job.step(fixing, EVENTS.RebaseFailed)).toThrow(
      'event RebaseFailed("r", ["x"]) is not valid in phase Fixing { head: "h", base: "b", failed: ["ci"] }',
    );
    const merging: Job.Job = { ...Job.start(7, 0), phase: PHASES.Merging };
    expect(() => Job.step(merging, EVENTS.ChecksRerunnable)).toThrow(
      'event ChecksRerunnable { failed: ["ci"], runs: [9] } is not valid in phase Merging { head: "h", base: "b" }',
    );
  });
});

// Not in the Rust suite: integer behaviour JavaScript does not give for free.
describe("job counters", () => {
  // On purpose not the Rust, whose `fixes - 1` wraps to `u32::MAX` here and ends all fixing.
  it("aRebaseInFixingWithNoFixSpentStaysAtNone", () => {
    const job: Job.Job = {
      ...Job.start(7, 2),
      phase: { kind: "Fixing", head: "h", base: "b", failed: ["ci"] },
    };
    const next = cont(Job.step(job, { kind: "Rebased", head: "h2", base: "b2" }));
    expect(next.fixes).toBe(0);
    expect(Job.canFix(next)).toBe(true);
  });

  it("theLastFixAtU32MaxStillCounts", () => {
    const job: Job.Job = {
      ...Job.start(7, 4_294_967_295),
      phase: { kind: "AwaitingChecks", head: "h", base: "b" },
      fixes: 4_294_967_294,
    };
    const fixing = cont(failed(job));
    expect(fixing.fixes).toBe(4_294_967_295);
    expect(Job.canFix(fixing)).toBe(false);
  });

  it("aBaseMoveCountsOnce", () => {
    const job = cont(Job.step(Job.start(7, 0), { kind: "BaseMoved" }));
    expect(job.baseMoves).toBe(1);
  });

  it("aGivenUpFixKeepsItsCountAndTheAuthorsPushClearsIt", () => {
    const rechecking = cont(
      Job.step(cont(failed(rebased(Job.start(7, 2)))), { kind: "FixGaveUp", reason: "flaky" }),
    );
    expect([rechecking.fixes, rechecking.rechecked, Job.canFix(rechecking)]).toEqual([
      1,
      true,
      false,
    ]);
    const pushed = cont(Job.step(rechecking, { kind: "HeadMoved" }));
    expect([pushed.fixes, pushed.rechecked, Job.canFix(pushed)]).toEqual([0, false, true]);
  });

  it("theConstantsAreRusts", () => {
    expect(Duration.toSeconds(Job.CHECKS_TIMEOUT)).toBe(3 * 60 * 60);
    expect(Duration.toSeconds(Job.CHECKS_MISSING_FOR)).toBe(30 * 60);
  });
});

// Not in the Rust suite: the text history rows hold and users read, and the analytics kinds.
describe("eject reasons", () => {
  const CASES: ReadonlyArray<
    readonly [reason: Job.EjectReason, kind: string, judged: boolean, text: string, json: string]
  > = [
    [
      { kind: "RebaseFailed", reason: "conflict" },
      "rebase-failed",
      false,
      "the rebase failed: conflict",
      `{"RebaseFailed":"conflict"}`,
    ],
    [
      { kind: "ChecksFailed", names: ["ci", "lint"], fixes: 0 },
      "checks-failed",
      true,
      "required checks failed: ci, lint",
      `{"ChecksFailed":{"names":["ci","lint"],"fixes":0}}`,
    ],
    [
      { kind: "ChecksFailed", names: ["ci"], fixes: 1 },
      "checks-failed",
      true,
      "required checks failed: ci, after a fix",
      `{"ChecksFailed":{"names":["ci"],"fixes":1}}`,
    ],
    [
      { kind: "ChecksFailed", names: [], fixes: 3 },
      "checks-failed",
      true,
      "required checks failed: , after 3 fixes",
      `{"ChecksFailed":{"names":[],"fixes":3}}`,
    ],
    [
      { kind: "FixFailed", checks: ["ci"], reason: "no diff" },
      "fix-failed",
      true,
      "required checks failed: ci, and the fix failed: no diff",
      `{"FixFailed":{"checks":["ci"],"reason":"no diff"}}`,
    ],
    [
      { kind: "BaseMovedOutsideQueue" },
      "base-moved",
      false,
      "the base branch moved outside the queue twice while this PR was in flight",
      `"BaseMovedOutsideQueue"`,
    ],
    [
      { kind: "MergeRejected", reason: "405" },
      "merge-rejected",
      true,
      "GitHub rejected the merge: 405",
      `{"MergeRejected":"405"}`,
    ],
    [
      { kind: "ChecksTimedOut", names: ["ci", "e2e"] },
      "checks-timed-out",
      true,
      "required checks did not finish within 3 hours: ci, e2e",
      `{"ChecksTimedOut":["ci","e2e"]}`,
    ],
    [
      { kind: "ChecksMissing", names: ["sift"] },
      "checks-missing",
      true,
      "required checks never reported, 30 minutes after every other check finished: sift. Does a workflow still run them under that name?",
      `{"ChecksMissing":["sift"]}`,
    ],
    [
      { kind: "HeadNotFollowed", number: 12, published: "abc", seen: "def" },
      "head-not-followed",
      true,
      "GitHub did not move #12 to abc, which MergeLoop pushed to its branch: it still shows def, so its checks never ran. Push to the branch to make GitHub follow it",
      `{"HeadNotFollowed":{"number":12,"published":"abc","seen":"def"}}`,
    ],
    [
      { kind: "NoRunStarted", number: 12, published: "abc", checks: ["ci", "lint"] },
      "no-run-started",
      true,
      "GitHub started no pull_request workflow run on abc, which MergeLoop pushed to #12, so its required checks never ran: ci, lint. Push to the branch to make GitHub run CI",
      `{"NoRunStarted":{"number":12,"published":"abc","checks":["ci","lint"]}}`,
    ],
    [
      { kind: "Fork", reason: "edits by maintainers are off" },
      "fork",
      false,
      "edits by maintainers are off",
      `{"Fork":"edits by maintainers are off"}`,
    ],
    [
      { kind: "AgentUnavailable", reason: "no credit" },
      "agent-unavailable",
      false,
      "the model provider would not run MergeLoop's agent (no credit), so the job never reached the branch. Nothing in the PR is at fault: queue it again once the provider is back, or its key has credit and works",
      `{"AgentUnavailable":"no credit"}`,
    ],
    // Not the Rust's: a step the TypeScript queue has yet to port.
    [
      { kind: "NotPorted", what: "fix failed checks with its agent" },
      "not-ported",
      false,
      "MergeLoop cannot yet fix failed checks with its agent",
      `{"NotPorted":"fix failed checks with its agent"}`,
    ],
  ];

  it("everyReasonSaysWhatTheRustSays", () => {
    for (const [reason, kind, judged, text] of CASES) {
      expect(Job.reasonKind(reason)).toBe(kind);
      expect(Job.judgedChecks(reason)).toBe(judged);
      expect(Job.display(reason)).toBe(text);
    }
  });

  it("roundTripsSerdeJson", () => {
    const encode = Schema.encodeSync(Job.EjectReason);
    const decode = Schema.decodeUnknownSync(Job.EjectReason);
    for (const [reason, , , , json] of CASES) {
      expect(JSON.stringify(encode(reason))).toBe(json);
      expect(decode(JSON.parse(json))).toEqual(reason);
    }
  });

  it("decodesWhatSerdeAlsoAccepts", () => {
    const decode = Schema.decodeUnknownSync(Job.EjectReason);
    expect(decode({ BaseMovedOutsideQueue: null })).toEqual({ kind: "BaseMovedOutsideQueue" });
    expect(decode({ ChecksFailed: [["ci"], 2] })).toEqual({
      kind: "ChecksFailed",
      names: ["ci"],
      fixes: 2,
    });
    expect(decode({ FixFailed: { reason: "r", checks: [], extra: 1 } })).toEqual({
      kind: "FixFailed",
      checks: [],
      reason: "r",
    });
  });

  it("rejectsWhatSerdeRejects", () => {
    const decode = Schema.decodeUnknownSync(Job.EjectReason);
    for (const bad of [
      "Nope",
      { Nope: "x" },
      { ChecksFailed: { names: ["ci"], fixes: -1 } },
      { ChecksFailed: { names: ["ci"], fixes: 4_294_967_296 } },
      { ChecksFailed: { names: ["ci"] } },
      { ChecksFailed: [["ci"]] },
      { ChecksFailed: [["ci"], 1, 2] },
      { RebaseFailed: null },
      { HeadNotFollowed: { number: -1, published: "a", seen: "b" } },
    ]) {
      expect(() => decode(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

// Not in the Rust suite: serde's externally tagged JSON of `Phase` and `Job`.
describe("job json", () => {
  const PHASES: ReadonlyArray<readonly [Job.Phase, string]> = [
    [{ kind: "Rebasing" }, `"Rebasing"`],
    [
      { kind: "AwaitingChecks", head: "h", base: "b" },
      `{"AwaitingChecks":{"head":"h","base":"b"}}`,
    ],
    [
      { kind: "Fixing", head: "h", base: "b", failed: ["ci"] },
      `{"Fixing":{"head":"h","base":"b","failed":["ci"]}}`,
    ],
    [
      { kind: "Rerunning", head: "h", base: "b", failed: ["ci"], runs: [9, 10] },
      `{"Rerunning":{"head":"h","base":"b","failed":["ci"],"runs":[9,10]}}`,
    ],
    [
      { kind: "Rechecking", head: "h", base: "b", failed: [] },
      `{"Rechecking":{"head":"h","base":"b","failed":[]}}`,
    ],
    [{ kind: "Merging", head: "h", base: "b" }, `{"Merging":{"head":"h","base":"b"}}`],
  ];

  it("roundTripsPhases", () => {
    for (const [phase, json] of PHASES) {
      expect(JSON.stringify(Schema.encodeSync(Job.Phase)(phase))).toBe(json);
      expect(Schema.decodeUnknownSync(Job.Phase)(JSON.parse(json))).toEqual(phase);
    }
  });

  it("roundTripsAJob", () => {
    const job: Job.Job = {
      number: 7,
      phase: { kind: "Fixing", head: "h", base: "b", failed: ["ci"] },
      baseMoves: 1,
      fixAttempts: 2,
      fixes: 1,
      rechecked: false,
    };
    const json = `{"number":7,"phase":{"Fixing":{"head":"h","base":"b","failed":["ci"]}},"base_moves":1,"fix_attempts":2,"fixes":1,"rechecked":false}`;
    expect(JSON.stringify(Schema.encodeSync(Job.Job)(job))).toBe(json);
    expect(Schema.decodeUnknownSync(Job.Job)(JSON.parse(json))).toEqual(job);
    const started = `{"number":7,"phase":"Rebasing","base_moves":0,"fix_attempts":2,"fixes":0,"rechecked":false}`;
    expect(JSON.stringify(Schema.encodeSync(Job.Job)(Job.start(7, 2)))).toBe(started);
  });

  it("decodesWhatSerdeAlsoAccepts", () => {
    expect(Schema.decodeUnknownSync(Job.Phase)({ Rebasing: null })).toEqual({ kind: "Rebasing" });
    expect(Schema.decodeUnknownSync(Job.Phase)({ Merging: ["h", "b"] })).toEqual({
      kind: "Merging",
      head: "h",
      base: "b",
    });
    expect(Schema.decodeUnknownSync(Job.Job)([7, "Rebasing", 0, 2, 0, false])).toEqual(
      Job.start(7, 2),
    );
  });

  it("rejectsWhatSerdeRejects", () => {
    const base = { number: 7, phase: "Rebasing", fix_attempts: 2, fixes: 0, rechecked: false };
    const decode = Schema.decodeUnknownSync(Job.Job);
    expect(() => decode({ ...base, base_moves: 256 })).toThrow();
    expect(() => decode({ ...base, base_moves: 1.5 })).toThrow();
    expect(() => decode(base)).toThrow();
    expect(() => decode({ ...base, base_moves: 0, phase: { Rebasing: "x" } })).toThrow();
    expect(() => decode({ ...base, base_moves: 0, phase: "rebasing" })).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(Job.Phase)({
        Rerunning: { head: "h", base: "b", failed: [], runs: [-1] },
      }),
    ).toThrow();
  });
});
