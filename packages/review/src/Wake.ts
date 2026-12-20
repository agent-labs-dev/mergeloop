// When the review's next pass is due, from what a pass came to and when the store says the repo's
// reviews fall due; and a wake's bounded run of passes, which answers the time for the alarm.
//
// One time for the repo: the earliest of everything a later pass has work for. A pass that met a
// limit waits it out; one that made progress (the worker's own end concluded, whose post became
// owed after the posts ran; or its take started, dropped or ended a review, so another may be
// ready) is followed at once, up to `PASSES_PER_WAKE` passes a wake. Otherwise the earliest of
// the posts' next tries and the store's `dueAt`; none where nothing is owed anywhere, for the
// next webhook or start to wake it. No time is sooner than `PASS_GAP_MS` from the pass's own.
import type { ReviewStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { pass } from "./Conclusion.ts";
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

/**
 * When the pass after `a`, run at `now`, is due, `stored` the store's `dueAt`. See the top of
 * this file; every time is `PASS_GAP_MS` from `now` at the soonest.
 */
export const nextPass = (a: PassAnswer, stored: Option.Option<number>, now: number): Next => {
  const at = (t: number): Next => ({ kind: "at", at: Math.max(t, now + PASS_GAP_MS) });
  if (a.limited !== undefined) return at(Option.getOrElse(a.limited, () => now + LIMIT_UNTOLD_MS));
  if (a.own?.kind === "concluded" || (a.ran !== undefined && PROGRESS.has(a.ran.kind)))
    return { kind: "now" };
  const times = a.posts.flatMap((p) =>
    p.kind === "waiting"
      ? [p.until]
      : p.kind === "left owed" || p.kind === "failed"
        ? [p.next]
        : [],
  );
  if (Option.isSome(stored)) times.push(stored.value);
  return times.length === 0 ? { kind: "none" } : at(Math.min(...times));
};

/** What a wake came to: each pass's answer, and the time for the alarm, none for no alarm. */
export interface Woke {
  readonly passes: ReadonlyArray<PassAnswer>;
  readonly next: Option.Option<number>;
}

/**
 * A wake: passes run while `nextPass` answers at once, `PASSES_PER_WAKE` at most, then the time
 * for the alarm. A store failure reading when the reviews fall due answers a retry
 * `RETRY_AFTER_MS` on, never no alarm.
 */
export const wake = (
  run: (now: number) => Effect.Effect<PassAnswer, unknown>,
  store: Pick<ReviewStore["Service"], "dueAt">,
): Effect.Effect<Woke, unknown> =>
  Effect.gen(function* () {
    const passes: Array<PassAnswer> = [];
    for (;;) {
      const now = yield* Clock.currentTimeMillis;
      const a = yield* run(now);
      passes.push(a);
      const stored = yield* Effect.result(store.dueAt(LEASE_MS));
      if (stored._tag === "Failure") {
        yield* Effect.logWarning(
          "when the reviews fall due could not be read: tried again soon",
        ).pipe(Effect.annotateLogs({ why: said(stored.failure) }));
        return { passes, next: Option.some(now + RETRY_AFTER_MS) };
      }
      const next = nextPass(a, stored.success, now);
      if (next.kind === "now" && passes.length < PASSES_PER_WAKE) continue;
      return {
        passes,
        next:
          next.kind === "none"
            ? Option.none()
            : Option.some(next.kind === "at" ? next.at : now + PASS_GAP_MS),
      };
    }
  });
