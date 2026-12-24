// When the review's next pass is due, from what a pass came to and when the store says the repo's
// reviews fall due; and a wake's bounded run of passes, which answers the time for the alarm.
//
// One time for the repo: the earliest of everything a later pass has work for. A pass that met a
// limit waits it out; one that made progress (the worker's own end concluded, whose post became
// owed after the posts ran, or found stale; or its take started, dropped or ended a review, or a
// question's take began its answer or answered it with why there is none, so another may be
// ready; or it took a full page of replies, none failed nor left for want of its
// share of the wake's requests) is followed at once, up to `PASSES_PER_WAKE` passes a wake. One
// whose replies answered a review is due at once, ending the wake: the answer lets the PR go, and
// the queue runs at the alarm that time brings. Otherwise the earliest of the posts' and the
// replies' next tries (a share spent: the next wake's) and the store's `dueAt`; none where
// nothing is owed anywhere, for the next webhook or start to wake it. Every time is read from the
// clock after the pass and, an answer's aside, is no sooner than `PASS_GAP_MS` from then.
import type { ReviewStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { pass } from "./Conclusion.ts";
import { REPLY_PRS_PER_PASS } from "./Replies.ts";
import { LEASE_MS, LIMIT_UNTOLD_MS, RETRY_AFTER_MS, said } from "./Worker.ts";

/** What one pass came to, as `pass` answers it. */
export type PassAnswer = Effect.Success<ReturnType<ReturnType<typeof pass>>>;

/**
 * The least gap between a pass and the next one a time answers: so an end left due, or a time
 * already past, never runs passes back to back.
 */
export const PASS_GAP_MS = 10_000;

/** The most passes one wake runs while each answers "at once". */
export const PASSES_PER_WAKE = 5;

/** When a later pass is due: at once, at a time, or not until something wakes it. */
export type Next =
  | { readonly kind: "now" }
  | { readonly kind: "at"; readonly at: number }
  | { readonly kind: "none" };

/** The take's outcomes that change what the next take finds: another review may be ready. */
const PROGRESS: ReadonlySet<string> = new Set(["started", "stale", "failed"]);

/** A question's take that changes what the next finds: another question may be ready. */
const QUESTION_PROGRESS: ReadonlySet<string> = new Set(["started", "errored"]);

const atLeastGap = (t: number, now: number): Next => ({
  kind: "at",
  at: Math.max(t, now + PASS_GAP_MS),
});

/** When the pass after `a` is due, where `a` says it alone: a limit, or progress. */
const settled = (a: PassAnswer, now: number): Next | undefined => {
  if (a.limited !== undefined)
    return atLeastGap(
      Option.getOrElse(a.limited, () => now + LIMIT_UNTOLD_MS),
      now,
    );
  // An answer lets the PR go: the queue runs at the alarm's next, the soonest it takes.
  if (a.replies?.some((r) => r.kind === "answered")) return { kind: "at", at: now };
  if (
    // A full page of PRs read (one held by its back-off is none read), none failed nor spent.
    ((a.replies?.filter((r) => r.kind !== "held").length ?? 0) >= REPLY_PRS_PER_PASS &&
      !a.replies?.some((r) => r.kind === "failed" || r.kind === "spent")) ||
    a.own?.kind === "concluded" ||
    a.own?.kind === "stale" ||
    (a.ran !== undefined && PROGRESS.has(a.ran.kind)) ||
    (a.question !== undefined && QUESTION_PROGRESS.has(a.question.kind))
  )
    return { kind: "now" };
  return undefined;
};

/**
 * When the pass after `a` is due at `now`, the clock after it, `stored` the store's `dueAt`. See
 * the top of this file; every time is `PASS_GAP_MS` from `now` at the soonest.
 */
export const nextPass = (a: PassAnswer, stored: Option.Option<number>, now: number): Next => {
  const told = settled(a, now);
  if (told !== undefined) return told;
  const times = a.posts.flatMap((p) =>
    p.kind === "waiting"
      ? [p.until]
      : p.kind === "left owed" || p.kind === "failed"
        ? [p.next]
        : [],
  );
  for (const r of a.replies ?? []) {
    if (r.kind === "failed") times.push(r.next);
    // The step's share spent, or a PR backing off: when the pace lets it be read.
    if (r.kind === "spent" || r.kind === "held") times.push(r.until);
  }
  if (Option.isSome(stored)) times.push(stored.value);
  return times.length === 0 ? { kind: "none" } : atLeastGap(Math.min(...times), now);
};

/** What a wake came to: each pass's answer, and the time for the alarm, none for no alarm. */
export interface Woke {
  readonly passes: ReadonlyArray<PassAnswer>;
  readonly next: Option.Option<number>;
}

/**
 * A wake: passes run while `nextPass` answers at once, `PASSES_PER_WAKE` at most, then the time
 * for the alarm, from the clock after the last pass. The store is asked when the reviews fall
 * due only where the pass does not say it alone; its failure answers a retry `RETRY_AFTER_MS`
 * on, never no alarm.
 */
export const wake = (
  run: (now: number) => Effect.Effect<PassAnswer, unknown>,
  store: Pick<ReviewStore["Service"], "dueAt">,
): Effect.Effect<Woke, unknown> =>
  Effect.gen(function* () {
    const passes: Array<PassAnswer> = [];
    for (;;) {
      const a = yield* run(yield* Clock.currentTimeMillis);
      passes.push(a);
      let after = yield* Clock.currentTimeMillis;
      let next = settled(a, after);
      if (next === undefined) {
        const stored = yield* Effect.result(store.dueAt(LEASE_MS));
        after = yield* Clock.currentTimeMillis;
        if (stored._tag === "Failure") {
          yield* Effect.logWarning(
            "when the reviews fall due could not be read: tried again soon",
          ).pipe(Effect.annotateLogs({ why: said(stored.failure) }));
          return { passes, next: Option.some(after + RETRY_AFTER_MS) };
        }
        next = nextPass(a, stored.success, after);
      }
      if (next.kind === "now" && passes.length < PASSES_PER_WAKE) continue;
      return {
        passes,
        next:
          next.kind === "none"
            ? Option.none()
            : Option.some(next.kind === "at" ? next.at : after + PASS_GAP_MS),
      };
    }
  });
