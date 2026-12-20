// A person's word on a PR, as a delivery brings it: `reply` in `crates/web/src/pr_reply.rs`. A
// review that approves the PR or asks for changes, of the commit it reviewed; a reply in a review
// thread, or a thread resolved or unresolved, whose threads say what; and a comment on the PR, or
// a review that says something and neither approves nor asks for changes. A bot's word is no
// reply, nor is one of MergeLoop's own, which carries a mark.
//
// A dismissed review is no reply, as in the Rust: it changes the PR, which its row marks.

import type { PrNumber } from "@mergeloop/core";
import { Review, Str } from "@mergeloop/core";
import { type Slot, str, u64 } from "./json.ts";
import type { Payload } from "./payload.ts";

/** The most characters of a request's note kept: the rest of a long one is cut. */
export const MAX_NOTE_CHARS = 4_000;

export type Reply = {
  readonly pr: PrNumber;
  /** Who said it, by GitHub login. */
  readonly by: string;
} & (
  | { readonly kind: "approved"; readonly commit: string }
  | { readonly kind: "changes_requested"; readonly commit: string; readonly note: string }
  /** A thread replied in, resolved or unresolved: the PR's threads say what. */
  | { readonly kind: "thread" }
  | { readonly kind: "said" }
);

/** A body as the Rust reads one: none is empty; one past its cap is no body at all. */
const bodyOf = (slot: Slot): string | undefined => (slot === null ? "" : str(slot));

/** Each mark MergeLoop's own words carry. */
const MARKS: ReadonlyArray<string> = [
  ...Review.ANSWERED_MARKS,
  ...Review.LINE_MARKS,
  ...Review.REPLY_MARKS,
];

/** `note` cut to `MAX_NOTE_CHARS` characters, never inside one. */
const noteOf = (body: string): string => [...Str.trim(body)].slice(0, MAX_NOTE_CHARS).join("");

/** The person's word `event` brings, by `payload`, if it brings one. */
export const replyOf = (event: string | undefined, p: Payload): Reply | undefined => {
  const action = str(p.action);
  let said: {
    readonly pr: Slot;
    readonly login: Slot;
    readonly type: Slot;
    readonly body: string | undefined;
  };
  let kind: Reply["kind"];
  let commit: string | undefined;
  if (event === "pull_request_review" && action === "submitted") {
    const body = bodyOf(p.reviewBody);
    said = { pr: p.prNumber, login: p.reviewLogin, type: p.reviewUserType, body };
    const state = str(p.reviewState);
    commit = str(p.reviewCommit);
    if (state === "approved") kind = "approved";
    else if (state === "changes_requested") kind = "changes_requested";
    // A review of replies in threads only: each reply's own delivery reads it.
    else if (body === undefined || Str.trim(body) === "") return undefined;
    else kind = "said";
    if (kind !== "said" && commit === undefined) return undefined;
  } else if (event === "pull_request_review_comment" && action === "created") {
    const body = bodyOf(p.commentBody);
    said = { pr: p.prNumber, login: p.commentLogin, type: p.commentUserType, body };
    kind = "thread";
  } else if (
    event === "pull_request_review_thread" &&
    (action === "resolved" || action === "unresolved")
  ) {
    said = { pr: p.prNumber, login: p.senderLogin, type: p.senderType, body: "" };
    kind = "thread";
  } else if (event === "issue_comment" && action === "created" && p.issuePr !== null) {
    const body = bodyOf(p.commentBody);
    said = { pr: p.issueNumber, login: p.commentLogin, type: p.commentUserType, body };
    kind = "said";
  } else return undefined;
  if (str(said.type) === "Bot") return undefined;
  const body = said.body;
  if (body === undefined || MARKS.some((m) => body.includes(m))) return undefined;
  const pr = u64(said.pr);
  const by = str(said.login);
  if (pr === undefined || pr === 0 || by === undefined || by === "") return undefined;
  const number = pr as PrNumber;
  switch (kind) {
    case "approved":
      return { pr: number, by, kind, commit: commit as string };
    case "changes_requested":
      return { pr: number, by, kind, commit: commit as string, note: noteOf(body) };
    case "thread":
    case "said":
      return { pr: number, by, kind };
  }
};
