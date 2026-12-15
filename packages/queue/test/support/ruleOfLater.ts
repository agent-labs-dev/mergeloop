// The rule of later, generated over every case of a history's length (`ruleOfLater`): the normal
// run takes a sample of lengths, the sweeps every length from 0 to 60.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import type { PullRequest } from "@mergeloop/github";
import { type Baseline, type LabelEffect, QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { fresh, laterThan, opposed, Reads, settles } from "../../src/Labels.ts";
import { Fake, TRIGGER } from "./FakeGitHub.ts";
import { Run } from "./Run.ts";

const ev = (
  id: string,
  kind: "labeled" | "unlabeled",
  label: string,
  app: boolean,
): PullRequest.LabelEvent => ({ kind, label, at: 0, id, ...(app ? { byApp: true as const } : {}) });

const read = (events: ReadonlyArray<PullRequest.LabelEvent>, count: number) => ({
  labelEvents: events,
  labelEventCount: count,
});

const effect = (change: "add" | "remove", label: string): LabelEffect => ({
  seq: 1,
  pr: 1,
  op: { op: "label", pr: 1, change, label },
  decided: 0,
  after: 0,
  delivered: Option.none(),
  refused: false,
  settled: Option.none(),
  claimed: Option.none(),
});

/**
 * Generated, every case: a history of 0 to 60 label events, by people and by the queue, of two
 * labels; a read whose window of 20 ends at every point of it; a write decided at every position;
 * each direction. What is later than the write is exactly what the read shows at or past its
 * baseline, and the write is opposed and settled by exactly that; a read whose window starts past
 * the baseline and shows no opposing event cannot say it is not opposed. A read whose count its
 * events do not add up to places nothing. The same again with the baseline the queue kept in its
 * store, read back into memory it lost (a new alarm), after reads that lag.
 */
export const ruleOfLater = (N: ReadonlyArray<number>) =>
  describe("the rule of later, generated", () => {
    const event = (i: number): PullRequest.LabelEvent =>
      ev(
        `E${i}`,
        i % 2 === 0 ? "labeled" : "unlabeled",
        i % 3 === 0 ? "bug" : TRIGGER,
        i % 5 === 0 || i % 7 === 0,
      );
    /** Every case of a history of `n`: where its read ends, and where a write was decided. */
    const casesOf = (n: number) =>
      Array.from({ length: n + 1 }, (_, end) =>
        Array.from({ length: n + 3 }, (_, b) => [end, b] as const),
      ).flat();
    const check = (n: number, end: number, b: number, after: Baseline) => {
      const history = Array.from({ length: n }, (_, i) => event(i));
      const start = Math.max(0, end - 20);
      const shownEvents = history.slice(start, end);
      const truth = shownEvents.filter((_, i) => start + i >= b);
      const r = read(shownEvents, end);
      const f = fresh(r, 0);
      if (f === undefined) throw new Error("a read that adds up is fresh at 0");
      expect(laterThan(f, after)).toEqual(truth);
      // A short window whose count is not its own, or a count below its events: placed nowhere.
      const off = shownEvents.length < 20 ? read(shownEvents, end + 1) : read(shownEvents, 19);
      expect(fresh(off, 0)).toBeUndefined();
      // Behind a count the queue saw: not fresh, however it adds up.
      expect(fresh(r, end + 1)).toBeUndefined();
      for (const change of ["add", "remove"] as const) {
        const against = change === "remove" ? "labeled" : "unlabeled";
        const w = { ...effect(change, TRIGGER), after };
        const seen = truth.some(
          (e) => e.kind === against && e.label === TRIGGER && e.byApp !== true,
        );
        // A read that lags the baseline cannot say; nor one whose window starts past it unseen.
        expect(opposed(w, f)).toBe(
          end < b ? undefined : seen ? true : start > b ? undefined : false,
        );
        // Unmade, it is settled exactly by someone else's later change of its label.
        expect(settles([w], f, []).seqs.length > 0).toBe(
          truth.some((e) => e.kind !== "unreadable" && e.label === TRIGGER && e.byApp !== true),
        );
      }
    };
    it.each(N)("history of %i, every read and every write", (n) => {
      for (const [end, b] of casesOf(n)) check(n, end, b, b);
    });
    it.effect.each(N)("history of %i, the baseline kept by the store across alarms", (n) =>
      Effect.provide(
        Effect.gen(function* () {
          const q = yield* QueueStore;
          const store = yield* RepoStore;
          const cases = casesOf(n);
          // A PR for each case: its deciding read counted `b`, then one that lags counted less.
          const prOf = (i: number) => i + 1;
          yield* store.transaction(
            q.sawLabels(
              cases.map(([, b], i) => [prOf(i), b] as const),
              0,
            ),
          );
          yield* store.transaction(
            q.sawLabels(
              cases.map(([end, b], i) => [prOf(i), Math.min(b, end)] as const),
              1,
            ),
          );
          // A new alarm: nothing in memory but what the store gives back.
          const reads = new Reads();
          const kept = yield* q.labelReads(cases.map((_, i) => prOf(i)));
          for (const [p, c] of kept) reads.saw(p, c);
          for (const [i, [end, b]] of cases.entries()) {
            const after = reads.baseline(prOf(i) as PrNumber);
            expect(after).toBe(b);
            check(n, end, b, after ?? -1);
          }
        }),
        Run.new(new Fake(() => {})).layer,
      ),
    );
  });
