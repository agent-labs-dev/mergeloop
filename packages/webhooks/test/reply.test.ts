// A person's word on a PR, read from a delivery as `reply` in `crates/web/src/pr_reply.rs` reads
// it. Each delivery below is cut from GitHub's documented payload of its event, with the fields
// the reading needs and a few it does not.

import { RepoName } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { readPayload } from "../src/payload.ts";
import { DoorMessage } from "../src/QueueDoor.ts";
import { MAX_NOTE_CHARS, replyOf } from "../src/reply.ts";
import { plan } from "../src/table.ts";
import { bytes } from "./support.ts";

const REPO = {
  installation: { id: 7 },
  repository: { id: 42, full_name: "o/r", default_branch: "main" },
};
const PR = { number: 12, state: "open", head: { sha: "a".repeat(40) } };
const user = (login: string, type = "User") => ({ login, id: 1, type, site_admin: false });

const review = (state: string, body: string | null, by = user("ann"), action = "submitted") => ({
  action,
  review: {
    id: 80,
    user: by,
    body,
    commit_id: "c".repeat(40),
    submitted_at: "2026-12-20T10:00:00Z",
    state,
    html_url: "https://github.com/o/r/pull/12#pullrequestreview-80",
  },
  pull_request: PR,
  sender: by,
  ...REPO,
});
const reviewComment = (body: string, by = user("bo"), action = "created") => ({
  action,
  comment: {
    id: 90,
    pull_request_review_id: 80,
    in_reply_to_id: 89,
    user: by,
    body,
    path: "src/a.ts",
    line: 3,
  },
  pull_request: PR,
  sender: by,
  ...REPO,
});
const thread = (action: string, by = user("cy")) => ({
  action,
  thread: { node_id: "PRRT_1", comments: [] },
  pull_request: PR,
  sender: by,
  ...REPO,
});
const issueComment = (body: string, onPr = true, by = user("di"), action = "created") => ({
  action,
  issue: {
    number: 12,
    title: "a PR",
    state: "open",
    ...(onPr ? { pull_request: { url: "https://api.github.com/repos/o/r/pulls/12" } } : {}),
  },
  comment: { id: 91, user: by, body },
  sender: by,
  ...REPO,
});

const read = (event: string, payload: unknown) => {
  const p = readPayload(bytes(JSON.stringify(payload)));
  if (p === undefined) throw new Error("not JSON");
  return replyOf(event, p);
};

describe("a person's word on a PR, as a delivery brings it", () => {
  it("is an approval of the commit a review approved", () => {
    expect(read("pull_request_review", review("approved", ""))).toEqual({
      pr: 12,
      by: "ann",
      kind: "approved",
      commit: "c".repeat(40),
    });
  });

  it("is a request for changes of its commit, with its body trimmed as the note", () => {
    expect(read("pull_request_review", review("changes_requested", "  rename it \n"))).toEqual({
      pr: 12,
      by: "ann",
      kind: "changes_requested",
      commit: "c".repeat(40),
      note: "rename it",
    });
    // None said: an empty note.
    expect(read("pull_request_review", review("changes_requested", null))).toMatchObject({
      note: "",
    });
  });

  it("trims as the Rust trims: U+0085 is space, U+FEFF is not", () => {
    expect(
      read("pull_request_review", review("changes_requested", "\u0085rename it\uFEFF")),
    ).toMatchObject({ note: "rename it\uFEFF" });
    expect(read("pull_request_review", review("commented", "\uFEFF"))).toMatchObject({
      kind: "said",
    });
    expect(read("pull_request_review", review("commented", "\u0085"))).toBeUndefined();
  });

  it("cuts a long note to its most characters, never inside one", () => {
    const body = `${"é".repeat(MAX_NOTE_CHARS - 1)}😀more`;
    const r = read("pull_request_review", review("changes_requested", body));
    expect(r?.kind === "changes_requested" ? [...r.note] : []).toEqual([
      ...`${"é".repeat(MAX_NOTE_CHARS - 1)}😀`,
    ]);
  });

  it("is something said, of a review that says something and neither approves nor asks", () => {
    expect(read("pull_request_review", review("commented", "looks fine to me"))).toEqual({
      pr: 12,
      by: "ann",
      kind: "said",
    });
  });

  it("is none, of a review of replies in threads only, nor a review dismissed", () => {
    expect(read("pull_request_review", review("commented", " "))).toBeUndefined();
    expect(read("pull_request_review", review("commented", null))).toBeUndefined();
    expect(
      read("pull_request_review", review("approved", "", user("ann"), "dismissed")),
    ).toBeUndefined();
  });

  it("is none, of a verdict with no commit", () => {
    for (const state of ["approved", "changes_requested"]) {
      const r = review(state, "");
      expect(
        read("pull_request_review", { ...r, review: { ...r.review, commit_id: null } }),
      ).toBeUndefined();
    }
  });

  it("is a thread's, of a reply in a review thread and of a thread resolved or unresolved", () => {
    expect(read("pull_request_review_comment", reviewComment("fine as it is"))).toEqual({
      pr: 12,
      by: "bo",
      kind: "thread",
    });
    for (const action of ["resolved", "unresolved"])
      expect(read("pull_request_review_thread", thread(action))).toEqual({
        pr: 12,
        by: "cy",
        kind: "thread",
      });
    expect(
      read("pull_request_review_comment", reviewComment("x", user("bo"), "edited")),
    ).toBeUndefined();
    expect(read("pull_request_review_thread", thread("edited"))).toBeUndefined();
  });

  it("is something said, of a comment on a PR, and none of one on an issue", () => {
    expect(read("issue_comment", issueComment("please merge"))).toEqual({
      pr: 12,
      by: "di",
      kind: "said",
    });
    expect(read("issue_comment", issueComment("please merge", false))).toBeUndefined();
    // A PR's issue is told by its `pull_request` there and not null, whatever it holds.
    const c = issueComment("please merge", false);
    for (const pull_request of [{}, { url: null }, "", 1])
      expect(read("issue_comment", { ...c, issue: { ...c.issue, pull_request } })).toMatchObject({
        kind: "said",
      });
    expect(
      read("issue_comment", { ...c, issue: { ...c.issue, pull_request: null } }),
    ).toBeUndefined();
    expect(read("issue_comment", issueComment("x", true, user("di"), "edited"))).toBeUndefined();
  });

  it("is none of a bot's, of whatever kind", () => {
    const bot = user("ci[bot]", "Bot");
    expect(read("pull_request_review", review("approved", "", bot))).toBeUndefined();
    expect(read("pull_request_review_comment", reviewComment("x", bot))).toBeUndefined();
    expect(read("pull_request_review_thread", thread("resolved", bot))).toBeUndefined();
    expect(read("issue_comment", issueComment("x", true, bot))).toBeUndefined();
  });

  it("is none of MergeLoop's own words, by any mark they carry", () => {
    for (const mark of [
      "<!-- mergeloop-reply -->",
      "<!-- mergepatrol-reply -->",
      "mergeloop:answered",
      "Answered Mergepatrol's review.",
      "mergeloop:line-answer",
      "<sub>On Mergepatrol's review:",
    ]) {
      expect(read("pull_request_review_comment", reviewComment(`ok ${mark}`))).toBeUndefined();
      expect(read("issue_comment", issueComment(`${mark} ok`))).toBeUndefined();
      expect(read("pull_request_review", review("changes_requested", mark))).toBeUndefined();
    }
  });

  it("is none of a body past its cap, which could hide a mark", () => {
    const long = "x".repeat(65_536 * 12 + 1);
    expect(read("pull_request_review_comment", reviewComment(long))).toBeUndefined();
    expect(read("issue_comment", issueComment(long))).toBeUndefined();
    for (const state of ["changes_requested", "commented"])
      expect(read("pull_request_review", review(state, long))).toBeUndefined();
    // At the cap, a body is read.
    const at = "x".repeat(65_536 * 12);
    expect(read("pull_request_review", review("commented", at))).toMatchObject({ kind: "said" });
  });

  it("is none of a login past 256 bytes, and is of one at it", () => {
    const at = "a".repeat(256);
    expect(read("pull_request_review", review("approved", "", user(at)))).toMatchObject({
      by: at,
    });
    expect(read("pull_request_review", review("approved", "", user(`${at}a`)))).toBeUndefined();
    expect(read("pull_request_review_thread", thread("resolved", user(`${at}a`)))).toBeUndefined();
  });

  it("is the comment's author's, not of whoever the delivery names as its sender", () => {
    const bot = user("ci[bot]", "Bot");
    const onLine = (by: ReturnType<typeof user>, sender: ReturnType<typeof user>) => ({
      ...reviewComment("x", by),
      sender,
    });
    const onPr = (by: ReturnType<typeof user>, sender: ReturnType<typeof user>) => ({
      ...issueComment("x", true, by),
      sender,
    });
    for (const [event, of] of [
      ["pull_request_review_comment", onLine],
      ["issue_comment", onPr],
    ] as const) {
      expect(read(event, of(user("bo"), user("cy"))), event).toMatchObject({ by: "bo" });
      expect(read(event, of(user("bo"), bot)), event).toMatchObject({ by: "bo" });
      expect(read(event, of(bot, user("cy"))), event).toBeUndefined();
    }
  });

  it("is none without who said it, or of what PR", () => {
    expect(
      read("pull_request_review_thread", { ...thread("resolved"), sender: null }),
    ).toBeUndefined();
    expect(
      read("pull_request_review_comment", { ...reviewComment("x"), pull_request: null }),
    ).toBeUndefined();
  });

  it("is the review's author's, not of whoever the delivery names as its sender", () => {
    const r = review("approved", "", user("ann"));
    expect(read("pull_request_review", { ...r, sender: user("bo") })).toMatchObject({ by: "ann" });
  });

  it("is none of an empty login, nor of PR 0, which the store would refuse", () => {
    expect(read("pull_request_review_comment", reviewComment("x", user("")))).toBeUndefined();
    expect(
      read("pull_request_review_thread", { ...thread("resolved"), pull_request: { number: 0 } }),
    ).toBeUndefined();
  });

  it("goes to the repository's queue beside the delivery's marks, which are as before", () => {
    const p = readPayload(bytes(JSON.stringify(review("approved", ""))));
    if (p === undefined) throw new Error("not JSON");
    const door = plan("pull_request_review", p).door;
    expect(door._tag === "Some" ? [door.value.changes, door.value.replied._tag] : []).toEqual([
      [{ kind: "pr", number: 12 }],
      "Some",
    ]);
    const q = readPayload(bytes(JSON.stringify(issueComment("hi"))));
    if (q === undefined) throw new Error("not JSON");
    const quiet = plan("issue_comment", q).door;
    // A comment marks nothing, as before: its word is the review's alone.
    expect(quiet._tag === "Some" ? [quiet.value.changes, quiet.value.replied._tag] : []).toEqual([
      [],
      "Some",
    ]);
  });
});

describe("a reply on the door's wire", () => {
  const message = {
    delivery: "d",
    repoId: 42,
    repo: Option.getOrThrow(RepoName.parse("o/r")),
    installationId: 7,
    changes: [],
    pushed: Option.none(),
    labeled: Option.none(),
    forkLabeled: Option.none(),
    unlabeled: Option.none(),
    labelChanged: [],
  };

  it("crosses as it is, of each kind", () => {
    for (const replied of [
      { pr: 12, by: "ann", kind: "approved", commit: "c" },
      { pr: 12, by: "ann", kind: "changes_requested", commit: "c", note: "n" },
      { pr: 12, by: "ann", kind: "thread" },
      { pr: 12, by: "ann", kind: "said" },
    ] as const) {
      const m = { ...message, replied: Option.some(replied) } as DoorMessage;
      const wire = JSON.parse(JSON.stringify(Schema.encodeSync(DoorMessage)(m)));
      expect(Schema.decodeUnknownSync(DoorMessage)(wire).replied).toEqual(Option.some(replied));
    }
  });

  it("is none where a sender before it left it out, or sent none", () => {
    const m = { ...message, replied: Option.none() } as DoorMessage;
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(DoorMessage)(m)));
    expect(wire.replied).toBeNull();
    const { replied: _, ...older } = wire;
    expect(Schema.decodeUnknownSync(DoorMessage)(older).replied).toEqual(Option.none());
  });
});
