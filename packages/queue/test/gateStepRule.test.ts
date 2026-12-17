// The rule a step keeps for what the review gate writes: at commit, the gate's writes for a PR are
// those of the last decision the step made for that PR, none of an earlier one; and GitHub is shown
// nothing of a PR the step refused. Every ordered pair of decisions for one PR in one step commits
// what the second alone commits, beside another PR's decision, which stands.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { Pending } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

/** What one decision of the gate's files: rows, an event, writes on GitHub after the commit. */
interface Decision {
  readonly rows: ReadonlyArray<string>;
  readonly events: ReadonlyArray<string>;
  /** Writes on GitHub after the commit, each about these PRs. */
  readonly after: ReadonlyArray<readonly [string, ReadonlyArray<number>]>;
}

const DECISIONS: Record<string, Decision> = {
  carry: { rows: ["carry"], events: ["review-carried"], after: [["approve", [1]]] },
  start: { rows: ["start"], events: ["review-since"], after: [] },
  approve: { rows: ["approve-resolved"], events: ["review-resolved"], after: [["approve", [1]]] },
  dismiss: { rows: [], events: [], after: [["dismiss", [1]]] },
  // A pass of a stack's both layers, written after the commit.
  stack: { rows: ["carry"], events: ["review-carried"], after: [["approve", [1, 3]]] },
  nothing: { rows: [], events: [], after: [] },
};

/** Files `d` as the gate's decision `key` for PR 1, the way the gate does. */
const file = (
  p: Pending,
  key: string,
  d: Decision,
  made: { rows: Array<string>; after: Array<string> },
) => {
  if (!p.gate.decide(pr(1), key)) return;
  for (const r of d.rows)
    p.gate.writeRows(
      pr(1),
      Effect.sync(() => void made.rows.push(`${key}:${r}`)),
    );
  for (const e of d.events) p.gate.record(pr(1), e, key);
  for (const [w, prs] of d.after) {
    p.gate.afterCommit(
      prs.map(pr),
      Effect.sync(() => void made.after.push(`${key}:${w}`)),
    );
  }
};

/** Commits a step with decisions `keys` for PR 1 and PR 2's own; what it made, and its events. */
const committed = (keys: ReadonlyArray<readonly [string, Decision]>, dropped = false) => {
  const run = Run.new(new Fake((s) => s.addPr(1)));
  return Effect.provide(
    Effect.gen(function* () {
      const made = { rows: [] as Array<string>, after: [] as Array<string> };
      const p = new Pending("rule", 0);
      // Another PR's decision, which no decision for PR 1 touches.
      p.gate.decide(pr(2), "other");
      p.gate.writeRows(
        pr(2),
        Effect.sync(() => void made.rows.push("other:row")),
      );
      p.gate.record(pr(2), "review-carried", "other");
      p.gate.afterCommit(
        [pr(2)],
        Effect.sync(() => void made.after.push("other:approve")),
      );
      for (const [key, d] of keys) file(p, key, d, made);
      if (dropped) p.drop([pr(1)]);
      yield* p.commit(Option.none());
      const events = (yield* run.events()).map(([n, k, m]) => `${n}:${k}:${m}`);
      return { ...made, events };
    }),
    run.layer,
  );
};

const NAMES = Object.keys(DECISIONS);
const pairs = NAMES.flatMap((a) => NAMES.map((b) => ({ a, b })));

describe("what a step commits of the review gate's decisions for one PR", () => {
  it.effect.each(pairs)("commits only the later of $a then $b", ({ a, b }) =>
    Effect.gen(function* () {
      const da = DECISIONS[a] as Decision;
      const db = DECISIONS[b] as Decision;
      const both = yield* committed([
        ["first", da],
        ["second", db],
      ]);
      const alone = yield* committed([["second", db]]);
      expect(both).toEqual(alone);
    }),
  );

  // The same decision asked again stands: nothing of it is filed twice, or discarded.
  it.effect.each(NAMES)("keeps a decision asked again as it was: %s", (name) =>
    Effect.gen(function* () {
      const d = DECISIONS[name] as Decision;
      const twice = yield* committed([
        ["same", d],
        ["same", d],
      ]);
      const once = yield* committed([["same", d]]);
      expect(twice).toEqual(once);
    }),
  );

  // Back to an earlier decision after another: it is the last, and only it is kept.
  it.effect("keepsADecisionReturnedToAfterAnother", () =>
    Effect.gen(function* () {
      const back = yield* committed([
        ["a", DECISIONS.carry as Decision],
        ["b", DECISIONS.start as Decision],
        ["a", DECISIONS.carry as Decision],
      ]);
      const once = yield* committed([["a", DECISIONS.carry as Decision]]);
      expect(back).toEqual(once);
    }),
  );

  // A PR the step refused: its rows and events commit, GitHub is shown nothing of it.
  it.effect("showsGitHubNothingOfAPrTheStepRefused", () =>
    Effect.gen(function* () {
      const refused = yield* committed([["first", DECISIONS.carry as Decision]], true);
      expect(refused.rows).toEqual(["other:row", "first:carry"]);
      expect(refused.after).toEqual(["other:approve"]);
    }),
  );

  // What GitHub is shown of a PR, filed again in the step, as a pass asked again: the last only.
  it.effect("makesOnlyTheLastWriteFiledAboutAPr", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const made: Array<string> = [];
        const p = new Pending("rule", 0);
        p.gate.decide(pr(1), "k");
        p.gate.writeRows(pr(1), Effect.void);
        for (const i of [1, 2]) {
          p.gate.afterCommit(
            [pr(1)],
            Effect.sync(() => void made.push(`pass ${i}`)),
          );
        }
        yield* p.commit(Option.none());
        expect(made).toEqual(["pass 2"]);
      }),
      run.layer,
    );
  });

  // A decision asked again is said to stand, so the gate decides nothing again; another is not.
  it.effect("saysADecisionAskedAgainStands", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.sync(() => {
        const p = new Pending("rule", 0);
        expect(p.gate.decide(pr(1), "a")).toBe(true);
        expect(p.gate.decide(pr(1), "a")).toBe(false);
        expect(p.gate.decide(pr(1), "b")).toBe(true);
        expect(p.gate.decide(pr(2), "a")).toBe(true);
      }),
      run.layer,
    );
  });

  // A pass of a stack's layers, then the upper layer decided anew: the pass is not made.
  it.effect("makesNoPassOfAStackWhoseUpperLayerIsDecidedAnew", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const made: Array<string> = [];
        const p = new Pending("rule", 0);
        p.gate.decide(pr(1), "1@a");
        p.gate.decide(pr(2), "2@a");
        p.gate.writeRows(pr(2), Effect.void);
        p.gate.afterCommit(
          [pr(1), pr(2)],
          Effect.sync(() => void made.push("pass")),
        );
        p.gate.decide(pr(2), "2@b");
        yield* p.commit(Option.none());
        expect(made).toEqual([]);
      }),
      run.layer,
    );
  });

  // A decision made anew discards the gate's earlier events for the PR, and none of the loop's.
  it.effect("keepsTheLoopsOwnEventsOfAPrDecidedAnew", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const p = new Pending("rule", 0);
        p.record(pr(1), "enqueued", "the loop's");
        p.gate.decide(pr(1), "a");
        p.gate.record(pr(1), "review-carried", "a");
        p.gate.decide(pr(1), "b");
        p.gate.record(pr(1), "review-since", "b");
        yield* p.commit(Option.none());
        expect((yield* run.events()).map(([, k, m]) => `${k}:${m}`)).toEqual([
          "enqueued:the loop's",
          "review-since:b",
        ]);
      }),
      run.layer,
    );
  });

  // Two steps' writes taken as one (`absorb`): the other's decision for a PR is the later one, and
  // the same decision made in both is filed once.
  it.effect("keepsTheRuleWhereOneStepTakesAnothersWrites", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const made: Array<string> = [];
        const file = (p: Pending, n: number, key: string) => {
          p.gate.decide(pr(n), key);
          p.gate.writeRows(
            pr(n),
            Effect.sync(() => void made.push(`${n}:${key}`)),
          );
          p.gate.record(pr(n), "review-noted", key);
          p.gate.afterCommit(
            [pr(n)],
            Effect.sync(() => void made.push(`shown ${n}:${key}`)),
          );
        };
        const p = new Pending("rule", 0);
        file(p, 1, "a");
        file(p, 2, "same");
        const other = new Pending("rule/other", 0);
        file(other, 1, "b");
        file(other, 2, "same");
        p.absorb(other);
        yield* p.commit(Option.none());
        // Rows and events of a decision made in both, once; what is shown, always the later.
        expect(made).toEqual(["2:same", "1:b", "shown 1:b", "shown 2:same"]);
        expect(
          (yield* run.events())
            .filter(([, k]) => k === "review-noted")
            .map(([n, , m]) => `${n}:${m}`),
        ).toEqual(["2:same", "1:b"]);
      }),
      run.layer,
    );
  });

  // What the step shows GitHub now, for a merge: only once its PRs have no rows to commit, only of
  // them, and not again at the commit.
  it.effect("showsNowOnlyWhatIsOfAMergesPrsWithNoRowsToCommit", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const made: Array<string> = [];
        const p = new Pending("rule", 0);
        p.gate.decide(pr(1), "a");
        p.gate.afterCommit(
          [pr(1)],
          Effect.sync(() => void made.push("shown 1")),
        );
        p.gate.decide(pr(2), "b");
        p.gate.writeRows(pr(2), Effect.void);
        p.gate.afterCommit(
          [pr(2)],
          Effect.sync(() => void made.push("shown 2")),
        );
        expect(p.rowsPending([pr(1)])).toBe(false);
        expect(p.rowsPending([pr(2)])).toBe(true);
        yield* p.showNow([pr(1)]);
        expect(made).toEqual(["shown 1"]);
        const early = yield* Effect.exit(p.showNow([pr(2)]));
        expect(early._tag).toBe("Failure");
        yield* p.commit(Option.none());
        expect(made).toEqual(["shown 1", "shown 2"]);
      }),
      run.layer,
    );
  });
});

describe("the writes a step skips at its commit", () => {
  /** A step with the gate's writes `after`, PR `ended` ending as `how`: the writes made. */
  const commitWith = (
    after: ReadonlyArray<ReadonlyArray<number>>,
    ended: number,
    how: "exit" | "drop",
  ) => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const made: Array<string> = [];
        const p = new Pending("ends", 0);
        for (const prs of after) {
          p.gate.afterCommit(
            prs.map(pr),
            Effect.sync(() => void made.push(prs.join("+"))),
          );
        }
        if (how === "drop") p.drop([pr(ended)]);
        else
          p.exit({
            trunk: "main",
            pr: pr(ended),
            outcome: "ejected",
            detail: "",
            head: Option.none(),
            summary: Lane.emptyPrSummary,
            reason: Option.none(),
          });
        yield* p.commit(Option.none());
        return made;
      }),
      run.layer,
    );
  };

  // A PR the step ended, by an exit it records with no drop of its own, is shown GitHub nothing.
  it.effect("aPrWithAnExitInTheStepGetsNoWriteAfterTheCommit", () =>
    Effect.map(commitWith([[1], [2]], 1, "exit"), (made) => expect(made).toEqual(["2"])),
  );

  // A write about two PRs, a stack's, is skipped when the step dropped either of them.
  it.effect("aWriteOfTwoPrsIsSkippedWhenOneWasDropped", () =>
    Effect.map(commitWith([[1, 3], [2]], 1, "drop"), (made) => expect(made).toEqual(["2"])),
  );
});
