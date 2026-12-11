// The rule a step keeps for what the review gate writes: at commit, the gate's writes for a PR are
// those of the last decision the step made for that PR, none of an earlier one; and GitHub is shown
// nothing of a PR the step refused. Every ordered pair of decisions for one PR in one step commits
// what the second alone commits, beside another PR's decision, which stands.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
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
  stack: { rows: ["carry"], events: ["review-carried"], after: [["approve", [1, 2]]] },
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
      `${key}:${w}`,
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
        "other:approve",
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

  // A write on GitHub filed again under its key, as a pass asked again in the step: made once.
  it.effect("makesAWriteFiledAgainUnderItsKeyOnce", () => {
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
            "pass",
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
          "pass",
          Effect.sync(() => void made.push("pass")),
        );
        p.gate.decide(pr(2), "2@b");
        yield* p.commit(Option.none());
        expect(made).toEqual([]);
      }),
      run.layer,
    );
  });
});
