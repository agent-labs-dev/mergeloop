// The review's summary on GitHub, word for word as the Rust's `review_body`
// (`crates/mergepatrol/src/review.rs`) writes it: what it sent back to the author and asks a
// human, each in a thread on its line, what it cleared, and the bugs it found that the PR did
// not bring; or why it did not review the PR. `texts.rust.jsonl` holds what the Rust writes of
// each case of `texts.inputs.jsonl`, which this matches byte for byte.
import { type PrNumber, type RepoName, Review } from "@mergeloop/core";
import * as Option from "effect/Option";
import { TEXT_CHARS } from "./ThreadText.ts";

/** What a review ended with, as the summary reads it: the Rust's `ReviewDone`. */
export interface Done {
  readonly error: Option.Option<string>;
  /** The agent does not review this PR at all: `error` says why. */
  readonly refused: boolean;
  /** The run reached its time or turns: `error` says how. */
  readonly ranOut: Option.Option<Review.RanOut>;
  readonly summary: string;
  readonly findings: ReadonlyArray<Review.Judged>;
  /** Whom it asks, by login: users, and teams as `org/team`. */
  readonly asked: ReadonlyArray<string>;
}

/** Why a change the review cleared is only a note. Empty for one it found fine. */
export const clearedNote = (f: Review.Finding): string => {
  if (f.lean !== "change") return "";
  if (Review.showsTheChange(f)) return ", a note under the bar";
  if (Option.isSome(f.verified)) {
    const v = f.verified.value;
    return `, a note: ${Review.holds(v)} of ${v.votes.length} fresh agents said it holds, and ${v.needed} had to`;
  }
  return ", a note: nothing showed the change was needed";
};

/**
 * Whether the agent answers a person who mentions the App in a thread: not yet, as nothing in
 * this deployment starts such an answer. Unlike the Rust, on purpose, which did: no text offers
 * it until it does, when this is all that changes.
 */
export const AGENT_ANSWERS = false;

/** `sentence`, the offer of a question to the agent, where the agent answers one; else nothing. */
export const askTheAgent = (sentence: string): string => (AGENT_ANSWERS ? ` ${sentence}` : "");

/** Where its findings are: each in a thread, or some in the review itself (`below`). */
const placed = (below: boolean) =>
  below
    ? "each in a thread on its line, or below where it is about the whole PR, as this PR has no file to start a thread on"
    : "each in a thread on its line";

/** Who it asks about how many findings, and how they answer, in the threads. */
export const asksSection = (
  asks: number,
  asked: ReadonlyArray<string>,
  mention: string,
  below = false,
): string => {
  const who =
    asked.length === 0 ? "Anyone who may approve this PR" : asked.map((l) => `@${l}`).join(", ");
  return `\n\nIt asks a human about ${asks}, ${placed(below)}. ${who}: answer each in its thread. Resolve it if it's fine as it is, or reply with the change it needs, which goes to the author. Approving the PR answers them all as fine, and requesting changes sends them all to the author.${askTheAgent(`To have the agent look again first, reply in the thread with ${mention} and your question.`)} The PR keeps its place in the queue meanwhile.`;
};

/** What it cleared, folded away, each with why when it leaned to a change. Nothing when none. */
export const clearedSection = (cleared: ReadonlyArray<Review.Judged>): string => {
  if (cleared.length === 0) return "";
  const items = cleared
    .map(
      (f) =>
        `\n- ${Review.clip(f.finding.title, Review.TITLE_CHARS)} (${f.finding.confidence}%${clearedNote(f.finding)})`,
    )
    .join("");
  return `\n\n<details><summary>What it cleared</summary>\n${items}\n\n</details>`;
};

/** The bugs it found that the PR did not bring, each with its link to file it. Nothing when none. */
export const notedSection = (noted: ReadonlyArray<readonly [Review.Judged, string]>): string => {
  if (noted.length === 0) return "";
  const items = noted
    .map(
      ([f, issue]) =>
        `\n- ${Review.clip(f.finding.title, Review.TITLE_CHARS)} · [file an issue](${issue})`,
    )
    .join("");
  return `\n\n**Already there before this PR**: bugs in code it did not bring. They are not this PR's to fix, and hold nothing.\n${items}`;
};

/**
 * The review's summary: `mention` calls the App into a thread. Bounded, whatever the agent
 * wrote. `below`: a finding about the whole PR goes in the review itself, after the summary,
 * where the PR has no file to start its thread on; the Rust's text has no such case.
 */
export const reviewBody = (
  mention: string,
  repo: RepoName,
  number: PrNumber,
  done: Done,
  below = false,
): string => {
  let body = "**MergeLoop's review**";
  if (Option.isSome(done.error) && done.refused)
    return `${body}\n\nThe agent does not review this PR: ${Review.clip(done.error.value, TEXT_CHARS)}\n\nA human reviews it instead: approve it, or request changes, here on GitHub.`;
  if (Option.isSome(done.error)) {
    const next = Option.isSome(done.ranOut)
      ? "A retry on the same budget fails the same way, so a human reviews it instead"
      : "Its author can retry the review with `mergeloop call retry_agent_review`, signed in as themselves (`mergeloop login`, or `MERGELOOP_TOKEN=$(gh auth token)`), or a human reviews it instead";
    return `${body}\n\nThe agent could not review this PR: ${Review.clip(done.error.value, TEXT_CHARS)}\n\n${next}: approve it, or request changes, here on GitHub.`;
  }
  if (done.summary !== "") body += `\n\n${Review.clip(done.summary, TEXT_CHARS)}`;
  const sent = done.findings.filter((f) => f.sent_back).length;
  const asks = done.findings.filter((f) => f.asked).length;
  // Of the rest, a bug the PR did not bring is one to file; the others it cleared.
  const noted: Array<readonly [Review.Judged, string]> = [];
  const cleared: Array<Review.Judged> = [];
  for (const f of done.findings.filter((f) => !f.asked && !f.sent_back)) {
    const issue = Review.issueUrl(f.finding, repo, number);
    if (Option.isSome(issue)) noted.push([f, issue.value]);
    else cleared.push(f);
  }
  if (sent > 0)
    body += `\n\nIt sent ${sent} back to the author, ${placed(below)}. For each, fix it and push, or reply with why it doesn't apply, then resolve the thread.${askTheAgent(`To have the agent look again before you push, reply in the thread with ${mention} and why.`)}${below ? " One below holds the PR until a push fixes it, or a person answers the review." : ""} Once every thread is resolved, the PR goes on to the merge queue with no human approval.`;
  if (asks > 0) body += asksSection(asks, done.asked, mention, below);
  return body + clearedSection(cleared) + notedSection(noted);
};
