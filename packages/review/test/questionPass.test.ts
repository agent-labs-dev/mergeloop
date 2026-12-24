// Where a question's take sits in a pass, and what it tells the wake: only after a take of a
// review found none, one a pass; begun or answered, the next pass at once; a limit waited out.
import { describe, expect, it } from "@effect/vitest";
import type { ReviewRecord } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type conclusion, pass } from "../src/Conclusion.ts";
import type { QuestionTaken } from "../src/Questions.ts";
import { nextPass, PASS_GAP_MS, type PassAnswer } from "../src/Wake.ts";
import type { Taken, worker } from "../src/Worker.ts";

const NOW = 1_000_000;
const R = { id: 3 } as ReviewRecord;

/** A pass whose review take comes to `taken`, its question take to `asked`, each call logged. */
const passOver = (taken: Taken, asked: QuestionTaken = { kind: "none" }) => {
  const seen: Array<string> = [];
  const log = (what: string) => Effect.sync(() => void seen.push(what));
  const w = {
    take: () => Effect.as(log("take"), taken),
    prepare: () => Effect.die("not ready"),
    start: () => Effect.die("not ready"),
  } as unknown as ReturnType<typeof worker>;
  const c = {
    concludeDue: () => Effect.succeed([]),
    concludeOwn: () => Effect.die("nothing unreviewed"),
  } as unknown as ReturnType<typeof conclusion>;
  const run = pass(
    w,
    c,
    () => Effect.succeed([]),
    () => Effect.succeed([]),
    () => Effect.as(log("question"), asked),
  );
  return { run, seen };
};

const started: QuestionTaken = { kind: "started", review: 3, question: "q1" };

describe("a question's take in a pass", () => {
  it.effect("is made only where the take of a review found none, and once", () =>
    Effect.gen(function* () {
      const none = passOver({ kind: "none" }, started);
      const out = yield* none.run(NOW);
      expect(none.seen).toEqual(["take", "question"]);
      expect(out.question).toEqual(started);
      // A review taken, whatever came of it: no question this pass.
      for (const taken of [
        { kind: "stale", review: R },
        { kind: "waiting", review: R },
        { kind: "lost", review: R },
        { kind: "limited", review: R, until: Option.none() },
      ] as const) {
        const one = passOver(taken, started);
        expect((yield* one.run(NOW)).question, taken.kind).toBeUndefined();
        expect(one.seen, taken.kind).toEqual(["take"]);
      }
    }),
  );

  it.effect("says a limit it met, for the wake to wait it out", () =>
    Effect.gen(function* () {
      const limited: QuestionTaken = {
        kind: "limited",
        review: 3,
        question: "q1",
        until: Option.some(NOW + 90_000),
      };
      const out = yield* passOver({ kind: "none" }, limited).run(NOW);
      expect(out.limited).toEqual(Option.some(NOW + 90_000));
      expect(nextPass(out, Option.some(NOW), NOW)).toEqual({ kind: "at", at: NOW + 90_000 });
    }),
  );
});

describe("the pass after a question's take", () => {
  const answerAfter = (question: QuestionTaken): PassAnswer =>
    ({
      due: [],
      posts: [],
      replies: [],
      limited: undefined,
      ran: { kind: "none" },
      own: undefined,
      question,
    }) as PassAnswer;
  const named = { review: 3, question: "q1" } as const;

  it("is at once where it began an answer's run, or answered it with why there is none", () => {
    for (const kind of ["started", "errored"] as const)
      expect(nextPass(answerAfter({ kind, ...named }), Option.none(), NOW), kind).toEqual({
        kind: "now",
      });
  });

  it("is when the store says where its claim was given back, lost, or nothing was there", () => {
    for (const q of [
      { kind: "released", ...named, why: "down" },
      { kind: "lost", ...named },
      { kind: "none" },
    ] as const)
      expect(nextPass(answerAfter(q), Option.some(NOW + 60_000), NOW), q.kind).toEqual({
        kind: "at",
        at: NOW + 60_000,
      });
    // Due already: no sooner than the gap.
    expect(nextPass(answerAfter({ kind: "none" }), Option.some(0), NOW)).toEqual({
      kind: "at",
      at: NOW + PASS_GAP_MS,
    });
  });
});
