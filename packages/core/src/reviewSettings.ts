// A workspace's review settings and a repo's overrides of them: the kinds of finding, the bar
// each is held to, and how hard a review looks. Ported from `crates/core/src/review.rs`; the
// rest of that file, which needs `Finding`, is in `review.ts`.
//
// Serialized as serde does: field names as in Rust, in declaration order; maps keyed by `Kind`
// in `Kind` order, as `BTreeMap` writes them.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { skipNone, U8 } from "./serde.ts";
import { debugStr } from "./str.ts";

/**
 * What a finding is about. Some kinds hurt more when they are wrong, so each has its own bar.
 * Serialized as serde's `rename_all = "snake_case"`; declaration order is Rust's `Ord`.
 *
 * - `security`: auth, secrets, crypto, input that crosses a trust boundary.
 * - `migrations`: schema and data migrations.
 * - `dependencies`: lockfiles, new or bumped packages.
 * - `public_api`: routes, exported types, CLI flags, config keys: what others build on.
 * - `other`: the default.
 */
export const Kind = Schema.Literals([
  "security",
  "migrations",
  "dependencies",
  "public_api",
  "other",
]);
export type Kind = typeof Kind.Type;

export const KIND_ALL: ReadonlyArray<Kind> = Kind.literals;

/** Rust's `Default`. */
export const KIND_DEFAULT: Kind = "other";

/** As the config file and the API name it. */
export const kindAsStr = (kind: Kind): string => kind;

/**
 * How sure the agent must be, in percent, to send a change of a kind back to the PR's author. A
 * lower bar sends back more. `always` asks a human about every finding of the kind instead.
 */
export type Bar = { readonly kind: "from"; readonly percent: number } | { readonly kind: "always" };

/** The lowest bar: under it, a guess. */
export const BAR_MIN = 50;

const ALWAYS_ASK = "always_ask";

export const barFrom = (percent: number): Bar => ({ kind: "from", percent });
export const BAR_ALWAYS: Bar = { kind: "always" };

/** Whether a change the agent is `confidence` percent sure of goes back to the author. */
export const sends = (bar: Bar, confidence: number): boolean => {
  switch (bar.kind) {
    case "from":
      return confidence >= bar.percent;
    case "always":
      return false;
  }
};

/** Rust's derived `PartialEq`. */
export const barEquals = (a: Bar, b: Bar): boolean => {
  switch (a.kind) {
    case "from":
      return b.kind === "from" && a.percent === b.percent;
    case "always":
      return b.kind === "always";
  }
};

/** `BarText`, a bar as written: a `u8` percent, or a string (serde's `untagged`). */
const BarText = Schema.Union([U8, Schema.String]);

const BarType = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("from"), percent: U8 }),
  Schema.Struct({ kind: Schema.Literal("always") }),
]);

/**
 * A bar as serde reads and writes it: `70` or `"always_ask"` (`try_from`/`into = "BarText"`).
 * Reading checks it as `TryFrom<BarText> for Bar` does, with its messages; writing, like `From<Bar>
 * for BarText`, cannot fail.
 */
export const Bar: Schema.Codec<Bar, number | string> = BarText.pipe(
  Schema.decodeTo(BarType, {
    decode: SchemaGetter.transformEffect((text: number | string, options) => {
      const problem =
        typeof text === "number"
          ? text >= BAR_MIN && text <= 100
            ? undefined
            : `${text} is not a percent from ${BAR_MIN} to 100`
          : text === ALWAYS_ASK
            ? undefined
            : `${debugStr(text)} is not a percent or \`${ALWAYS_ASK}\``;
      if (problem !== undefined) {
        return Effect.fail(new SchemaIssue.InvalidValue({ message: problem }, text, options));
      }
      return Effect.succeed(typeof text === "number" ? barFrom(text) : BAR_ALWAYS);
    }),
    encode: SchemaGetter.transform((bar: Bar): number | string => {
      switch (bar.kind) {
        case "from":
          return bar.percent;
        case "always":
          return ALWAYS_ASK;
      }
    }),
  }),
);

/** Rust's `BTreeMap<Kind, Bar>`: the kinds it names, each with its bar. */
export type Bars = { readonly [K in Kind]?: Bar };

/** In `KIND_ALL` order, so the keys go out in the order serde writes them. */
const orderedBars = (bars: Bars): Bars => {
  const out: { [K in Kind]?: Bar } = {};
  for (const k of KIND_ALL) {
    const bar = bars[k];
    if (bar !== undefined) out[k] = bar;
  }
  return out;
};

const isKind = (key: string): key is Kind => (KIND_ALL as ReadonlyArray<string>).includes(key);

/**
 * Bars as serde reads and writes a `BTreeMap<Kind, Bar>`: an object of bars by kind, keys in
 * `Kind` order. Like serde, it rejects a key that names no kind.
 */
export const Bars: Schema.Codec<Bars, { readonly [x: string]: number | string }> = Schema.Record(
  Schema.String,
  Bar,
)
  .check(
    Schema.makeFilter((o: { readonly [x: string]: Bar }) => {
      const unknown = Object.keys(o).find((k) => !isKind(k));
      return unknown === undefined
        ? undefined
        : `unknown variant \`${unknown}\`, expected one of ${KIND_ALL.map((k) => `\`${k}\``).join(", ")}`;
    }),
  )
  .pipe(
    Schema.decodeTo(Schema.Record(Kind, Schema.optionalKey(BarType)), {
      decode: SchemaGetter.transform((o: { readonly [x: string]: Bar }) => orderedBars(o)),
      encode: SchemaGetter.transform(orderedBars),
    }),
  );

/**
 * How hard a review looks, which its spend follows. Serialized as serde's
 * `rename_all = "snake_case"`.
 *
 * - `quick`: one reviewer, who reports only what could be wrong.
 * - `standard`: one reviewer, who also says what it checked and found sound. The default.
 * - `deep`: several reviewers at once, each fresh, whose findings merge; a panel then votes on
 *   every change nothing MergeLoop ran shows, of any kind. For code where one missed bug costs
 *   more than the extra review.
 */
export const Depth = Schema.Literals(["quick", "standard", "deep"]);
export type Depth = typeof Depth.Type;

export const DEPTH_ALL: ReadonlyArray<Depth> = Depth.literals;

/** Rust's `Default`. */
export const DEPTH_DEFAULT: Depth = "standard";

/** As the config file and the API name it. */
export const depthAsStr = (depth: Depth): string => depth;

/** How many reviewers look, each fresh and on its own. */
export const reviewers = (depth: Depth): number => {
  switch (depth) {
    case "quick":
    case "standard":
      return 1;
    case "deep":
      return 3;
  }
};

/** Whether a panel's votes may show a change of `kind` that no command MergeLoop ran showed. */
export const votesOn = (depth: Depth, kind: Kind): boolean =>
  depth === "deep" || kind === "security";

/** A workspace's review settings: whether its repos' queues review, and each kind's bar. */
export const ReviewSettings = Schema.Struct({
  enabled: Schema.Boolean,
  /** Every kind's bar. Required in the JSON, as serde has no default for it. */
  bars: Bars,
  /**
   * The gate also waits for every review thread on the PR to be resolved, whoever started it:
   * its author resolves each, fixed or answered. `true` when absent.
   */
  require_resolved: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /** `standard` when absent: settings stored before depth existed. */
  depth: Depth.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEPTH_DEFAULT))),
});
export type ReviewSettings = typeof ReviewSettings.Type;

/** Each kind's bar when nothing sets it. */
export const defaultBar = (kind: Kind): Bar => {
  switch (kind) {
    case "security":
      return barFrom(60);
    case "migrations":
      return BAR_ALWAYS;
    case "dependencies":
    case "public_api":
      return barFrom(70);
    case "other":
      return barFrom(80);
  }
};

const allBars = (bar: (kind: Kind) => Bar): Bars => {
  const out: { [K in Kind]?: Bar } = {};
  for (const k of KIND_ALL) out[k] = bar(k);
  return out;
};

/**
 * Rust's `Default`: on for every workspace. A review runs the agent, on the workspace's own key,
 * and runs only once it has one. What hurts most when it is wrong goes back to the author on
 * less certainty; migrations always ask a human.
 */
export const DEFAULT_SETTINGS: ReviewSettings = {
  enabled: true,
  bars: allBars(defaultBar),
  require_resolved: true,
  depth: DEPTH_DEFAULT,
};

/** A kind's bar. A bar missing from stored settings is the default's. */
export const bar = (settings: ReviewSettings, kind: Kind): Bar =>
  settings.bars[kind] ?? defaultBar(kind);

/**
 * What a repo's config file sets of the review, over the workspace's settings. Serde's
 * `deny_unknown_fields`: a key it does not name fails to decode. Each field is left out of the
 * JSON when unset (`skip_serializing_if`).
 */
const ReviewOverridesFields = Schema.Struct({
  enabled: skipNone(Schema.Boolean),
  bars: Schema.optionalKey(Bars).pipe(
    Schema.decodeTo(
      Schema.toType(Bars),
      SchemaTransformation.transformOptional({
        decode: (o: Option.Option<Bars>) => Option.some(Option.getOrElse(o, (): Bars => ({}))),
        encode: (o: Option.Option<Bars>) =>
          Option.filter(o, (bars) => Object.keys(bars).length > 0),
      }),
    ),
  ),
  require_resolved: skipNone(Schema.Boolean),
  depth: skipNone(Depth),
});

const OVERRIDE_KEYS = ["enabled", "bars", "require_resolved", "depth"];

export const ReviewOverrides = Schema.Unknown.check(
  Schema.makeFilter((u: unknown) => {
    if (typeof u !== "object" || u === null || Array.isArray(u)) return undefined;
    const unknown = Object.keys(u).find((k) => !OVERRIDE_KEYS.includes(k));
    return unknown === undefined
      ? undefined
      : `unknown field \`${unknown}\`, expected one of ${OVERRIDE_KEYS.map((k) => `\`${k}\``).join(", ")}`;
  }),
).pipe(
  Schema.decodeTo(ReviewOverridesFields, {
    decode: SchemaGetter.passthrough({ strict: false }),
    encode: SchemaGetter.passthrough({ strict: false }),
  }),
);
export type ReviewOverrides = typeof ReviewOverridesFields.Type;

/** Rust's `Default`: sets nothing. */
export const NO_OVERRIDES: ReviewOverrides = {
  enabled: Option.none(),
  bars: {},
  require_resolved: Option.none(),
  depth: Option.none(),
};

export const isEmpty = (o: ReviewOverrides): boolean =>
  Option.isNone(o.enabled) &&
  Object.keys(o.bars).length === 0 &&
  Option.isNone(o.require_resolved) &&
  Option.isNone(o.depth);

/** The settings a repo runs with: the workspace's, under what its config file sets. */
export const withOverrides = (settings: ReviewSettings, repo: ReviewOverrides): ReviewSettings => ({
  enabled: Option.getOrElse(repo.enabled, () => settings.enabled),
  bars: orderedBars({ ...allBars((k) => bar(settings, k)), ...repo.bars }),
  require_resolved: Option.getOrElse(repo.require_resolved, () => settings.require_resolved),
  depth: Option.getOrElse(repo.depth, () => settings.depth),
});
