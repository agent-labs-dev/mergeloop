// Checks, branch rules and workflow runs, as the queue reads them. Ported from
// `crates/github/src/checks.rs`, without its HTTP calls and wire parsing. `Checks` and
// `BranchRules` are kept in the read cache as serde JSON (`checks:<sha>`, `rules:<branch>`);
// the rest only pass in memory.
import { Serde, Str } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";

/** A check's state, as serde names the unit variants. */
export type CheckState = "Pending" | "Passed" | "Failed";

const CHECK_STATES = ["Pending", "Passed", "Failed"] as const;
const CheckStateName = Schema.Literals(CHECK_STATES);

/** serde_json's map form of a unit variant: exactly one key, a variant, holding `null`. */
const unitVariantObject = Schema.makeFilter((o: { readonly [key: string]: unknown }) => {
  const keys = Object.keys(o);
  const [key] = keys;
  if (key === undefined || keys.length !== 1) return "expected an object of one key, the variant";
  if (!(CHECK_STATES as ReadonlyArray<string>).includes(key)) {
    return `unknown variant \`${key}\`, expected one of \`Pending\`, \`Passed\`, \`Failed\``;
  }
  return o[key] === null ? undefined : "invalid type: expected unit variant";
});

/** Written `"Pending"`; serde_json also reads `{"Pending":null}`, and nothing else. */
export const CheckState: Schema.Codec<CheckState, CheckState | { readonly [k: string]: unknown }> =
  Schema.Union([
    CheckStateName,
    Schema.Record(Schema.String, Schema.Unknown)
      .check(unitVariantObject)
      .pipe(
        Schema.decodeTo(CheckStateName, {
          decode: SchemaGetter.transform((o) => Object.keys(o)[0] as CheckState),
          encode: SchemaGetter.transform((state) => ({ [state]: null })),
        }),
      ),
  ]) as unknown as Schema.Codec<CheckState, CheckState | { readonly [k: string]: unknown }>;

/** What ended a failed job, as GitHub Actions concluded the job and its steps. */
export type JobFailure =
  /** This step of the job's own failed: a test or build failure. */
  | { readonly kind: "step"; readonly step: string }
  /**
   * No step failed, and the job ended with this conclusion: the runner or GitHub Actions ended
   * it, as a lost runner or a timeout does.
   */
  | { readonly kind: "infrastructure"; readonly conclusion: string };

/** Rust's `Display`. */
export const displayJobFailure = (cause: JobFailure): string => {
  switch (cause.kind) {
    case "step":
      return `a test failure, in its step \`${cause.step}\``;
    case "infrastructure":
      return `an infrastructure failure: no step failed, and the job ended \`${cause.conclusion}\``;
  }
};

/** A GitHub Actions job that failed, as one of its attempts ended. */
export interface FailedJob {
  readonly name: string;
  /** The failed attempt's page, with its log. */
  readonly url: string;
  readonly cause: JobFailure;
}

/**
 * What GitHub answered a request to run a workflow run's failed jobs again. A refusal is
 * permanent for that run: the queue stops rerunning the commit and tells the user why. A
 * transient failure is a `GitHubError` instead, and the queue tries again.
 */
export type RerunOutcome =
  | { readonly kind: "started" }
  /**
   * An answer that can only mean the App may not: no `actions: write` permission, or the run gone.
   * Why, for the user: a missing permission says whose to grant it.
   */
  | { readonly kind: "refused"; readonly reason: string }
  /**
   * An answer GitHub also gives to a run already running again (403 with the permission granted,
   * 409, 422): a refusal of a first ask, and no refusal of an ask that may repeat one GitHub took.
   */
  | { readonly kind: "inDoubt"; readonly reason: string };

const byCodePoint = <A>(entries: Iterable<readonly [string, A]>): Array<readonly [string, A]> =>
  [...entries].sort(([a], [b]) => Str.compareCodePoints(a, b));

const sortedKeys = (keys: Iterable<string>): Array<string> => [...keys].sort(Str.compareCodePoints);

/**
 * The checks on one commit, by name. Check runs and commit statuses both count. Built only by
 * `Checks.make` and `ChecksJson`, which sort: its maps and set iterate in code point order, as
 * Rust's `BTreeMap` and `BTreeSet` do, and the loop reads them in that order.
 */
export class Checks {
  private constructor(
    readonly byName: ReadonlyMap<string, CheckState>,
    /** The checks that passed without running: skipped, or neutral. */
    readonly skipped: ReadonlySet<string>,
    /**
     * Whether a workflow run on the commit has yet to finish: queued behind its `concurrency`
     * group, waiting for an approval, or running. Its jobs may not have check runs yet. `None`
     * when no GitHub Actions check run is on the commit, so the workflow runs were not read:
     * `GitHub.workflowsRunning` reads them.
     */
    readonly workflowsRunning: Option.Option<boolean>,
    /**
     * The failed checks that GitHub Actions can run again, each with its workflow run, which is
     * on its first attempt. What failed again on a later attempt, or is no Actions job, stays
     * failed.
     */
    readonly reruns: ReadonlyMap<string, number>,
  ) {}

  /**
   * Checks of these parts, each missing one empty, as Rust's `Checks::default()` has it. Of two
   * entries of one name, the later stays, as `BTreeMap::insert` keeps it.
   */
  static make(parts: {
    readonly byName?: Iterable<readonly [string, CheckState]>;
    readonly skipped?: Iterable<string>;
    readonly workflowsRunning?: Option.Option<boolean>;
    readonly reruns?: Iterable<readonly [string, number]>;
  }): Checks {
    return new Checks(
      new Map(byCodePoint(new Map(parts.byName ?? []))),
      new Set(sortedKeys(new Set(parts.skipped ?? []))),
      parts.workflowsRunning ?? Option.none(),
      new Map(byCodePoint(new Map(parts.reruns ?? []))),
    );
  }

  /** Rust's `Checks::default()`. */
  static readonly empty: Checks = Checks.make({});
}

/** A `BTreeMap<String, V>` as a JSON object. */
const btreeMap = <A, E>(
  value: Schema.Codec<A, E>,
): Schema.Codec<ReadonlyMap<string, A>, { readonly [k: string]: E }> =>
  Schema.Record(Schema.String, value).pipe(
    Schema.decodeTo(Schema.ReadonlyMap(Schema.String, Schema.toType(value)), {
      decode: SchemaGetter.transform(
        (o: { readonly [k: string]: A }) => new Map(Object.entries(o)),
      ),
      encode: SchemaGetter.transform((m: ReadonlyMap<string, A>) => Object.fromEntries(m)),
    } as never),
  ) as unknown as Schema.Codec<ReadonlyMap<string, A>, { readonly [k: string]: E }>;

/** `#[serde(default)]` on a `BTreeMap<String, V>`: a missing key reads as empty; `null` does not. */
const defaultBtreeMap = <A, E>(value: Schema.Codec<A, E>) =>
  btreeMap(value).pipe(Schema.withDecodingDefaultKey(Effect.succeed({})));

/** `#[serde(default)]` on a `BTreeSet<String>`: an array; a missing key reads as empty. */
const defaultBtreeSet = Serde.defaultArray(Schema.String).pipe(
  Schema.decodeTo(Schema.ReadonlySet(Schema.String), {
    decode: SchemaGetter.transform((a: ReadonlyArray<string>) => new Set(a)),
    encode: SchemaGetter.transform((s: ReadonlySet<string>) => [...s]),
  }),
);

/** The JSON object form of `Checks`, as serde reads it. */
interface ChecksObject {
  readonly by_name: { readonly [name: string]: unknown };
  readonly skipped?: ReadonlyArray<string>;
  readonly workflows_running?: boolean | null;
  readonly reruns?: { readonly [name: string]: number };
}

const CHECKS_FIELDS = ["by_name", "skipped", "workflows_running", "reruns"] as const;

const ChecksFields = Schema.Struct({
  byName: btreeMap(CheckState),
  skipped: defaultBtreeSet,
  workflowsRunning: Serde.nullOr(Schema.Boolean),
  reruns: defaultBtreeMap(Serde.U64),
}).pipe(Schema.encodeKeys({ byName: "by_name", workflowsRunning: "workflows_running" }));

/**
 * serde_json's JSON text, parsed. A struct reads from an object, or from an array of its fields
 * in declaration order, where a missing trailing field with a default takes it.
 */
const parseStruct = (
  text: string,
  fields: ReadonlyArray<string>,
  required: number,
): Effect.Effect<unknown, SchemaIssue.Issue> => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return Effect.fail(new SchemaIssue.InvalidValue({ message: String(e) }, text));
  }
  if (!Array.isArray(json)) return Effect.succeed(json);
  if (json.length < required || json.length > fields.length) {
    return Effect.fail(
      new SchemaIssue.InvalidValue({ message: `invalid length ${json.length}` }, text),
    );
  }
  return Effect.succeed(Object.fromEntries(json.map((v, i) => [fields[i], v])));
};

/** A JSON object of `entries`, its keys in code point order, as serde writes a `BTreeMap`. */
const jsonObject = (o: { readonly [k: string]: unknown }): string =>
  `{${byCodePoint(Object.entries(o))
    .map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
    .join(",")}}`;

/**
 * `Checks` as the JSON text serde reads and writes, the read cache's `checks:<sha>`. Reads what
 * serde_json reads: `by_name` required, the rest defaulted when missing. Writes its bytes: fields
 * in declaration order, map keys and set members in code point order, a key such as `"10"`
 * included, which `JSON.stringify` of an object would move ahead. Validates both ways.
 */
export const ChecksJson: Schema.Codec<Checks, string> = Schema.String.pipe(
  Schema.decodeTo(ChecksFields, {
    decode: SchemaGetter.transformEffect((text: string) => parseStruct(text, CHECKS_FIELDS, 1)),
    encode: SchemaGetter.transform(
      (o: ChecksObject) =>
        `{"by_name":${jsonObject(o.by_name)},"skipped":${JSON.stringify(sortedKeys(o.skipped ?? []))},"workflows_running":${JSON.stringify(o.workflows_running ?? null)},"reruns":${jsonObject(o.reruns ?? {})}}`,
    ),
  } as never),
  Schema.decodeTo(
    Schema.declare((u): u is Checks => u instanceof Checks),
    {
      decode: SchemaGetter.transform((f: typeof ChecksFields.Type) => Checks.make(f)),
      encode: SchemaGetter.transform((c: Checks) => ({
        byName: c.byName,
        skipped: c.skipped,
        workflowsRunning: c.workflowsRunning,
        reruns: c.reruns,
      })),
    } as never,
  ),
) as unknown as Schema.Codec<Checks, string>;

/**
 * The verdict for `required`, with the checks that failed, or else those still pending. With no
 * required checks, every check on the commit counts.
 */
export const verdict = (
  checks: Checks,
  required: ReadonlyArray<string>,
): readonly [CheckState, ReadonlyArray<string>] => {
  const relevant: ReadonlyArray<readonly [string, CheckState]> =
    required.length === 0
      ? [...checks.byName]
      : required.map((n) => [n, checks.byName.get(n) ?? "Pending"]);
  const named = (state: CheckState): Array<string> =>
    relevant.filter(([, s]) => s === state).map(([n]) => n);
  const failed = named("Failed");
  const pending = named("Pending");
  if (failed.length > 0) return ["Failed", failed];
  if (pending.length > 0) return ["Pending", pending];
  return ["Passed", []];
};

/**
 * The `required` checks that never reported on the commit, once no check that did is still
 * running: CI is done, and does not run them, as when a PR renames one. Empty while any check
 * runs, as a job that waits for another creates its check only when it starts, and while a
 * workflow run is known to have yet to finish, as one queued creates no check runs yet. Empty
 * too while no check has reported at all: CI may not have started, as in an outage.
 */
export const unreported = (checks: Checks, required: ReadonlyArray<string>): Array<string> => {
  if (
    checks.byName.size === 0 ||
    Option.getOrElse(checks.workflowsRunning, () => false) ||
    [...checks.byName.values()].some((s) => s === "Pending")
  ) {
    return [];
  }
  return required.filter((n) => !checks.byName.has(n));
};

/** The merge methods, in the order to fall back on when the repo's default is not allowed. */
export const MERGE_METHODS = ["squash", "rebase", "merge"] as const;

const BranchRulesFields = Schema.Struct({
  /** The status checks that must pass, sorted in code point order and without repeats. */
  checks: Schema.Array(Schema.String),
  /**
   * The PR must also be up to date with the branch: GitHub merges only a PR that has every
   * commit of the branch. Also set when MergeLoop cannot read the branch's classic protection,
   * which may ask it: a batch would be refused on a strict branch.
   */
  strict: Schema.Boolean,
  /** Of `squash`, `rebase` and `merge`, those the rulesets allow, in that order. */
  mergeMethods: Schema.Array(Schema.String),
}).pipe(Schema.encodeKeys({ mergeMethods: "merge_methods" }));

/** serde_json's other form of a struct: an array of its fields in declaration order. */
const BranchRulesSeq = Schema.Tuple([
  Schema.Array(Schema.String),
  Schema.Boolean,
  Schema.Array(Schema.String),
]).pipe(
  Schema.decodeTo(Schema.toType(BranchRulesFields), {
    decode: SchemaGetter.transform(([checks, strict, mergeMethods]) => ({
      checks,
      strict,
      mergeMethods,
    })),
    encode: SchemaGetter.transform((r) => [r.checks, r.strict, r.mergeMethods] as const),
  }),
);

/**
 * What a branch's rules ask of a merge into it: the read cache's `rules:<branch>`, as serde
 * reads and writes it. It holds no map, so `JSON.stringify` of its encoding is serde's bytes.
 */
export const BranchRules = Schema.Union([
  BranchRulesFields,
  BranchRulesSeq,
]) as unknown as Schema.Codec<
  typeof BranchRulesFields.Type,
  | typeof BranchRulesFields.Encoded
  | readonly [ReadonlyArray<string>, boolean, ReadonlyArray<string>]
>;
export type BranchRules = typeof BranchRulesFields.Type;

/** Rust's `BranchRules::default()`: no checks, not strict, every method allowed. */
export const defaultBranchRules: BranchRules = {
  checks: [],
  strict: false,
  mergeMethods: [...MERGE_METHODS],
};

/** The method to merge with: `fallback` if the rules allow it, or else the first they allow. */
export const mergeMethod = (rules: BranchRules, fallback: string): string => {
  const allowed = (m: string) => rules.mergeMethods.includes(m);
  if (allowed(fallback)) return fallback;
  return MERGE_METHODS.find(allowed) ?? fallback;
};

export interface ListedCheckRun {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: Option.Option<string>;
  readonly suite: Option.Option<number>;
  /** When it finished, as GitHub's UTC timestamp: see `CheckListing` on comparing them. */
  readonly completedAt: Option.Option<string>;
}

export interface ListedWorkflowRun {
  readonly id: number;
  readonly workflowId: number;
  /** What started it: `pull_request`, `push` and so on. */
  readonly event: string;
  readonly status: string;
  readonly conclusion: Option.Option<string>;
  readonly createdAt: string;
  readonly suite: Option.Option<number>;
  /**
   * When this attempt started, as GitHub's UTC timestamp: a rerun starts later than the check
   * runs of the attempt before it.
   */
  readonly runStartedAt: Option.Option<string>;
}

/**
 * Every check run and workflow run on one commit, as GitHub lists them: what a check-related
 * ejection is kept with, to tell a race with a run GitHub had not listed yet from a real failure.
 * `rerunning` compares `completedAt` with `runStartedAt` as text, which orders them only when
 * both have one fixed-width form: UTC, `Z`, and always three fractional digits,
 * `2026-12-08T10:00:00.000Z`. A client turns GitHub's ISO 8601 timestamps, whole seconds or not,
 * any offset, to that form, truncating past the millisecond, and refuses anything else.
 */
export interface CheckListing {
  readonly checkRuns: ReadonlyArray<ListedCheckRun>;
  readonly workflowRuns: ReadonlyArray<ListedWorkflowRun>;
}

/** Rust's `Option` equality: `None` equals `None`. */
const sameSuite = (a: Option.Option<number>, b: Option.Option<number>): boolean =>
  Equal.equals(a, b);

/** Whether a workflow run's status says it has yet to finish. */
const unfinishedStatus = (status: string): boolean =>
  status === "queued" ||
  status === "pending" ||
  status === "waiting" ||
  status === "requested" ||
  status === "in_progress";

/**
 * Whether a run on the commit that has yet to finish can still report one of the checks
 * `names`, or any check when `names` is empty: a check run of one not completed, or an
 * unfinished workflow run of a workflow whose check runs report one, as a second run of a
 * workflow replaces the first's results. A run of another workflow cannot.
 */
export const rerunning = (listing: CheckListing, names: ReadonlyArray<string>): boolean => {
  const named = (r: ListedCheckRun) => names.length === 0 || names.includes(r.name);
  // A later run of a workflow replaces an earlier one, whose check runs no longer count.
  const newest = (w: ListedWorkflowRun) =>
    listing.workflowRuns.every((o) => o.workflowId !== w.workflowId || o.id <= w.id);
  const replaced = (suite: Option.Option<number>) =>
    Option.isSome(suite) &&
    listing.workflowRuns.some((w) => sameSuite(w.suite, suite) && !newest(w));
  const counted = listing.checkRuns.filter(named).filter((r) => !replaced(r.suite));
  if (counted.some((r) => r.status !== "completed")) return true;
  const reporting = listing.workflowRuns
    .filter(
      (w) =>
        Option.isSome(w.suite) &&
        listing.checkRuns.filter(named).some((r) => sameSuite(r.suite, w.suite)),
    )
    .map((w) => w.workflowId);
  return listing.workflowRuns.some((w) => {
    // A run still going whose jobs reported every judged check during this attempt is a sibling
    // job at work. A check with only a result from before the attempt began, or a run that has
    // not started again, is a rerun. The timestamps are one UTC format, so they order as text.
    const sibling =
      w.status === "in_progress" &&
      Option.isSome(w.suite) &&
      counted.some((r) => sameSuite(r.suite, w.suite)) &&
      listing.checkRuns
        .filter(named)
        .filter((r) =>
          listing.workflowRuns.some(
            (o) => o.workflowId === w.workflowId && sameSuite(o.suite, r.suite),
          ),
        )
        .every((r) =>
          // Each check the workflow reports has a result from this attempt, whichever suite's
          // run listed an earlier one.
          listing.checkRuns.some(
            (o) =>
              sameSuite(o.suite, w.suite) &&
              o.name === r.name &&
              (Option.isSome(o.completedAt) && Option.isSome(w.runStartedAt)
                ? Str.compareCodePoints(o.completedAt.value, w.runStartedAt.value) >= 0
                : true),
          ),
        );
    return (
      unfinishedStatus(w.status) &&
      newest(w) &&
      !sibling &&
      (names.length === 0 || reporting.includes(w.workflowId))
    );
  });
};

/**
 * Whether GitHub started a workflow run on the commit for a pull request event, as it does when
 * a PR's head moves.
 */
export const pullRequestRun = (listing: CheckListing): boolean =>
  listing.workflowRuns.some((w) => w.event === "pull_request" || w.event === "pull_request_target");

/** Rust's `Display`: one line, for the ejection's log. */
export const displayCheckListing = (listing: CheckListing): string => {
  const ended = (status: string, conclusion: Option.Option<string>) =>
    Option.match(conclusion, { onNone: () => status, onSome: (c) => `${status} ${c}` });
  const suite = (s: Option.Option<number>) => Option.match(s, { onNone: () => "", onSome: String });
  let out = "check runs:";
  for (const r of listing.checkRuns) {
    out += ` ${r.name} (${r.id}, suite ${suite(r.suite)}) ${ended(r.status, r.conclusion)};`;
  }
  out += " workflow runs:";
  for (const w of listing.workflowRuns) {
    out += ` ${w.id} (workflow ${w.workflowId}, ${w.event}, suite ${suite(w.suite)}, created ${w.createdAt}) ${ended(w.status, w.conclusion)};`;
  }
  return out;
};
