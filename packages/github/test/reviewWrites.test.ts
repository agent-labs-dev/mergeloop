// What the agent's review writes on a PR, against the fake: the Rust's tests of `fit_comment`,
// `with_comments` and `review_lines` by name, and each write's requests and bodies.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Tokens } from "../src/auth/Tokens.ts";
import { isRefused } from "../src/errors.ts";
import {
  COMMENT_CHARS,
  COMMENTS_IN_BODY,
  fitBefore,
  fitComment,
  marksOf,
  Reviewing,
  type ThreadComment,
  withComments,
} from "../src/Reviewing.ts";
import { appLayer } from "./support/app.ts";
import { INSTALLATION_TOKEN, repo, type Scripted, scripted } from "./support/fake.ts";

const ok: Scripted = [200, "", "{}"];
const turnedDown: Scripted = [422, "", '{"message":"Unprocessable Entity"}'];

const layerOver = (http: Layer.Layer<HttpClient.HttpClient>) =>
  Reviewing.layer.pipe(
    Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
    Layer.provide(appLayer(http)),
    Layer.provide(http),
  );

const withReviewing = <A, E>(
  responses: ReadonlyArray<Scripted>,
  f: (r: Reviewing["Service"]) => Effect.Effect<A, E>,
) => {
  const { http, calls } = scripted(responses);
  return {
    lines: () => calls.map((c) => `${c.method} ${c.path}`),
    bodies: () => calls.map((c) => JSON.parse(c.body === "" ? "null" : c.body)),
    effect: Effect.provide(Reviewing.use(f), layerOver(http)),
  };
};

/** Runs `effect` to its end, letting the transport's retry waits pass. */
const passingTime = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(effect));
    for (let i = 0; i < 40; i++) {
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
      yield* TestClock.adjust("1 second");
    }
    return yield* Fiber.join(fiber);
  });

const line = (path: string, n: number, body: string): ThreadComment => ({
  path,
  line: Option.some(n),
  body,
});

describe("a comment GitHub takes", () => {
  it("aCommentTooLongForGithubLosesItsEnd", () => {
    expect(fitComment("short")).toBe("short");
    const fit = fitComment("é".repeat(COMMENT_CHARS + 10));
    expect([...fit].length).toBe(COMMENT_CHARS);
    expect(fit.endsWith("too long for GitHub)")).toBe(true);
    // Counted as Rust's chars: one outside the Basic Multilingual Plane is one.
    expect(fitComment("🦀".repeat(COMMENT_CHARS))).toBe("🦀".repeat(COMMENT_CHARS));
    expect([...fitComment("🦀".repeat(COMMENT_CHARS + 1))].length).toBe(COMMENT_CHARS);
  });

  it("aTextTooLongBeforeItsTailLosesItsEndAndKeepsTheTailWhole", () => {
    expect(fitBefore("short", "\n<!-- m -->")).toBe("short\n<!-- m -->");
    const fit = fitBefore("🦀".repeat(COMMENT_CHARS), "\n<!-- m -->");
    expect([...fit].length).toBe(COMMENT_CHARS);
    expect(fit.isWellFormed()).toBe(true);
    expect(fit.endsWith("too long for GitHub)\n<!-- m -->")).toBe(true);
    expect(fitBefore("🦀".repeat(COMMENT_CHARS - 11), "\n<!-- m -->")).toBe(
      `${"🦀".repeat(COMMENT_CHARS - 11)}\n<!-- m -->`,
    );
  });

  it("aTailNearTheLimitStaysWholeAndATailOverItIsRefused", () => {
    const cut = [..."\n\n… (cut: too long for GitHub)"].length;
    // Room for the cut's note: a text that fits it goes whole, a longer one is only the note.
    expect(fitBefore("x".repeat(cut), "t".repeat(COMMENT_CHARS - cut))).toBe(
      `${"x".repeat(cut)}${"t".repeat(COMMENT_CHARS - cut)}`,
    );
    const noted = fitBefore("x".repeat(cut + 1), "t".repeat(COMMENT_CHARS - cut));
    expect(noted).toBe(`\n\n… (cut: too long for GitHub)${"t".repeat(COMMENT_CHARS - cut)}`);
    // Less room than the note: the text cut to the room, no note.
    expect(fitBefore("🦀🦀🦀", "t".repeat(COMMENT_CHARS - 2))).toBe(
      `🦀🦀${"t".repeat(COMMENT_CHARS - 2)}`,
    );
    // The tail at the limit: nothing of the text.
    expect(fitBefore("abc", "t".repeat(COMMENT_CHARS))).toBe("t".repeat(COMMENT_CHARS));
    expect(fitBefore("", "t".repeat(COMMENT_CHARS))).toBe("t".repeat(COMMENT_CHARS));
    expect(fitBefore("", "")).toBe("");
    expect(() => fitBefore("", "t".repeat(COMMENT_CHARS + 1))).toThrow(RangeError);
  });

  it("aReviewBodysMarksStayAtItsEndAfterTheCommentsItHolds", () => {
    const MARKS = "\n\n<!-- mergeloop-review -->\n<!-- mergeloop-post 12:2 -->";
    // In the body that holds its comments, the mark saying so goes just before the last mark.
    const HELD = `\n\n<!-- mergeloop-review -->\n${COMMENTS_IN_BODY}\n<!-- mergeloop-post 12:2 -->`;
    expect(COMMENTS_IN_BODY).toBe("<!-- mergeloop-comments-in-body -->");
    expect(marksOf(`**MergeLoop's review**${MARKS}`)).toBe(MARKS);
    expect(marksOf("**MergeLoop's review**")).toBe("");
    // A comment mid-body is not a mark; nor one left open.
    expect(marksOf("<!-- a --> said")).toBe("");
    expect(marksOf("said <!-- a")).toBe("");
    expect(marksOf("said <!-- a --> b -->")).toBe("");
    // Whole, and pointed at: the marks after both.
    const all = withComments(`**MergeLoop's review**${MARKS}\n`, [
      line("a.rs", 1, "a finding"),
      line("b.rs", 2, "x".repeat(COMMENT_CHARS)),
    ]);
    expect(all).toBe(
      `**MergeLoop's review**\n\n**\`a.rs:1\`**\na finding\n\n**\`b.rs:2\`**\nToo long to show here with the rest: the PR's review in MergeLoop shows it whole, with its test to download.${HELD}`,
    );
    // A comment that fits only where the marks would be: pointed at, the marks whole after it.
    const fills = (n: number) => line("c.rs", 3, "z".repeat(n));
    const head = "**MergeLoop's review**\n\n**`c.rs:3`**\n";
    const over = COMMENT_CHARS - [...head].length - [...HELD].length + 1;
    expect(withComments(`**MergeLoop's review**${MARKS}`, [fills(over)])).toBe(
      `**MergeLoop's review**\n\n**\`c.rs:3\`**\nToo long to show here with the rest: the PR's review in MergeLoop shows it whole, with its test to download.${HELD}`,
    );
    expect(withComments(`**MergeLoop's review**${MARKS}`, [fills(over - 1)])).toBe(
      `${head}${"z".repeat(over - 1)}${HELD}`,
    );
    // A body too long with them: it is cut, its marks kept.
    const cut = withComments(`${"y".repeat(COMMENT_CHARS)}${MARKS}`, [line("a.rs", 1, "a")]);
    expect([...cut].length).toBe(COMMENT_CHARS);
    expect(cut.endsWith(`too long for GitHub)${HELD}`)).toBe(true);
    // A body that says so already: said once.
    expect(withComments(`said${HELD}`, [line("a.rs", 1, "a")])).toBe(
      `said\n\n**\`a.rs:1\`**\na${HELD}`,
    );
    // A body with no marks: nothing added.
    expect(withComments("**MergeLoop's review**", [line("a.rs", 1, "a")])).toBe(
      "**MergeLoop's review**\n\n**`a.rs:1`**\na",
    );
  });

  it("aReviewBodyHoldsWholeCommentsWhileTheyFitAndPointsAtTheRest", () => {
    const patch = (c: string) => `\`\`\`diff\n${c.repeat(35_000)}\n\`\`\``;
    const all = withComments("**MergeLoop's review**", [
      line("a.rs", 1, patch("a")),
      line("b.rs", 1, patch("b")),
    ]);
    expect([...all].length).toBeLessThanOrEqual(COMMENT_CHARS);
    expect(all).toContain(patch("a"));
    expect(all).not.toContain("b".repeat(100));
    expect(all).toContain("**`b.rs:1`**\nToo long to show here");
    // A comment on a whole file names the file alone; the body is trimmed first.
    expect(withComments("  body \n", [{ path: "c.rs", line: Option.none(), body: "whole" }])).toBe(
      "body\n\n**`c.rs`**\nwhole",
    );
  });
});

describe("a review of a head", () => {
  it.effect("aLineGithubTurnsDownGoesInTheBodyOfARequestForChanges", () =>
    Effect.gen(function* () {
      const { effect, bodies } = withReviewing([turnedDown, ok], (r) =>
        r.reviewLines(repo(), 7, "abc", "REQUEST_CHANGES", "body", [
          line("a.rs", 9, "the finding"),
        ]),
      );
      yield* effect;
      const [first, second] = bodies();
      expect(first).toEqual({
        commit_id: "abc",
        event: "REQUEST_CHANGES",
        body: "body",
        comments: [{ path: "a.rs", line: 9, side: "RIGHT", body: "the finding" }],
      });
      expect(second).toMatchObject({ event: "REQUEST_CHANGES", comments: [] });
      expect(second.body).toContain("the finding");
    }),
  );

  it.effect("aRequestForChangesGithubTurnsDownGoesAsAComment", () =>
    Effect.gen(function* () {
      const { effect, bodies, lines } = withReviewing([turnedDown, ok], (r) =>
        r.reviewLines(repo(), 7, "abc", "REQUEST_CHANGES", "body", []),
      );
      yield* effect;
      expect(bodies().map((b) => b.event)).toEqual(["REQUEST_CHANGES", "COMMENT"]);
      expect(lines()).toEqual([
        "POST /repos/o/r/pulls/7/reviews",
        "POST /repos/o/r/pulls/7/reviews",
      ]);
    }),
  );

  it.effect("tries each way in the Rust's order, and fails once GitHub turns down the last", () =>
    Effect.gen(function* () {
      const comments = [
        line("a.rs", 9, "on a line"),
        { path: "b.rs", line: Option.none(), body: "on a file" },
      ];
      const { effect, bodies } = withReviewing(
        [turnedDown, turnedDown, turnedDown, turnedDown],
        (r) => Effect.flip(r.reviewLines(repo(), 7, "abc", "REQUEST_CHANGES", "body", comments)),
      );
      expect((yield* effect)._tag).toBe("GitHubFailed");
      const tries = bodies();
      expect(tries.map((b) => [b.event, b.comments.length])).toEqual([
        ["REQUEST_CHANGES", 2],
        ["REQUEST_CHANGES", 0],
        ["COMMENT", 2],
        ["COMMENT", 0],
      ]);
      expect(tries[0].comments[1]).toEqual({
        path: "b.rs",
        subject_type: "file",
        body: "on a file",
      });
      expect(tries[3].body).toBe(withComments("body", comments));
    }),
  );

  it.effect("as a comment has no other way; any answer but a 422 fails it at once", () =>
    Effect.gen(function* () {
      const comment = withReviewing([turnedDown, ok], (r) =>
        r.reviewLines(repo(), 7, "abc", "COMMENT", "body", [line("a.rs", 1, "x")]),
      );
      yield* comment.effect;
      expect(comment.bodies().map((b) => [b.event, b.comments.length])).toEqual([
        ["COMMENT", 1],
        ["COMMENT", 0],
      ]);
      const refused = withReviewing([[403, "", '{"message":"Forbidden"}']], (r) =>
        Effect.flip(r.reviewLines(repo(), 7, "abc", "REQUEST_CHANGES", "body", [])),
      );
      expect((yield* refused.effect)._tag).toBe("GitHubFailed");
      expect(refused.lines()).toHaveLength(1);
      // Sent once: a review GitHub may have taken is never posted twice.
      const down = withReviewing([[502, "", "{}"]], (r) =>
        Effect.flip(r.reviewLines(repo(), 7, "abc", "COMMENT", "body", [])),
      );
      expect(yield* down.effect).toMatchObject({ reason: expect.stringContaining("sent once") });
      expect(down.lines()).toHaveLength(1);
    }),
  );
});

describe("where a review went, and a write GitHub refuses", () => {
  it.effect("its comments as threads on their lines, as with none; or in its body", () =>
    Effect.gen(function* () {
      const onLines = withReviewing([ok], (r) =>
        r.reviewLines(repo(), 7, "abc", "COMMENT", "body", [line("a.rs", 1, "x")]),
      );
      expect(yield* onLines.effect).toBe("lines");
      const none = withReviewing([ok], (r) =>
        r.reviewLines(repo(), 7, "abc", "COMMENT", "body", []),
      );
      expect(yield* none.effect).toBe("lines");
      const inBody = withReviewing([turnedDown, ok], (r) =>
        r.reviewLines(repo(), 7, "abc", "COMMENT", "body", [line("a.rs", 1, "x")]),
      );
      expect(yield* inBody.effect).toBe("body");
      // Refused as a request for changes, taken on its lines as a comment.
      const asComment = withReviewing([turnedDown, turnedDown, ok], (r) =>
        r.reviewLines(repo(), 7, "abc", "REQUEST_CHANGES", "body", [line("a.rs", 1, "x")]),
      );
      expect(yield* asComment.effect).toBe("lines");
    }),
  );

  it.effect(
    "refused (422) after every way, or a reply refused: GitHubRefused; any other answer is not",
    () =>
      Effect.gen(function* () {
        const review = withReviewing([turnedDown, turnedDown], (r) =>
          Effect.flip(r.reviewLines(repo(), 7, "abc", "COMMENT", "body", [line("a.rs", 1, "x")])),
        );
        expect(isRefused(yield* review.effect)).toBe(true);
        const reply = withReviewing([turnedDown], (r) =>
          Effect.flip(r.replyInThread(repo(), 7, 11, "x")),
        );
        expect(isRefused(yield* reply.effect)).toBe(true);
        const forbidden = withReviewing([[403, "", "{}"]], (r) =>
          Effect.flip(r.replyInThread(repo(), 7, 11, "x")),
        );
        expect(isRefused(yield* forbidden.effect)).toBe(false);
      }),
  );

  it.effect("reviewers refused (422): GitHubRefused, sent once; gone (404): not found", () =>
    Effect.gen(function* () {
      const refused = withReviewing([turnedDown], (r) =>
        Effect.flip(r.requestReviewers(repo(), 7, ["alice"])),
      );
      expect(isRefused(yield* refused.effect)).toBe(true);
      expect(refused.lines()).toHaveLength(1);
      const gone = withReviewing([[404, "", "{}"]], (r) =>
        Effect.flip(r.requestReviewers(repo(), 7, ["alice"])),
      );
      expect((yield* gone.effect)._tag).toBe("GitHubNotFound");
      // Retried, as it sets who is asked: never said to have been sent once.
      const down = withReviewing(
        Array.from({ length: 5 }, () => [502, "", "{}"] as Scripted),
        (r) => Effect.flip(r.requestReviewers(repo(), 7, ["alice"])),
      );
      const failed = yield* passingTime(down.effect);
      expect(failed._tag).toBe("Success");
      if (failed._tag === "Success")
        expect(failed.value).toMatchObject({ reason: expect.not.stringContaining("sent once") });
    }),
  );
});

describe("a reply, a thread's state, reviewers and a comment", () => {
  it.effect("reply in a thread, fitted, sent once", () =>
    Effect.gen(function* () {
      const { effect, lines, bodies } = withReviewing([ok], (r) =>
        r.replyInThread(repo(), 7, 11, "é".repeat(COMMENT_CHARS + 1)),
      );
      yield* effect;
      expect(lines()).toEqual(["POST /repos/o/r/pulls/7/comments/11/replies"]);
      expect([...bodies()[0].body].length).toBe(COMMENT_CHARS);
    }),
  );

  it.effect("resolve a thread, or open it again, by its id", () =>
    Effect.gen(function* () {
      const answer: Scripted = [200, "", '{"data":{"x":{"thread":{"id":"T1"}}}}'];
      const { effect, bodies } = withReviewing([answer, answer], (r) =>
        Effect.andThen(r.resolveThread("T1", true), r.resolveThread("T1", false)),
      );
      yield* effect;
      const [resolve, unresolve] = bodies();
      expect(resolve.query).toContain("resolveReviewThread(input: { threadId: $id })");
      expect(unresolve.query).toContain("unresolveReviewThread(input: { threadId: $id })");
      expect([resolve.variables, unresolve.variables]).toEqual([{ id: "T1" }, { id: "T1" }]);
    }),
  );

  it.effect("ask for reviewers: users and teams apart, nothing asked for none", () =>
    Effect.gen(function* () {
      const { effect, lines, bodies } = withReviewing([[201, "", "{}"]], (r) =>
        Effect.andThen(
          r.requestReviewers(repo(), 7, []),
          r.requestReviewers(repo(), 7, ["alice", "acme/platform", "bob"]),
        ),
      );
      yield* effect;
      expect(lines()).toEqual(["POST /repos/o/r/pulls/7/requested_reviewers"]);
      expect(bodies()).toEqual([{ reviewers: ["alice", "bob"], team_reviewers: ["platform"] }]);
    }),
  );

  it.effect("comment on the PR as the App", () =>
    Effect.gen(function* () {
      const { effect, lines, bodies } = withReviewing([[201, "", "{}"]], (r) =>
        r.comment(repo(), 7, "hello"),
      );
      yield* effect;
      expect(lines()).toEqual(["POST /repos/o/r/issues/7/comments"]);
      expect(bodies()).toEqual([{ body: "hello" }]);
    }),
  );

  it.effect(
    "ask for reviewers again after a 502: it sets who is asked, as the Rust retries it",
    () =>
      Effect.gen(function* () {
        const { effect, lines } = withReviewing(
          [
            [502, "", "{}"],
            [201, "", "{}"],
          ],
          (r) => r.requestReviewers(repo(), 7, ["alice"]),
        );
        expect((yield* passingTime(effect))._tag).toBe("Success");
        expect(lines()).toEqual([
          "POST /repos/o/r/pulls/7/requested_reviewers",
          "POST /repos/o/r/pulls/7/requested_reviewers",
        ]);
      }),
  );

  it.effect("a reply and a comment are sent once: a 502 fails them, never posting twice", () =>
    Effect.gen(function* () {
      const reply = withReviewing([[502, "", "{}"]], (r) => r.replyInThread(repo(), 7, 11, "x"));
      expect((yield* passingTime(reply.effect))._tag).toBe("Failure");
      expect(reply.lines()).toHaveLength(1);
      const comment = withReviewing([[502, "", "{}"]], (r) => r.comment(repo(), 7, "x"));
      expect((yield* passingTime(comment.effect))._tag).toBe("Failure");
      expect(comment.lines()).toHaveLength(1);
    }),
  );
});

describe("an approval of a head", () => {
  it.effect("GitHub turns down goes as a comment, as a request for changes does", () =>
    Effect.gen(function* () {
      const { effect, bodies } = withReviewing([turnedDown, turnedDown, turnedDown, ok], (r) =>
        r.reviewLines(repo(), 7, "abc", "APPROVE", "body", [line("a.rs", 1, "x")]),
      );
      yield* effect;
      expect(bodies().map((b) => [b.event, b.comments.length])).toEqual([
        ["APPROVE", 1],
        ["APPROVE", 0],
        ["COMMENT", 1],
        ["COMMENT", 0],
      ]);
    }),
  );
});
