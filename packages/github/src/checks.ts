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

/** A check's state, as serde names the unit variants. */
export type CheckState = "Pending" | "Passed" | "Failed";

const CHECK_STATES = ["Pending", "Passed", "Failed"] as const;
const CheckStateName = Schema.Literals(CHECK_STATES);

/** Written `"Pending"`; serde_json also reads `{"Pending":null}`. */
export const CheckState: Schema.Codec<CheckState, CheckState | { readonly [k: string]: null }> =
  Schema.Union([
    CheckStateName,
    ...CHECK_STATES.map((state) =>
      Schema.Struct({ [state]: Schema.Null }).pipe(
        Schema.decodeTo(Schema.Literal(state), {
          decode: SchemaGetter.transform(() => state),
          encode: SchemaGetter.transform(() => ({ [state]: null })),
        }),
      ),
    ),
  ]) as unknown as Schema.Codec<CheckState, CheckState | { readonly [k: string]: null }>;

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
 * The checks on one commit, by name. Check runs and commit statuses both count. The maps and
 * the set are read in code point order, as Rust's `BTreeMap` and `BTreeSet` hold them, however
 * they were built.
 */
export interface Checks {
  readonly byName: ReadonlyMap<string, CheckState>;
  /** The checks that passed without running: skipped, or neutral. */
  readonly skipped: ReadonlySet<string>;
  /**
   * Whether a workflow run on the commit has yet to finish: queued behind its `concurrency`
   * group, waiting for an approval, or running. Its jobs may not have check runs yet. `None`
   * when no GitHub Actions check run is on the commit, so the workflow runs were not read:
   * `GitHub.workflowsRunning` reads them.
   */
  readonly workflowsRunning: Option.Option<boolean>;
  /**
   * The failed checks that GitHub Actions can run again, each with its workflow run, which is
   * on its first attempt. What failed again on a later attempt, or is no Actions job, stays
   * failed.
   */
  readonly reruns: ReadonlyMap<string, number>;
}

/** Rust's `Checks::default()`. */
export const emptyChecks: Checks = {
  byName: new Map(),
  skipped: new Set(),
  workflowsRunning: Option.none(),
  reruns: new Map(),
};

const byCodePoint = <A>(entries: Iterable<readonly [string, A]>): Array<readonly [string, A]> =>
  [...entries].sort(([a], [b]) => Str.compareCodePoints(a, b));

const sortedKeys = (keys: Iterable<string>): Array<string> => [...keys].sort(Str.compareCodePoints);

/** A `BTreeMap<String, V>`: a JSON object, its keys written in code point order. */
const btreeMap = <A, E>(
  value: Schema.Codec<A, E>,
): Schema.Codec<ReadonlyMap<string, A>, { readonly [k: string]: E }> =>
  Schema.Record(Schema.String, value).pipe(
    Schema.decodeTo(Schema.ReadonlyMap(Schema.String, Schema.toType(value)), {
      decode: SchemaGetter.transform(
        (o: { readonly [k: string]: A }) => new Map(byCodePoint(Object.entries(o))),
      ),
      encode: SchemaGetter.transform((m: ReadonlyMap<string, A>) =>
        Object.fromEntries(byCodePoint(m)),
      ),
    } as never),
  ) as unknown as Schema.Codec<ReadonlyMap<string, A>, { readonly [k: string]: E }>;

/** `#[serde(default)]` on a `BTreeMap<String, V>`: a missing key reads as empty. */
const defaultBtreeMap = <A, E>(value: Schema.Codec<A, E>) =>
  btreeMap(value).pipe(Schema.withDecodingDefaultKey(Effect.succeed({})));

/** `#[serde(default)]` on a `BTreeSet<String>`: a sorted array; duplicates read as one. */
const defaultBtreeSet = Serde.defaultArray(Schema.String).pipe(
  Schema.decodeTo(Schema.ReadonlySet(Schema.String), {
    decode: SchemaGetter.transform((a: ReadonlyArray<string>) => new Set(sortedKeys(a))),
    encode: SchemaGetter.transform((s: ReadonlySet<string>) => sortedKeys(s)),
  }),
);

/**
 * `Checks` as serde reads and writes it, the read cache's `checks:<sha>`: `by_name` required,
 * the rest defaulted when missing. `JSON.stringify` of its encoding writes a key that is an
 * array index, as a check named `"3"`, before the others: `checksJson` writes serde's bytes.
 */
export const Checks: Schema.Codec<Checks, ChecksEncoded> = Schema.Struct({
  byName: btreeMap(CheckState),
  skipped: defaultBtreeSet,
  workflowsRunning: Serde.nullOr(Schema.Boolean),
  reruns: defaultBtreeMap(Serde.U64),
}).pipe(
  Schema.encodeKeys({
    byName: "by_name",
    workflowsRunning: "workflows_running",
  }),
) as unknown as Schema.Codec<Checks, ChecksEncoded>;

/** The JSON form, as serde reads it. */
export interface ChecksEncoded {
  readonly by_name: { readonly [name: string]: CheckState | { readonly [k: string]: null } };
  readonly skipped?: ReadonlyArray<string>;
  readonly workflows_running?: boolean | null;
  readonly reruns?: { readonly [name: string]: number };
}

const jsonObject = (entries: Iterable<readonly [string, unknown]>): string =>
  `{${byCodePoint(entries)
    .map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
    .join(",")}}`;

/** The JSON text `serde_json::to_string` writes for `checks`, every key in serde's order. */
export const checksJson = (checks: Checks): string =>
  `{"by_name":${jsonObject(checks.byName)},"skipped":${JSON.stringify(sortedKeys(checks.skipped))},"workflows_running":${JSON.stringify(Option.getOrNull(checks.workflowsRunning))},"reruns":${jsonObject(checks.reruns)}}`;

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
      ? byCodePoint(checks.byName)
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

/** What a branch's rules ask of a merge into it. */
export const BranchRules = Schema.Struct({
  /** The status checks that must pass. */
  checks: Schema.Array(Schema.String),
  /**
   * The PR must also be up to date with the branch: GitHub merges only a PR that has every
   * commit of the branch.
   */
  strict: Schema.Boolean,
  /** Of `squash`, `rebase` and `merge`, those the rulesets allow. */
  mergeMethods: Schema.Array(Schema.String),
}).pipe(Schema.encodeKeys({ mergeMethods: "merge_methods" }));
export type BranchRules = typeof BranchRules.Type;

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
  /** When it finished, as GitHub's UTC timestamp. */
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
