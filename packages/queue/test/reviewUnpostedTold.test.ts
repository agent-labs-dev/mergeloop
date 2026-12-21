// A review whose post was given up (`review_unposted`) is told once, as `review_failed` is, where
// the other review holds say nothing. Leaving it for a review hold that says nothing (reviewing
// included) tells the new hold's line once, so the comment no longer says the post could not be
// made: compared with what was told, innermost, for a PR, a stack's layer, and after a wait for
// another lane.
import { describe, expect, it } from "@effect/vitest";
import type { Hold, PrNumber } from "@mergeloop/core";
import { Loop } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const ticks = (run: Run, n: number, done: () => boolean = () => false) =>
  Effect.gen(function* () {
    for (let i = 0; i < n && !done(); i++) {
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tick();
    }
  });

const UNPOSTED: Hold.Hold = { kind: "review_unposted" };
const REVIEWING: Hold.Hold = { kind: "reviewing" };
const CHANGES: Hold.Hold = { kind: "review_changes" };

const onHold = (run: Run, n: number) =>
  run.commentsOn(pr(n)).filter((c) => c.startsWith("On hold:"));

/** The gate holding each unit for `held.now`, as a stack's top layer for a stack. */
const holding = (run: Run, held: { now: Hold.Hold | null }) => {
  run.review = {
    hold: (_, stacked, heads) =>
      Effect.sync(() => {
        const now = held.now;
        if (now === null) return Option.none();
        const top = heads.at(-1)?.[0] ?? 0;
        return Option.some(
          stacked ? ({ kind: "layer", number: pr(top), hold: now } as Hold.Hold) : now,
        );
      }),
  };
};

describe("a review whose post was given up, told", () => {
  for (const stacked of [false, true])
    it.effect(
      `once on entry; leaving it for a hold said nothing of tells that once, and no more: ${stacked ? "a stack's layer" : "a PR"}`,
      () => {
        const run = Run.onTheLane(
          new Fake((s) => {
            if (stacked) s.addStack(pr(20), [pr(11), pr(12)], [pr(11), pr(12)]);
            else s.addPr(pr(12));
          }),
        );
        const held = { now: CHANGES as Hold.Hold | null };
        holding(run, held);
        const said = (h: Hold.Hold) =>
          Loop.onHold(stacked ? { kind: "layer", number: pr(12), hold: h } : h);
        return Effect.provide(
          Effect.gen(function* () {
            yield* run.webhook();
            yield* ticks(run, 3);
            // Sent back: said nothing, as today.
            expect(onHold(run, 12)).toEqual([]);
            held.now = UNPOSTED;
            yield* ticks(run, 3);
            expect(onHold(run, 12)).toEqual([said(UNPOSTED)]);
            // Held so tick after tick: said once.
            yield* ticks(run, 3);
            expect(onHold(run, 12)).toEqual([said(UNPOSTED)]);
            // The author pushed: reviewing, said once, as the post given up no longer holds it.
            held.now = REVIEWING;
            yield* ticks(run, 3);
            expect(onHold(run, 12)).toEqual([said(UNPOSTED), said(REVIEWING)]);
            // Sent back on the new head: nothing more than today.
            held.now = CHANGES;
            yield* ticks(run, 3);
            expect(onHold(run, 12)).toEqual([said(UNPOSTED), said(REVIEWING)]);
            if (stacked) expect(onHold(run, 11)).toEqual([said(UNPOSTED), said(REVIEWING)]);
          }),
          run.layer,
        );
      },
    );

  it.effect(
    "after a wait for another lane: what it was told, innermost, is what its leaving is told against",
    () => {
      const releaseToo = (s: State) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
      };
      const run = Run.onTheLane(
        new Fake((s) => {
          releaseToo(s);
          // Stack 10 of PRs 1 and 2 into release; stack 20 of PR 3 into main.
          s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
          s.pr(1).baseRefName = "release";
          for (const n of [1, 2])
            s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
          s.addStack(pr(20), [pr(3)], [pr(3)]);
        }),
      );
      // Only main's stack is held by its review.
      const held = { now: UNPOSTED as Hold.Hold | null };
      run.review = {
        hold: (_, stacked, _heads, trunk) =>
          Effect.sync(() => {
            const now = held.now;
            if (trunk !== "main" || now === null) return Option.none();
            return Option.some(
              stacked ? ({ kind: "layer", number: pr(3), hold: now } as Hold.Hold) : now,
            );
          }),
      };
      const seen = new Set<string>();
      run.rebase.maxRebases = 30;
      run.rebase.custom = (job) => {
        const after = seen.has(job.trunk) ? 0 : job.trunk === "release" ? 15 : 0;
        seen.add(job.trunk);
        return { after: Duration.minutes(after), result: run.rebase.rebase(job, "resolve") };
      };
      const said = (h: Hold.Hold) => Loop.onHold({ kind: "layer", number: pr(3), hold: h });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.webhook();
          yield* run.alarms(Effect.sync(() => seen.has("release")));
          expect(onHold(run, 3)).toEqual([said(UNPOSTED)]);
          // PR 1 leaves stack 10 for the bottom of stack 20: the stack waits for release's lane.
          const s = run.gh.state;
          s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
          s.pr(1).baseRefName = "main";
          s.stacks.set(pr(10), [pr(2)]);
          s.stacks.set(pr(20), [pr(1), pr(3)]);
          s.pr(3).baseRefName = s.pr(1).headRefName;
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          expect((yield* run.lane()).some(([n, st]) => n === 20 && st.includes("OtherQueue"))).toBe(
            true,
          );
          // Meanwhile its author pushed: reviewing, told once the wait ends.
          held.now = REVIEWING;
          yield* ticks(run, 30, () => onHold(run, 3).length > 1);
          expect(onHold(run, 3)).toEqual([said(UNPOSTED), said(REVIEWING)]);
          yield* ticks(run, 3);
          expect(onHold(run, 3)).toEqual([said(UNPOSTED), said(REVIEWING)]);
        }),
        run.layer,
      );
    },
  );
});
