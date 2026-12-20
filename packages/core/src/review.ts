// The agent's review of a queued PR, the queue's first gate: what it found, how sure it was, and
// where each finding goes. A change it is sure enough of goes back to the PR's author, who is
// often the agent that built it, to fix and push; the next head's review checks the fix. A human
// is asked only about what the author cannot settle from the PR: a call on scope or product,
// access, a change outside the repo, or a kind the workspace always asks about.
//
// Ported from `crates/core/src/review.rs`, less `ReviewStatus` (`reviewStatus.ts`) and the
// settings (`reviewSettings.ts`). Serialized as serde does: field names as in Rust, in
// declaration order. A Rust `Option` is an `Option` here; on the wire it is `null` (or a missing
// key) unless the field skips `None`, in which case the key is left out.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { PrNumber } from "./pr.ts";
import { Provider } from "./provider.ts";
import type { RepoName } from "./repo.ts";
import {
  Bar as BarSchema,
  bar as barOf,
  Depth,
  depthAsStr,
  Kind,
  type ReviewSettings,
  sends,
  votesOn,
} from "./reviewSettings.ts";
import type { ReviewStatus } from "./reviewStatus.ts";
import {
  defaultArray,
  defaultFalse,
  defaultString,
  nullOr,
  skipNone,
  U8,
  U32,
  U64,
} from "./serde.ts";
import { trim, utf8 } from "./str.ts";

// ---------------------------------------------------------------------------------------------
// Where a finding goes.

/**
 * Where a finding goes: `author` is back to the PR's author, to change and push. Not
 * serialized.
 */
export type Route = "cleared" | "author" | "human";

/**
 * What the agent thinks should happen to what it found. Serialized as serde's
 * `rename_all = "snake_case"`.
 *
 * - `fine`: fine as it is.
 * - `change`: the author should change it.
 * - `pre_existing`: a bug in code the PR did not bring: not the author's to fix here, so a note,
 *   to file as an issue.
 */
export const Lean = Schema.Literals(["fine", "change", "pre_existing"]);
export type Lean = typeof Lean.Type;

/** `holds`, `does_not_hold`, or `abstained`: the agent's run broke, or it named no verdict. */
export const Verdict = Schema.Literals(["holds", "does_not_hold", "abstained"]);
export type Verdict = typeof Verdict.Type;

/** One agent's vote, and why. */
export const Vote = Schema.Struct({
  verdict: Verdict,
  why: defaultString,
});
export type Vote = typeof Vote.Type;

/** What a panel decided of a finding, with each vote. */
export const Verification = Schema.Struct({
  /** How many had to agree it holds. */
  needed: U8,
  votes: Schema.Array(Vote),
});
export type Verification = typeof Verification.Type;

/** How many said it holds. */
export const holds = (v: Verification): number =>
  v.votes.filter((vote) => vote.verdict === "holds").length;

/** Enough agreed it holds. */
export const upheld = (v: Verification): boolean => holds(v) >= v.needed;

/**
 * A panel of fresh agents that each check one thing on their own: how many sit, and how many
 * must agree. Not serialized.
 */
export interface Panel {
  readonly seats: number;
  readonly needed: number;
}

/** The panel that checks a change the code alone shows: three, two of whom must agree it holds. */
export const PANEL_FINDING: Panel = { seats: 3, needed: 2 };

/** What the panel decided from these votes: only the first `seats` count. */
export const verdict = (panel: Panel, votes: ReadonlyArray<Vote>): Verification => ({
  needed: panel.needed,
  votes: votes.slice(0, panel.seats),
});

/** `context`, `added` or `removed`. */
export const LineKind = Schema.Literals(["context", "added", "removed"]);
export type LineKind = typeof LineKind.Type;

/**
 * A line of code as a review shows it: its number on its side, and whether the PR added it,
 * removed it, or left it as context.
 */
export const CodeLine = Schema.Struct({
  number: nullOr(U32),
  kind: LineKind,
  text: Schema.String,
  /** One of the lines the finding is about. */
  hot: defaultFalse,
});
export type CodeLine = typeof CodeLine.Type;

/**
 * A command that shows a change is needed by failing, with any test the agent wrote for it. The
 * agent names it; only MergeLoop's own run of it on the PR's head counts.
 */
export const Evidence = Schema.Struct({
  /** What to run from the repo's root, e.g. `pnpm vitest run src/retry.test.ts`. Required. */
  command: Schema.String,
  /** The files the agent wrote or changed to show it: a test, most often. */
  files: defaultArray(Schema.String),
  /**
   * Those files' changes on the PR's head, as MergeLoop took them after the review. The fix
   * starts from them, and must leave them as they are.
   */
  patch: defaultString,
  /** The end of what the command printed when MergeLoop ran it. */
  output: defaultString,
  /** MergeLoop ran it on the PR's head, with `patch`, and it failed. */
  failed: defaultFalse,
  /**
   * What `capEvidence` cut to fit the store, in this order: `output`, `patch`. Left out when
   * nothing was, so evidence never cut reads and writes as before. A cut patch no longer applies.
   */
  truncated: skipNone(Schema.Array(Schema.Literals(["output", "patch"]))),
});
export type Evidence = typeof Evidence.Type;

/** Rust's `Evidence::default()`. */
export const EVIDENCE_DEFAULT: Evidence = {
  command: "",
  files: [],
  patch: "",
  output: "",
  failed: false,
  truncated: Option.none(),
};

/** The most of `output` the store keeps, in UTF-8 bytes: its end. */
export const EVIDENCE_OUTPUT_MAX_BYTES = 64 * 1024;

/** The most of `patch` the store keeps, in UTF-8 bytes: its start. */
export const EVIDENCE_PATCH_MAX_BYTES = 512 * 1024;

/**
 * The evidence within the store's limits, in UTF-8 bytes: the last `EVIDENCE_OUTPUT_MAX_BYTES`
 * of `output` and the first `EVIDENCE_PATCH_MAX_BYTES` of `patch`, cut between characters, the
 * patch after a line where it has one. `truncated` names what was cut, as well as what was before.
 */
export const capEvidence = (evidence: Evidence): Evidence => {
  // A surrogate pair is one 4-byte character; a lone surrogate is written as U+FFFD, 3 bytes.
  const isHigh = (s: string, i: number) => {
    const u = s.charCodeAt(i);
    return u >= 0xd800 && u < 0xdc00;
  };
  const isLow = (s: string, i: number) => {
    const u = s.charCodeAt(i);
    return u >= 0xdc00 && u < 0xe000;
  };
  const pair = (s: string, i: number) => isHigh(s, i) && isLow(s, i + 1);
  const width = (s: string, i: number) => {
    const u = s.charCodeAt(i);
    return u < 0x80 ? 1 : u < 0x800 ? 2 : pair(s, i) ? 4 : 3;
  };
  const size = (s: string) => {
    let n = 0;
    for (let i = 0; i < s.length; i += pair(s, i) ? 2 : 1) n += width(s, i);
    return n;
  };

  let output = evidence.output;
  const cutOutput = size(output) > EVIDENCE_OUTPUT_MAX_BYTES;
  if (cutOutput) {
    // From the end, a whole character at a time.
    let i = output.length;
    for (let n = 0; i > 0; ) {
      const start = i >= 2 && pair(output, i - 2) ? i - 2 : i - 1;
      const w = width(output, start);
      if (n + w > EVIDENCE_OUTPUT_MAX_BYTES) break;
      n += w;
      i = start;
    }
    output = output.slice(i);
  }

  let patch = evidence.patch;
  const cutPatch = size(patch) > EVIDENCE_PATCH_MAX_BYTES;
  if (cutPatch) {
    let i = 0;
    for (let n = 0; i < patch.length; ) {
      const w = width(patch, i);
      if (n + w > EVIDENCE_PATCH_MAX_BYTES) break;
      n += w;
      i += pair(patch, i) ? 2 : 1;
    }
    const line = patch.lastIndexOf("\n", i - 1);
    patch = patch.slice(0, line >= 0 ? line + 1 : i);
  }

  if (!cutOutput && !cutPatch) return evidence;
  const before: ReadonlyArray<string> = Option.getOrElse(evidence.truncated, () => []);
  const truncated = (["output", "patch"] as const).filter(
    (what) => before.includes(what) || (what === "output" ? cutOutput : cutPatch),
  );
  return { ...evidence, output, patch, truncated: Option.some(truncated) };
};

export const Related = Schema.Struct({
  file: Schema.String,
  line: nullOr(U32),
  why: Schema.String,
  code: defaultArray(CodeLine),
});
export type Related = typeof Related.Type;

/** Another place a finding's bug is. */
export const Place = Schema.Struct({
  file: Schema.String,
  line: nullOr(U32),
  /** Its lines, from the PR's diff. */
  code: defaultArray(CodeLine),
});
export type Place = typeof Place.Type;

/** A place as `file:line`, or `file` without a line. */
const at = (file: string, line: Option.Option<number>): string =>
  Option.isSome(line) ? `${file}:${line.value}` : file;

/** Rust's `Display` for `Place`. */
export const displayPlace = (place: Place): string => at(place.file, place.line);

/**
 * How the next review says a finding the last held the PR for was settled. Only a person
 * dismisses one. Serialized as serde's `rename_all = "snake_case"`.
 */
export const Settled = Schema.Literals(["fixed", "wrong", "intended"]);
export type Settled = typeof Settled.Type;

/**
 * What became of a finding that asked for a change, as the blog post on Claude Code's review
 * sorts a comment by how its author took it.
 *
 * - `fixed`: the code changed to fix it.
 * - `wrong`: the finding was wrong, or did not apply: the author's reply held up in the code.
 * - `intended`: the code does what its author meant it to, and that holds up.
 * - `dismissed`: let go without a fix or a reply that held up: the author resolved its thread
 *   with no push, or a human called it fine.
 */
export const Outcome = Schema.Literals(["fixed", "wrong", "intended", "dismissed"]);
export type Outcome = typeof Outcome.Type;

/** Rust's `From<Settled> for Outcome`. */
export const outcomeOf = (settled: Settled): Outcome => {
  switch (settled) {
    case "fixed":
      return "fixed";
    case "wrong":
      return "wrong";
    case "intended":
      return "intended";
  }
};

/**
 * `settled_or_none`: one of the three words reads as itself; anything else the agent writes
 * there, any other string, `null`, a number, an object, reads as none. A stray value costs an
 * outcome, never the review. `None` leaves the key out.
 */
const settledOrNone = Schema.optionalKey(Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.Option(Settled),
    SchemaTransformation.transformOptional<Option.Option<Settled>, unknown>({
      decode: (written: Option.Option<unknown>) =>
        Option.some(
          Option.flatMap(written, (w) =>
            w === "fixed" || w === "wrong" || w === "intended"
              ? Option.some<Settled>(w)
              : Option.none(),
          ),
        ),
      encode: (settled: Option.Option<Option.Option<Settled>>) => Option.flatten(settled),
    }),
  ),
);

/** The fields of `Finding`, which `Judged` flattens into its own. */
const findingFields = {
  /** `f1`, `f2`, … in the review's order. */
  id: defaultString,
  /**
   * One the agent leaves out reads as `other`, as it does when it reports again a finding it
   * sent back: a missing kind costs the finding its bar, never the review.
   */
  kind: Kind.pipe(Schema.withDecodingDefaultKey(Effect.succeed("other" as const))),
  title: Schema.String,
  /**
   * The file and the line, on the PR's side, it is about. A finding about the whole PR has
   * neither.
   */
  file: nullOr(Schema.String),
  line: nullOr(U32),
  /** How sure the agent is that `lean` is right, in percent. */
  confidence: U8,
  lean: Lean,
  /** What it saw. */
  finding: Schema.String,
  /** Why it would not decide alone: what it could not tell from the code. Empty when sure. */
  unsure: defaultString,
  /** What it checked already, so a human need not. */
  checked: defaultArray(Schema.String),
  /** What would have let it decide alone. */
  would_clear: defaultString,
  /** The change it would ask the author for. */
  suggestion: defaultString,
  /**
   * What shows the change is needed: a command that fails on the PR's head. A `change` carries
   * one that MergeLoop ran and saw fail, or a security one a panel's votes, or it is only a note.
   */
  evidence: skipNone(Evidence),
  /**
   * The change needs a call the author cannot make from the PR: scope, product or design,
   * access or credentials, or a change outside the repo.
   */
  needs_human: defaultFalse,
  /**
   * What a panel of fresh agents made of it, each given only the finding and the code: for a
   * change that shows nothing MergeLoop ran, whether enough agree it holds.
   */
  verified: skipNone(Verification),
  /**
   * On a `fine` finding that reports again one the last review held the PR for: how it was
   * settled.
   */
  settled: settledOrNone,
  /** The lines it is about, from the PR's diff. */
  code: defaultArray(CodeLine),
  /** Other code it read to get here. */
  related: defaultArray(Related),
  /** The other places the same bug is, past `file` and `line`: a fix settles every one. */
  also_at: defaultArray(Place),
};

/** One thing the agent looked at, with what it decided and why. */
export const Finding = Schema.Struct(findingFields);
export type Finding = typeof Finding.Type;

// ---------------------------------------------------------------------------------------------
// A finding's places and route.

/**
 * Whether it is about `title`: as a later review raises the same finding again, however it is
 * cased or spaced at its ends. Case folds as `threadTitle` folds it, so two titles a thread
 * cannot tell apart are one finding. (The Rust folded ASCII only: `Über` was not `über`.)
 */
export const titled = (finding: Finding, title: string): boolean =>
  trim(finding.title).toLowerCase() === trim(title).toLowerCase();

/** Whether `other` raises the same finding. */
export const sameAs = (finding: Finding, other: Finding): boolean => titled(finding, other.title);

type Location = readonly [file: string, line: Option.Option<number>];

/** Every place its bug is, as a file and maybe a line: its own, then the others it names. */
export const locations = (finding: Finding): Array<Location> => {
  const own: Array<Location> = Option.isSome(finding.file)
    ? [[finding.file.value, finding.line]]
    : [];
  return [...own, ...finding.also_at.map((p): Location => [p.file, p.line])];
};

/** Every place its bug is, as `file:line` or `file`: its own, then the others it names. */
export const places = (finding: Finding): Array<string> =>
  locations(finding).map(([file, line]) => at(file, line));

const ranFailing = (finding: Finding): boolean =>
  Option.isSome(finding.evidence) && finding.evidence.value.failed;

/**
 * Whether it shows the change is needed: MergeLoop ran its evidence on the PR's head and it
 * failed, or enough of a panel of fresh agents agree that it holds. Only a finding that
 * `wantsVotes` keeps a panel's votes: where they come in, the rest are dropped.
 */
export const showsTheChange = (finding: Finding): boolean =>
  ranFailing(finding) || (Option.isSome(finding.verified) && upheld(finding.verified.value));

/**
 * Whether its route waits on a panel's votes: a change for the author to make, with no evidence
 * MergeLoop saw fail, of a kind `depth` votes on.
 */
export const wantsVotes = (finding: Finding, depth: Depth): boolean =>
  votesOn(depth, finding.kind) &&
  finding.lean === "change" &&
  !finding.needs_human &&
  !ranFailing(finding);

/**
 * `ReviewSettings::route`: where a finding goes. A bug the PR did not bring holds nothing: it is
 * a note, whatever its kind. A human only for a kind that always asks, or a change the author
 * cannot make from the PR; a change the agent is sure enough of, that shows what it is about,
 * goes back to the author; the rest it clears, a change under the bar or one that shows nothing
 * as a note.
 */
export const route = (settings: ReviewSettings, finding: Finding): Route => {
  const bar = barOf(settings, finding.kind);
  if (finding.lean === "pre_existing") return "cleared";
  if (bar.kind === "always") return "human";
  switch (finding.lean) {
    case "fine":
      return "cleared";
    case "change":
      if (finding.needs_human) return "human";
      if (!showsTheChange(finding)) return "cleared";
      return sends(bar, finding.confidence) ? "author" : "cleared";
  }
};

// ---------------------------------------------------------------------------------------------
// The new-issue link of a pre-existing bug.

/**
 * The longest new-issue link a finding gives, in bytes: GitHub drops much longer ones, and a
 * review's summary holds one for each of up to 25 findings.
 */
export const ISSUE_URL_CHARS = 1_500;

/** `text` as a URL's query value: each UTF-8 byte but `A-Za-z0-9-._~` as `%XX`, upper case. */
const encode = (text: string): string =>
  utf8(text)
    .map((b) =>
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x2d ||
      b === 0x2e ||
      b === 0x5f ||
      b === 0x7e
        ? String.fromCharCode(b)
        : `%${b.toString(16).toUpperCase().padStart(2, "0")}`,
    )
    .join("");

/**
 * A link that opens a new issue on `repo` for a bug the PR did not bring, filled in from the
 * finding: `None` for any other finding. It fits `ISSUE_URL_CHARS` bytes, whatever the agent
 * wrote.
 */
export const issueUrl = (finding: Finding, repo: RepoName, pr: PrNumber): Option.Option<string> => {
  if (finding.lean !== "pre_existing") return Option.none();
  const link = (title: string, body: string) =>
    `https://github.com/${repo}/issues/new?title=${encode(title)}&body=${encode(body)}`;
  const found = `Found by MergeLoop's review of #${pr}, which did not bring it.`;
  const ps = places(finding);
  const where = ps.length === 0 ? "" : `\`${ps.join("`, `")}\`\n\n`;
  const full = link(finding.title, `${where}${finding.finding}\n\n${found}`);
  if (utf8(full).length <= ISSUE_URL_CHARS) return Option.some(full);
  // 80 characters of 4 bytes, each byte `%XX`, leave room for the rest.
  const title = [...finding.title].slice(0, 80).join("");
  return Option.some(link(title, found));
};

// ---------------------------------------------------------------------------------------------
// Merging several reviewers' findings.

/** How far apart two reviewers' lines may be and still be about the same issue. */
const SAME_PLACE_LINES = 3;

const samePlace = ([a, x]: Location, [b, y]: Location): boolean =>
  a === b &&
  Option.isSome(x) &&
  Option.isSome(y) &&
  Math.abs(x.value - y.value) <= SAME_PLACE_LINES;

const locationEquals = ([a, x]: Location, [b, y]: Location): boolean =>
  a === b && (Option.isSome(x) ? Option.isSome(y) && x.value === y.value : Option.isNone(y));

/** `keep`, with the places of `other` it does not already name added to its `also_at`. */
const takePlaces = (keep: Finding, other: Finding): Finding => {
  const kept = locations(keep);
  const added = locations(other)
    .filter((p) => !kept.some((q) => samePlace(p, q) || locationEquals(p, q)))
    .map(([file, line]): Place => ({ file, line, code: [] }));
  return { ...keep, also_at: [...keep.also_at, ...added] };
};

/**
 * Rust's `str::split(|c| !c.is_alphanumeric())`, empty words dropped, each `to_lowercase`d.
 * `is_alphanumeric` is Unicode `Alphabetic` or a number (`Nd`, `Nl`, `No`): so `é` and `²` are
 * in a word, and `_` is not, unlike JavaScript's `\w`.
 */
const titleWords = (title: string): Array<string> =>
  title
    .split(/[^\p{Alphabetic}\p{N}]/u)
    .filter((w) => w !== "")
    .map((w) => w.toLowerCase());

const optionEquals = <A>(x: Option.Option<A>, y: Option.Option<A>): boolean =>
  Option.isSome(x) ? Option.isSome(y) && x.value === y.value : Option.isNone(y);

const sameIssue = (a: Finding, b: Finding): boolean => {
  const near = () => locations(a).some((p) => locations(b).some((q) => samePlace(p, q)));
  const titledAlike = () => {
    if (!optionEquals(a.file, b.file)) return false;
    const x = titleWords(a.title);
    const y = titleWords(b.title);
    return x.length === y.length && x.every((w, i) => w === y[i]);
  };
  if (a.kind !== b.kind) return false;
  // A line counts only with its file: `locations` drops a line that has none. (The Rust looked
  // at the lines alone, so two findings with a line and no file were never the same issue.)
  const placed = (f: Finding) => Option.isSome(f.file) && Option.isSome(f.line);
  return placed(a) && placed(b) ? near() : near() || titledAlike();
};

/** How much a lean asks of anyone: a change, then a bug to file, then a note. */
const weight = (lean: Lean): number => {
  switch (lean) {
    case "change":
      return 2;
    case "pre_existing":
      return 1;
    case "fine":
      return 0;
  }
};

/** Whether `a` says more of an issue than `b`: by lean, then evidence, then confidence. */
const saysMore = (a: Finding, b: Finding): boolean => {
  const key = (f: Finding) => [weight(f.lean), Option.isSome(f.evidence) ? 1 : 0, f.confidence];
  const [ka, kb] = [key(a), key(b)];
  for (let i = 0; i < ka.length; i++) {
    const d = (ka[i] ?? 0) - (kb[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
};

/**
 * Several reviewers' findings, one for each issue, in the order first found: two of different
 * reviewers are of the same issue when they are of the same kind and about the same place, the
 * same file a few lines apart at any place either names, or, with no line, the same title. Of
 * those, the one that says most stands for both, and names every place either did: a change
 * over a note, evidence over none, then the surer. A reviewer's own findings are as many issues
 * as it says.
 */
export const mergeReviews = (reviews: ReadonlyArray<ReadonlyArray<Finding>>): Array<Finding> => {
  // Each issue: the finding that stands for it, and the reviewers who found it.
  const issues: Array<{ standing: Finding; found: Array<number> }> = [];
  reviews.forEach((review, by) => {
    for (const f of review) {
      const same = issues.find(
        (issue) => !issue.found.includes(by) && sameIssue(issue.standing, f),
      );
      if (same === undefined) {
        issues.push({ standing: f, found: [by] });
        continue;
      }
      same.found.push(by);
      same.standing = saysMore(f, same.standing)
        ? takePlaces(f, same.standing)
        : takePlaces(same.standing, f);
    }
  });
  return issues.map((issue) => issue.standing);
};

/**
 * At most `max` findings, in the order found: what a cap drops is the notes first, then the bugs
 * to file, never a change while a note is left.
 */
export const mostFirst = (findings: ReadonlyArray<Finding>, max: number): Array<Finding> => {
  // A stable sort, as Rust's `sort_by_key`: ties keep the order found.
  const order = findings
    .map((_, i) => i)
    .sort((i, j) => weight((findings[j] as Finding).lean) - weight((findings[i] as Finding).lean))
    .slice(0, max)
    .sort((i, j) => i - j);
  return order.map((i) => findings[i] as Finding);
};

// ---------------------------------------------------------------------------------------------
// What a review ran with, and the limit it reached.

/** Which of its limits a review's run reached before it answered: `time` or `turns`. */
export const Limit = Schema.Literals(["time", "turns"]);
export type Limit = typeof Limit.Type;

/**
 * What a review runs with: the agent, how hard it looks, and its time and turns. A run with the
 * same budget on the same PR reaches the same limit.
 */
export const Budget = Schema.Struct({
  /** Who runs the model: the same model name may run elsewhere, on another provider. */
  provider: Provider,
  model: Schema.String,
  effort: Schema.String,
  depth: Depth,
  /** Seconds. */
  timeout_secs: U64,
  /** The turns the job gives it: its base turns, and one for each file the PR changes. */
  max_turns: U32,
});
export type Budget = typeof Budget.Type;

/**
 * A review that reached `limit` on `budget`: running it again with that budget only reaches it
 * again, so a human reviews the PR instead.
 */
export const RanOut = Schema.Struct({
  limit: Limit,
  budget: Budget,
});
export type RanOut = typeof RanOut.Type;

/** Rust's `u64::div_ceil`, exact for any safe integer. */
const divCeil = (n: number, d: number): number => {
  const r = n % d;
  return (n - r) / d + (r === 0 ? 0 : 1);
};

/** Rust's `Display` for `RanOut`. */
export const displayRanOut = (ranOut: RanOut): string => {
  const { model, effort, depth, timeout_secs, max_turns } = ranOut.budget;
  const limit = ((): string => {
    switch (ranOut.limit) {
      case "time":
        return `ran out of its ${divCeil(timeout_secs, 60)} minutes`;
      case "turns":
        return `went over its ${max_turns} turns`;
    }
  })();
  return `the review ${limit}, by ${model} at ${effort} effort and ${depthAsStr(depth)} depth`;
};

// ---------------------------------------------------------------------------------------------
// MergeLoop's threads on a PR.

/**
 * Starts each of MergeLoop's threads on a PR, with its finding's title, so the next review, and
 * a human answering in the thread, find the finding. Each mark after the first is how MergeLoop
 * wrote it as Mergepatrol, on threads still open.
 */
export const FINDING_MARKS = ["<!-- mergeloop-finding: ", "<!-- mergepatrol-finding: "] as const;
/** Ends each of MergeLoop's replies in a thread, so a reply is not taken for a human's. */
export const REPLY_MARKS = ["<!-- mergeloop-reply -->", "<!-- mergepatrol-reply -->"] as const;
/**
 * In MergeLoop's own answers on a PR, as the dashboard posts them, so their deliveries are not
 * read as a human's: the Rust's `ANSWERED_MARKS` and `LINE_MARKS`, each after the first as
 * MergeLoop wrote it as Mergepatrol.
 */
export const ANSWERED_MARKS = ["mergeloop:answered", "Answered Mergepatrol's review."] as const;
export const LINE_MARKS = ["mergeloop:line-answer", "<sub>On Mergepatrol's review:"] as const;

/** The most characters (Unicode scalar values) a comment shows of a finding's title. */
export const TITLE_CHARS = 300;

/**
 * `text`, at most `max` characters of it, counted as Rust's `char`s (code points, not UTF-16
 * units): one cut short ends in `…`, and nothing fits in 0. (The Rust underflowed at 0.)
 */
export const clip = (text: string, max: number): string => {
  const chars = [...text];
  if (chars.length <= max) return text;
  return max <= 0 ? "" : `${chars.slice(0, max - 1).join("")}…`;
};

/**
 * A finding's title as threads match it: as bounded as the comment that carries it, and with
 * every run of dashes down to one, so it cannot hold the `-->` that ends that comment. (The Rust
 * replaced pairs once: `--->` became `-->`, and the title read back from the thread stopped there.)
 */
export const threadTitle = (title: string): string =>
  clip(trim(title).toLowerCase().replace(/-{2,}/g, "-"), TITLE_CHARS);

/**
 * The title of the finding a thread of MergeLoop's is about, from the comment that starts it:
 * after the last mark of `FINDING_MARKS` it holds, of either kind, up to ` -->`. The comment ends
 * in its own mark; one earlier is text the comment quotes, from the PR or the agent.
 *
 * Unlike the Rust, on purpose: the Rust read the first mark, so a comment quoting another
 * finding's mark was taken for that finding's thread.
 */
export const findingTitle = (firstComment: string): Option.Option<string> => {
  let at = -1;
  let found = "";
  for (const mark of FINDING_MARKS) {
    const i = firstComment.lastIndexOf(mark);
    if (i > at) {
      at = i;
      found = mark;
    }
  }
  if (at < 0) return Option.none();
  const rest = firstComment.slice(at + found.length);
  const end = rest.indexOf(" -->");
  return end < 0 ? Option.none() : Option.some(rest.slice(0, end));
};

// ---------------------------------------------------------------------------------------------
// Answers, and the findings a review keeps.

/** A human's answer about one finding. Serialized as serde's `tag = "call"`. */
export type Answer = { readonly call: "fine" } | { readonly call: "change"; readonly note: string };

export const Answer: Schema.Codec<Answer> = Schema.Union([
  Schema.Struct({ call: Schema.Literal("fine") }),
  Schema.Struct({ call: Schema.Literal("change"), note: Schema.String }),
]);

/** Answers by finding id: Rust's `BTreeMap<String, Answer>`. */
export type Answers = ReadonlyMap<string, Answer>;

/**
 * A finding a human answered on an earlier head of the PR. The next review does not ask about
 * it again unless its lines changed.
 */
export const Answered = Schema.Struct({
  finding: Finding,
  answer: Answer,
  by: Schema.String,
});
export type Answered = typeof Answered.Type;

/**
 * A finding the last review sent back to the author, as the next review sees it: with what the
 * author said in its thread, and whether they resolved it.
 */
export const SentBack = Schema.Struct({
  finding: Finding,
  /** The author's last reply in its thread. Empty when there is none. */
  reply: defaultString,
  resolved: defaultFalse,
});
export type SentBack = typeof SentBack.Type;

const judgedFields = {
  asked: Schema.Boolean,
  /** Sent back to the author, and not yet withdrawn: the PR waits for a push that fixes it. */
  sent_back: defaultFalse,
  /** The agent withdrew it after the author's reply. */
  withdrawn: defaultFalse,
  /** It has a review thread on the PR, which its author resolves once it is fixed or answered. */
  threaded: defaultFalse,
  bar: BarSchema,
  /** What became of it, once that is known: of a change sent back or asked of a human. */
  outcome: skipNone(Outcome),
};

/** Serde's `#[serde(flatten)] finding`: the finding's fields, then the judgement's. */
const JudgedFlat = Schema.Struct({ ...findingFields, ...judgedFields });

const JudgedNested = Schema.Struct({
  finding: Schema.toType(Finding),
  asked: Schema.Boolean,
  sent_back: Schema.Boolean,
  withdrawn: Schema.Boolean,
  threaded: Schema.Boolean,
  bar: Schema.toType(BarSchema),
  outcome: Schema.Option(Outcome),
});

/**
 * A finding as the review keeps it: whether the agent asks a human about it or sent it back to
 * the author, and the bar it was held to. On the wire, the finding's fields are the judgement's
 * own (serde's `flatten`).
 */
export const Judged = JudgedFlat.pipe(
  Schema.decodeTo(JudgedNested, {
    decode: SchemaGetter.transform((flat: typeof JudgedFlat.Type): typeof JudgedNested.Type => {
      const { asked, sent_back, withdrawn, threaded, bar, outcome, ...finding } = flat;
      return { finding, asked, sent_back, withdrawn, threaded, bar, outcome };
    }),
    encode: SchemaGetter.transform((j: typeof JudgedNested.Type): typeof JudgedFlat.Type => ({
      ...j.finding,
      asked: j.asked,
      sent_back: j.sent_back,
      withdrawn: j.withdrawn,
      threaded: j.threaded,
      bar: j.bar,
      outcome: j.outcome,
    })),
  }),
);
export type Judged = typeof Judged.Type;

/** `Judged::settle`: records what became of it. The first word on it stands. */
export const settle = (judged: Judged, outcome: Outcome): Judged =>
  Option.isSome(judged.outcome) ? judged : { ...judged, outcome: Option.some(outcome) };

/**
 * Whether it held the PR for a change, unsettled: sent back, a change asked of a human who has
 * not called it fine, or a change a human asked for.
 */
const open = (judged: Judged, answers: Answers): boolean => {
  const answer = answers.get(judged.finding.id);
  const askedChange = judged.asked && judged.finding.lean === "change" && answer?.call !== "fine";
  return (
    Option.isNone(judged.outcome) && (judged.sent_back || askedChange || answer?.call === "change")
  );
};

/**
 * What the next head's review says of the last review's open findings, by id: one it reports
 * `fine` again, by the same title, was settled as it says, or fixed if it does not say. One
 * reported again as a change, or not at all, stays open.
 */
export const settledBy = (
  last: ReadonlyArray<Judged>,
  answers: Answers,
  now: ReadonlyArray<Finding>,
): Array<readonly [string, Outcome]> =>
  last
    .filter((j) => open(j, answers))
    .flatMap((j): Array<readonly [string, Outcome]> => {
      const again = now.find((f) => sameAs(f, j.finding));
      if (again === undefined || again.lean !== "fine") return [];
      const settled = Option.getOrElse(again.settled, (): Settled => "fixed");
      return [[j.finding.id, outcomeOf(settled)]];
    });

/**
 * The outcomes `after` gives that `before` had not, by title: what an edit of a review's
 * findings settled. Pairs them by position, up to the shorter.
 */
export const newlySettled = (
  before: ReadonlyArray<Judged>,
  after: ReadonlyArray<Judged>,
): Array<readonly [string, Outcome]> => {
  const out: Array<readonly [string, Outcome]> = [];
  for (let i = 0; i < Math.min(before.length, after.length); i++) {
    const a = after[i] as Judged;
    const b = before[i] as Judged;
    if (Option.isNone(b.outcome) && Option.isSome(a.outcome)) {
      out.push([a.finding.title, a.outcome.value]);
    }
  }
  return out;
};

/**
 * An earlier review's findings, given what a later review of the PR settled, by title: an open
 * one raised again there was settled with it. Returns the findings, and whether any changed.
 */
export const carryBack = (
  findings: ReadonlyArray<Judged>,
  answers: Answers,
  settled: ReadonlyArray<readonly [string, Outcome]>,
): readonly [findings: Array<Judged>, changed: boolean] => {
  let changed = false;
  const out = findings.map((j) => {
    if (!open(j, answers)) return j;
    const match = settled.find(([t]) => titled(j.finding, t));
    if (match === undefined) return j;
    changed = true;
    return settle(j, match[1]);
  });
  return [out, changed];
};

/** What a human's answers settle: a change they called fine is dismissed. */
export const settleAnswers = (findings: ReadonlyArray<Judged>, answers: Answers): Array<Judged> =>
  findings.map((j) =>
    j.finding.lean === "change" && answers.get(j.finding.id)?.call === "fine"
      ? settle(j, "dismissed")
      : j,
  );

/** The author resolved every thread with no push: what is still sent back was dismissed. */
export const dismissSentBack = (findings: ReadonlyArray<Judged>): Array<Judged> =>
  findings.map((j) => (j.sent_back ? settle(j, "dismissed") : j));

/** `ReviewSettings::judge`: each finding, with where it goes. */
export const judge = (settings: ReviewSettings, findings: ReadonlyArray<Finding>): Array<Judged> =>
  findings.map((finding): Judged => {
    const r = route(settings, finding);
    return {
      finding,
      asked: r === "human",
      sent_back: r === "author",
      withdrawn: false,
      threaded: false,
      bar: barOf(settings, finding.kind),
      outcome: Option.none(),
    };
  });

/**
 * How a review ends: failed when the agent could not review; else a human is asked when anything
 * goes to one; else it waits for the author's push while anything is sent back; else it is
 * approved.
 */
export const reviewStatus = (findings: ReadonlyArray<Judged>, failed: boolean): ReviewStatus => {
  if (failed) return "failed";
  if (findings.some((f) => f.asked)) return "asks";
  if (findings.some((f) => f.sent_back)) return "changes";
  return "approved";
};

// ---------------------------------------------------------------------------------------------
// Questions about a review.

/**
 * A question to the agent about a finding, and its answer once it has one: a human's, or the
 * author's reply to a finding sent back to them.
 */
export const Question = Schema.Struct({
  /** `q1`, `q2`, … in the order asked. */
  id: Schema.String,
  /** The finding's id. */
  finding: Schema.String,
  question: Schema.String,
  by: Schema.String,
  answer: skipNone(Schema.String),
  /** Why the agent could not answer. */
  error: skipNone(Schema.String),
});
export type Question = typeof Question.Type;

/** Waiting for the agent. */
export const pending = (q: Question): boolean => Option.isNone(q.answer) && Option.isNone(q.error);
