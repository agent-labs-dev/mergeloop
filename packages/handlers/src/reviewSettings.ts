// A workspace's settings for the agent's review, with its track record: `review_settings` and
// `set_review_settings` of `crates/web/src/review.rs`. Calls across the workspace: a signed-in
// user's of it only.
import type { ApiError } from "@mergeloop/api/errors";
import { ReviewSettingsHandlers } from "@mergeloop/api/handlers";
import type { ReviewViews } from "@mergeloop/api/routes";
import { ReviewSettings } from "@mergeloop/core";
import { History, type ReviewCursor, type ReviewFact, Settings } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { internal, workspace } from "./common.ts";
import { onOneClock } from "./OneClock.ts";
import { Owners } from "./owners.ts";

type BarView = ReviewViews.ReviewSettingsView["bars"][number];
type Kind = ReviewSettings.Kind;

const storeFailed = internal("the store");

/** How far back the track record goes. */
export const HISTORY_DAYS = 90;

/** How many reviews a read of the track record takes at once. */
const PAGE = 1000;

const barView = (kind: Kind, bar: ReviewSettings.Bar): BarView => ({
  kind,
  bar: bar.kind === "always" ? "always_ask" : bar.percent,
});

/** `bar_views`: every kind the settings name, in `Kind`'s order, as the Rust's `BTreeMap`. */
export const barViews = (bars: ReviewSettings.Bars): Array<BarView> =>
  ReviewSettings.KIND_ALL.flatMap((k) => {
    const b = bars[k];
    return b === undefined ? [] : [barView(k, b)];
  });

export const barOf = (b: BarView["bar"]): ReviewSettings.Bar =>
  b === "always_ask" ? ReviewSettings.BAR_ALWAYS : ReviewSettings.barFrom(b);

/** `history`: each kind's findings in bands of 5% from 50%, and how often a human overruled. */
export const history = (reviews: ReadonlyArray<ReviewFact>) =>
  ReviewSettings.KIND_ALL.map((kind) => {
    const bands = Array.from({ length: 10 }, (_, i) => ({
      from: 50 + 5 * i,
      findings: 0,
      changes: 0,
      answered: 0,
      overruled: 0,
    }));
    for (const r of reviews) {
      for (const f of r.findings) {
        if (f.kind !== ReviewSettings.kindAsStr(kind)) continue;
        // `confidence.clamp(50, 99)` of a `u8`.
        const c = Math.min(99, Math.max(50, Math.trunc(f.confidence)));
        const band = bands[Math.floor((c - 50) / 5)];
        if (band === undefined) continue;
        band.findings += 1;
        if (f.lean === "change") band.changes += 1;
        const answer = Object.hasOwn(r.answers, f.id) ? r.answers[f.id] : undefined;
        if (answer === undefined) continue;
        band.answered += 1;
        const agreed =
          (f.lean === "fine" && answer === "fine") || (f.lean === "change" && answer === "change");
        if (!agreed) band.overruled += 1;
      }
    }
    return { kind, bands };
  });

type Deps = {
  readonly settings: Context.Service.Shape<typeof Settings>;
  readonly history: Context.Service.Shape<typeof History>;
};

/** Every review of the workspace in the last `HISTORY_DAYS`, a page at a time. */
const reviewsSince = (d: Deps, id: number, now: number) =>
  Effect.gen(function* () {
    const all: Array<ReviewFact> = [];
    let after = Option.none<ReviewCursor>();
    for (;;) {
      const page = yield* d.history.reviewsSince(id, HISTORY_DAYS, now, PAGE, after);
      all.push(...page.rows);
      if (Option.isNone(page.next)) return all;
      after = page.next;
    }
  });

const saved = (d: Deps, id: number) =>
  Effect.map(d.settings.get(id, "review"), (s) =>
    Option.getOrElse(s, () => ReviewSettings.DEFAULT_SETTINGS),
  );

/** `settings_view`. */
const settingsView = (
  d: Deps,
  id: number,
  now: number,
): Effect.Effect<ReviewViews.ReviewSettingsView, ApiError> =>
  Effect.gen(function* () {
    const full = ReviewSettings.withOverrides(yield* saved(d, id), ReviewSettings.NO_OVERRIDES);
    const reviews = yield* reviewsSince(d, id, now);
    return {
      enabled: full.enabled,
      bars: barViews(full.bars),
      require_resolved: full.require_resolved,
      depth: full.depth,
      defaults: barViews(ReviewSettings.DEFAULT_SETTINGS.bars),
      history: history(reviews),
      days: HISTORY_DAYS,
    };
  }).pipe(Effect.mapError(storeFailed));

type SetIn = typeof ReviewViews.SetReviewSettings.Type;

/** `settings_from`: what the PUT sets over the defaults, and what it leaves unset as saved. */
export const settingsFrom = (
  body: SetIn,
  was: ReviewSettings.ReviewSettings,
): ReviewSettings.ReviewSettings => {
  const set: { [K in Kind]?: ReviewSettings.Bar } = {};
  for (const v of body.bars) set[v.kind] = barOf(v.bar);
  const bars: { [K in Kind]?: ReviewSettings.Bar } = {};
  for (const k of ReviewSettings.KIND_ALL) {
    bars[k] = set[k] ?? ReviewSettings.DEFAULT_SETTINGS.bars[k] ?? ReviewSettings.defaultBar(k);
  }
  return {
    enabled: body.enabled,
    bars,
    require_resolved: body.require_resolved ?? was.require_resolved,
    depth: body.depth ?? was.depth,
  };
};

export const ReviewSettingsLive: Layer.Layer<
  ReviewSettingsHandlers,
  never,
  Settings | History | Owners
> = Layer.effect(
  ReviewSettingsHandlers,
  Effect.gen(function* () {
    const d: Deps = { settings: yield* Settings, history: yield* History };
    const owners = yield* Owners;
    return onOneClock(
      ReviewSettingsHandlers.of({
        reviewSettings: ({ params }) =>
          Effect.gen(function* () {
            const id = yield* workspace(params.id);
            return yield* settingsView(d, id, yield* Clock.currentTimeMillis);
          }),
        setReviewSettings: ({ params, payload }) =>
          Effect.gen(function* () {
            const id = yield* owners.write(params.id, "reviewSettings.setReviewSettings");
            const now = yield* Clock.currentTimeMillis;
            const was = yield* saved(d, id).pipe(Effect.mapError(storeFailed));
            const settings = settingsFrom(payload, was);
            yield* d.settings.set(id, "review", settings, now).pipe(Effect.mapError(storeFailed));
            yield* Effect.logInfo("set the review settings").pipe(
              Effect.annotateLogs({
                installation: id,
                enabled: settings.enabled,
                depth: settings.depth,
              }),
            );
            return yield* settingsView(d, id, now);
          }),
      }),
    );
  }),
);
