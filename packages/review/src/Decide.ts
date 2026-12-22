// What a review's run decides, pure, as the Rust's `crates/mergepatrol/src/review.rs` decides it:
// whether the agent reviews the PR at all (`refused`), the budget it runs on and whether an
// earlier head's run on that budget already reached its limit (`carried`), the three rounds an
// author gets before a human steps in (`rounds_spent`), what the run's findings come to
// (`judge`), whom it asks (`askees`), how the PR's activity says it ended (`ended`), and what of
// GitHub's threads its post clears and dismisses.
//
// Where the owner has yet to choose, this does what the Rust does, behind one name:
// - the review's time: `REVIEW_TIME_SECS`;
// - what counts as one of the author's rounds: `countsAsRound`;
// - what counts as the same budget, which a limit carries to: `sameBudget`.
//
// Unlike the Rust, on purpose: a review that did not judge the PR (it failed, was refused, or ran
// out of its budget) clears none of MergeLoop's threads and dismisses no request for changes
// (`clears`, `dismisses`). The Rust held nothing then, so it took every open thread for fixed,
// said so, resolved it, and dismissed what the last review asked for.

import { type Provider, Review, type ReviewSettings, type ReviewStatus } from "@mergeloop/core";
import { CodeOwners } from "@mergeloop/github";
import type { ReviewRecord } from "@mergeloop/store";
import * as Option from "effect/Option";

/** The most files a PR may change for the agent to review it. */
export const FILES_MAX = 150;

/** The rounds an author gets of findings sent back to them before a human decides. */
export const ROUNDS = 3;

/** How long a review's run may take, in seconds: the Rust's `RESOLVER_TIMEOUT`. Owner's to set. */
export const REVIEW_TIME_SECS = 15 * 60;

/** Base turns for a review, plus turns per changed file: the Rust's `REVIEW_BASE_TURNS` and `REVIEW_TURNS_PER_FILE`. */
export const REVIEW_BASE_TURNS = 250;
export const REVIEW_TURNS_PER_FILE = 3;

/** Why the agent does not review a PR, of whose files it reads `changed`, if it does not. */
export const refused = (fork: boolean, changed: number): Option.Option<string> => {
  // A fork's code is not trusted: no agent reads it, as none rebases or fixes it.
  if (fork) return Option.some("The agent does not review PRs from forks.");
  if (changed > FILES_MAX)
    return Option.some(
      `The PR changes ${changed} files, more than the agent reviews (${FILES_MAX}): split it into smaller PRs, or have a person review it.`,
    );
  return Option.none();
};

/** The budget a review of `files` changed files runs on, with this agent. */
export const budgetOf = (
  agent: {
    readonly provider: Provider.Provider;
    readonly model: string;
    readonly effort: string;
    readonly depth: ReviewSettings.Depth;
  },
  files: number,
): Review.Budget => ({
  ...agent,
  timeout_secs: REVIEW_TIME_SECS,
  max_turns: REVIEW_BASE_TURNS + files * REVIEW_TURNS_PER_FILE,
});

/**
 * Whether two runs are on the same budget, which a run's limit carries to: owner's to set, with
 * `REVIEW_TIME_SECS` and `countsAsRound`.
 */
export const sameBudget = (a: Review.Budget, b: Review.Budget): boolean =>
  a.provider === b.provider &&
  a.model === b.model &&
  a.effort === b.effort &&
  a.depth === b.depth &&
  a.timeout_secs === b.timeout_secs &&
  a.max_turns === b.max_turns;

/** A run that reached a limit of its budget: how, and why the job said. */
export interface Spent {
  readonly ranOut: Review.RanOut;
  readonly why: string;
}

/** What a run that reached `ranOut`'s limit says, after the job's reason. */
export const reached = (ranOut: Review.RanOut, why: string): Spent => ({
  ranOut,
  why: `${Review.displayRanOut(ranOut)}: ${why}`,
});

/** An earlier review, as these decisions read it. */
export type Earlier = Pick<
  ReviewRecord,
  "headSha" | "ranOut" | "answeredBy" | "findings" | "answers"
>;

/**
 * What the newest earlier review reached, when it reached a limit on `budget`: this head runs on
 * the same budget, so it fails as that one did, without running. `earlier` newest first.
 */
export const carried = (
  earlier: ReadonlyArray<Earlier>,
  budget: Review.Budget,
): Option.Option<Spent> => {
  const last = earlier[0];
  if (last === undefined || Option.isNone(last.ranOut)) return Option.none();
  const ranOut = last.ranOut.value;
  if (!sameBudget(ranOut.budget, budget)) return Option.none();
  return Option.some({
    ranOut,
    why: `${Review.displayRanOut(ranOut)}, on ${[...last.headSha].slice(0, 12).join("")}; this head runs on the same budget`,
  });
};

/** Whether an earlier review was one of the author's rounds: it sent them findings, and no human answered it. */
export const countsAsRound = (e: Earlier): boolean =>
  Option.isNone(e.answeredBy) && e.findings.some((f) => f.sent_back);

/** Whether the author has had their rounds: each of the last `ROUNDS` reviews was one. */
export const roundsSpent = (earlier: ReadonlyArray<Earlier>): boolean => {
  const rounds = earlier.slice(0, ROUNDS);
  return rounds.length === ROUNDS && rounds.every(countsAsRound);
};

/** What the last review sent back to the author, and the head it was of. */
export const sentBackBefore = (
  earlier: ReadonlyArray<Earlier>,
): Option.Option<{ readonly head: string; readonly findings: ReadonlyArray<Review.Finding> }> => {
  const last = earlier[0];
  if (last === undefined) return Option.none();
  const findings = last.findings.filter((j) => j.sent_back).map((j) => j.finding);
  return findings.length === 0 ? Option.none() : Option.some({ head: last.headSha, findings });
};

/** What humans answered on the PR's last answered review, of an earlier head. */
export const answeredBefore = (earlier: ReadonlyArray<Earlier>): Array<Review.Answered> => {
  const last = earlier.find((e) => e.answers.size > 0);
  if (last === undefined) return [];
  const by = Option.getOrElse(last.answeredBy, () => "");
  return last.findings.flatMap((j) => {
    const answer = last.answers.get(j.finding.id);
    return answer === undefined ? [] : [{ finding: j.finding, answer, by }];
  });
};

/** What a review's run ended with: what it found, or why the agent did not review. */
export type Output =
  | {
      readonly kind: "reviewed";
      readonly summary: string;
      readonly findings: ReadonlyArray<Review.Finding>;
    }
  | {
      readonly kind: "unreviewed";
      readonly why: string;
      readonly ranOut: Option.Option<Review.RanOut>;
    };

/** What a run comes to, before whom it asks. */
export interface Judgement {
  readonly status: ReviewStatus.ReviewStatus;
  readonly error: Option.Option<string>;
  readonly ranOut: Option.Option<Review.RanOut>;
  readonly summary: string;
  readonly findings: ReadonlyArray<Review.Judged>;
}

/**
 * The run's findings against the repo's bars: sent back, asked of a human, or cleared. Once the
 * author has had their rounds, what would go back to them goes to a human instead.
 */
export const judge = (
  bars: ReviewSettings.ReviewSettings,
  output: Output,
  earlier: ReadonlyArray<Earlier>,
): Judgement => {
  const reviewed = output.kind === "reviewed";
  let findings = reviewed ? Review.judge(bars, output.findings) : [];
  if (findings.some((f) => f.sent_back) && roundsSpent(earlier))
    findings = findings.map((f) => (f.sent_back ? { ...f, sent_back: false, asked: true } : f));
  const error = reviewed ? Option.none<string>() : Option.some(output.why);
  return {
    status: Review.reviewStatus(findings, Option.isSome(error)),
    error,
    ranOut: reviewed ? Option.none() : output.ranOut,
    summary: reviewed ? output.summary : "",
    findings,
  };
};

/**
 * The code owners of the files the asks are about, at every place: users, and teams as
 * `org/team`; never an email address.
 */
export const ownersOf = (
  owners: CodeOwners.CodeOwners,
  findings: ReadonlyArray<Review.Judged>,
): Array<string> =>
  findings
    .filter((f) => f.asked)
    .flatMap((f) => Review.locations(f.finding).map(([file]) => file))
    .flatMap((file) => CodeOwners.owners(owners, file))
    .flatMap((o) => (o.startsWith("@") ? [o.slice(1)] : []));

/**
 * Whom the agent asks: the code owners of what it asks about, else the reviewers the PR already
 * asked. Never its author, and each once, whatever the case. Empty: anyone who may approve it.
 */
export const askees = (o: {
  readonly codeOwners: Option.Option<CodeOwners.CodeOwners>;
  readonly requested: ReadonlyArray<string>;
  readonly author: Option.Option<string>;
  readonly findings: ReadonlyArray<Review.Judged>;
}): Array<string> => {
  const author = Option.map(o.author, (a) => a.toLowerCase());
  let logins = Option.match(o.codeOwners, {
    onNone: () => [] as Array<string>,
    onSome: (owners) => ownersOf(owners, o.findings),
  });
  if (logins.length === 0) logins = [...o.requested];
  const seen = new Set<string>();
  return logins.filter((l) => {
    const lower = l.toLowerCase();
    if (Option.contains(author, lower) || seen.has(lower)) return false;
    seen.add(lower);
    return true;
  });
};

/**
 * A review given up on, as its line says it: whether its run had finished, what held it (GitHub's
 * rate limits, or GitHub not read), for how many hours, and the last failure where there is one;
 * where its own reason for not running is known (`reason`, trimmed; empty is none), that first,
 * ending in a stop of its own or a full stop. What is known, and no more.
 */
export const heldLine = (o: {
  readonly ran: boolean;
  readonly by: "limits" | "budget" | "reads";
  readonly hours: number;
  readonly last?: string;
  readonly reason?: string;
}): string => {
  const reason = o.reason?.trim() || undefined;
  return `${reason === undefined ? "" : `${/[.!?…]$/.test(reason) ? reason : `${reason}.`} `}${
    o.ran
      ? "The run finished, but its review could not be concluded"
      : reason === undefined
        ? "The automatic review could not start"
        : "Its review could not be concluded"
  }: ${
    o.by === "limits"
      ? `GitHub's rate limits held it for ${o.hours} hours.`
      : o.by === "budget"
        ? `MergeLoop's own request budget for one wake held it for ${o.hours} hours.`
        : `GitHub could not be read for ${o.hours} hours.`
  }${o.last === undefined ? "" : ` The last failure: ${o.last}`}`;
};

/** How the review ended, as the PR's activity says it: its kind, and its message. */
export const ended = (
  done: Pick<Judgement, "error" | "findings">,
  status: ReviewStatus.ReviewStatus,
): readonly [string, string] => {
  const all = done.findings.length;
  const count = (of: (f: Review.Judged) => boolean) => done.findings.filter(of).length;
  if (Option.isSome(done.error)) return ["review-failed", done.error.value];
  switch (status) {
    case "approved":
      return ["review-approved", `cleared ${all} things alone`];
    case "changes":
      return [
        "review-sent-back",
        `sent ${count((f) => f.sent_back)} of ${all} things back to the author`,
      ];
    default:
      return ["review-asks", `asks a human about ${count((f) => f.asked)} of ${all} things`];
  }
};

/** A review thread, as much of it as the post's decisions read: GitHub's `ReviewThread` is one. */
export interface Thread {
  readonly resolved: boolean;
  /** Its first comment, which holds the finding's mark. */
  readonly body: string;
}

/**
 * A review as its post plans it. One a person answered as approved is settled by that answer: it
 * posts as an approval with nothing found, whatever its findings still say was asked or sent back,
 * and whether or not the agent could review the PR. The Rust posts nothing for an answer.
 */
export const asPosted = <
  R extends Pick<Judgement, "error" | "findings"> & {
    readonly status: string;
    readonly answeredBy: Option.Option<string>;
  },
>(
  r: R,
): R =>
  Option.isSome(r.answeredBy) && r.status === "approved"
    ? { ...r, findings: [], error: Option.none() }
    : r;

/** The findings that hold the PR, each in a thread: sent back, or asked of a human. */
export const held = (findings: ReadonlyArray<Review.Judged>): Array<Review.Judged> =>
  findings.filter((f) => f.sent_back || f.asked);

/**
 * The open threads of MergeLoop's whose finding no longer holds: the review found it fixed, or
 * took the author's answer. Each is cleared and resolved. None when the review did not judge.
 */
export const clears = <T extends Thread>(
  done: Pick<Judgement, "error" | "findings">,
  threads: ReadonlyArray<T>,
): Array<T> => {
  if (Option.isSome(done.error)) return [];
  const holds = held(done.findings).map((f) => Review.threadTitle(f.finding.title));
  return threads.filter((t) => {
    if (t.resolved) return false;
    const title = Review.findingTitle(t.body);
    return Option.isSome(title) && !holds.includes(title.value);
  });
};

/**
 * Whether the post dismisses MergeLoop's earlier request for changes: nothing it asks for holds
 * any more. Never when the review did not judge.
 */
export const dismisses = (done: Pick<Judgement, "error" | "findings">): boolean =>
  Option.isNone(done.error) && !done.findings.some((f) => f.sent_back);
