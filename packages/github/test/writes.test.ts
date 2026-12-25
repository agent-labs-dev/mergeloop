// The tests of `crates/github/src/repo.rs` and `checks.rs` that exercise the writes, against the
// fake, with the Rust's fixtures verbatim; and each write's contract: its requests, which
// statuses are values, and whether a failed attempt is sent again.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { GitHub } from "../src/GitHub.ts";
import { LEGACY_STICKY_MARKER, STICKY_MARKER } from "../src/writes/comments.ts";
import { rejection } from "../src/writes/merge.ts";
import {
  answeredBy,
  clientLayer,
  expectNoSecret,
  repo,
  type Scripted,
  serve,
} from "./support/fake.ts";

const withGitHub = <A, E>(
  responses: ReadonlyArray<Scripted>,
  f: (gh: GitHub["Service"]) => Effect.Effect<A, E>,
) => {
  const fake = serve(responses);
  return { ...fake, effect: Effect.provide(GitHub.use(f), fake.layer) };
};

const ok = (body: string): Scripted => [200, "", body];
const NOT_MERGEABLE = '{"message":"Pull Request is not mergeable"}';
/** agent-labs-dev/nebula#11706: GitHub merged the PR, yet answered the merge with this. */
const COULD_NOT_COMPLETE =
  '{"status":"failed","details":{"message":"This merge could not be completed. Please try again."}}';
const MERGED_AT_ABC = '{"merged":true,"head":{"sha":"abc"},"merge_commit_sha":"m1"}';
const OPEN_AT_ABC = '{"merged":false,"head":{"sha":"abc"},"merge_commit_sha":null}';

const mergeReplied = (reply: Scripted, pr: string) =>
  withGitHub([reply, ok(pr)], (gh) => gh.merge(repo(), 7, "abc", "squash"));

/**
 * Runs `effect` to its end, letting retries' waits pass. The App signs with WebCrypto, a real
 * promise, so time goes a second at a time, with a turn of the real event loop between.
 */
const passingTime = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(effect));
    for (let i = 0; i < 20; i++) {
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 2)));
      yield* TestClock.adjust("1 second");
    }
    return yield* Fiber.join(fiber);
  });

describe("writes", () => {
  it.effect("theStickyCommentIsFoundPastTheFirstPage", () =>
    Effect.gen(function* () {
      const others = Array.from(
        { length: 100 },
        (_, i) => `{"id":${i},"user":{"type":"User"},"body":"lgtm"}`,
      );
      const mine = JSON.stringify([
        { id: 4242, user: { type: "Bot" }, body: `${LEGACY_STICKY_MARKER}\nold` },
      ]);
      const { effect, lines, calls } = withGitHub(
        [ok(`[${others.join(",")}]`), ok(mine), ok("{}")],
        (gh) => gh.stickyComment(repo(), 7, "new", Option.none()),
      );
      expect(yield* effect).toBe(4242);
      expect(lines()).toEqual([
        "GET /repos/o/r/issues/7/comments?per_page=100&page=1",
        "GET /repos/o/r/issues/7/comments?per_page=100&page=2",
        "PATCH /repos/o/r/issues/comments/4242",
      ]);
      expect(JSON.parse(calls[2]?.body ?? "")).toEqual({ body: `${STICKY_MARKER}\nnew` });
    }),
  );

  it.effect("aMergeThatWentThroughCountsThoughItsReplyFailed", () =>
    Effect.gen(function* () {
      const { effect, lines } = mergeReplied([405, "", NOT_MERGEABLE], MERGED_AT_ABC);
      expect(yield* effect).toEqual({ kind: "merged", sha: "m1" });
      expect(lines()).toEqual(["PUT /repos/o/r/pulls/7/merge-async", "GET /repos/o/r/pulls/7"]);
    }),
  );

  // GitHub bypasses rules on `merge-async` only when asked (`bypass_rules`, default false). So a
  // repo that makes the App a bypass actor changes no merge MergeLoop makes today.
  it.effect("aMergeNeverAsksGithubToBypassItsRules", () =>
    Effect.gen(function* () {
      const { effect, calls } = withGitHub(
        // Every `merged` is confirmed by the PR.
        [ok('{"status":"merged","details":{"sha":"m1"}}'), ok(MERGED_AT_ABC)],
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
      );
      expect(yield* effect).toEqual({ kind: "merged", sha: "m1" });
      expect(JSON.parse(calls[0]?.body ?? "")).toEqual({
        sha: "abc",
        merge_method: "squash",
        merge_action: "direct_merge",
      });
    }),
  );

  it.effect("aRejectedMergeStaysRejected", () =>
    Effect.gen(function* () {
      const { effect } = mergeReplied([405, "", NOT_MERGEABLE], OPEN_AT_ABC);
      const outcome = yield* effect;
      expect(outcome.kind === "rejected" && outcome.reason).toContain("not mergeable");
    }),
  );

  it.effect("aMergeGithubReportsFailedCountsOnceThePrShowsMerged", () =>
    Effect.gen(function* () {
      const { effect, lines } = mergeReplied([202, "", COULD_NOT_COMPLETE], MERGED_AT_ABC);
      expect(yield* effect).toEqual({ kind: "merged", sha: "m1" });
      expect(lines()).toEqual(["PUT /repos/o/r/pulls/7/merge-async", "GET /repos/o/r/pulls/7"]);
    }),
  );

  it.effect("aMergeGithubReportsFailedStaysRejectedWhileThePrIsOpen", () =>
    Effect.gen(function* () {
      const { effect } = mergeReplied([202, "", COULD_NOT_COMPLETE], OPEN_AT_ABC);
      expect(yield* effect).toEqual({
        kind: "rejected",
        reason: "This merge could not be completed. Please try again",
      });
    }),
  );

  it("aRejectionDropsItsFullStop", () => {
    expect(rejection({ message: "Merge commits are not allowed on this repository." })).toBe(
      "Merge commits are not allowed on this repository",
    );
  });

  // Not in the Rust suite: every answer to a merge the contract names.
  it.effect("aMergeAnswersAsTheContractSays", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [ReadonlyArray<Scripted>, unknown]> = [
        // Merged before this request: the PR's merge commit, no check needed.
        [
          [
            ok('{"status":"merged","details":{}}'),
            ok('{"merged":true,"head":{"sha":"abc"},"merge_commit_sha":"m0"}'),
          ],
          { kind: "merged", sha: "m0" },
        ],
        // A 409's merge may be of another head: the PR confirms it.
        [
          [
            [409, "", '{"status":"merged","details":{"sha":"m2"}}'],
            ok('{"merged":true,"head":{"sha":"abc"},"merge_commit_sha":"m2"}'),
          ],
          { kind: "merged", sha: "m2" },
        ],
        [
          [[202, "", '{"status":"pending","details":{"uuid":"u1"}}']],
          { kind: "pending", uuid: "u1" },
        ],
        [
          [[202, "", '{"status":"enqueued"}'], ok(OPEN_AT_ABC)],
          { kind: "rejected", reason: "the PR is in GitHub's merge queue" },
        ],
        [
          [[400, "", '{"message":"Head branch was modified."}'], ok(OPEN_AT_ABC)],
          { kind: "rejected", reason: "Head branch was modified" },
        ],
        [
          [[422, "", '{"message":"Required status check is expected."}'], ok(OPEN_AT_ABC)],
          { kind: "rejected", reason: "Required status check is expected" },
        ],
        // An answer it cannot read is a failure, but the check finds the PR merged.
        [[ok('{"status":"weird"}'), ok(MERGED_AT_ABC)], { kind: "merged", sha: "m1" }],
      ];
      for (const [responses, want] of cases) {
        const { effect } = withGitHub(responses, (gh) => gh.merge(repo(), 7, "abc", "squash"));
        expect(yield* effect, JSON.stringify(responses[0])).toEqual(want);
      }
      const { effect } = withGitHub([ok('{"status":"weird"}'), ok(OPEN_AT_ABC)], (gh) =>
        gh.merge(repo(), 7, "abc", "squash"),
      );
      const e = yield* Effect.flip(effect);
      expect(e._tag === "GitHubFailed" && e.reason).toContain("unexpected result");
    }),
  );

  // Not in the Rust suite: a 502 lost the reply, the retries met it merged, and the check says so.
  it.effect("aMergeWhoseRepliesAllFailedCountsOnceThePrShowsMerged", () =>
    Effect.gen(function* () {
      const { effect, lines } = withGitHub(
        [...Array.from({ length: 5 }, () => [502, "", ""] as Scripted), ok(MERGED_AT_ABC)],
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
      );
      const exit = yield* passingTime(effect);
      expect(exit).toMatchObject({ _tag: "Success", value: { kind: "merged", sha: "m1" } });
      expect(lines().filter((l) => l.startsWith("PUT")).length).toBe(5);
    }),
  );

  // Not in the Rust suite: a rate limit is passed on, without a check that would meet it too.
  it.effect("aRateLimitedMergeIsNotChecked", () =>
    Effect.gen(function* () {
      const { effect, calls } = withGitHub([[429, "retry-after: 30\r\n", ""]], (gh) =>
        gh.merge(repo(), 7, "abc", "squash"),
      );
      expect((yield* Effect.flip(effect))._tag).toBe("GitHubRateLimited");
      expect(calls.length).toBe(1);
    }),
  );

  it.effect("aMergeStatusIsOnePollThenTheCheck", () =>
    Effect.gen(function* () {
      const { effect, lines } = withGitHub(
        [
          ok('{"status":"pending","details":{"uuid":"u1"}}'),
          ok('{"status":"merged","details":{"sha":"m3"}}'),
          ok('{"merged":true,"head":{"sha":"abc"},"merge_commit_sha":"m3"}'),
          ok(COULD_NOT_COMPLETE),
          ok(MERGED_AT_ABC),
          [404, "", '{"message":"Not Found"}'],
          ok(OPEN_AT_ABC),
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.mergeStatus(repo(), 7, "abc", "u1")).toEqual({
              kind: "pending",
              uuid: "u1",
            });
            expect(yield* gh.mergeStatus(repo(), 7, "abc", "u1")).toEqual({
              kind: "merged",
              sha: "m3",
            });
            expect(yield* gh.mergeStatus(repo(), 7, "abc", "u1")).toEqual({
              kind: "merged",
              sha: "m1",
            });
            expect((yield* Effect.flip(gh.mergeStatus(repo(), 7, "abc", "u1")))._tag).toBe(
              "GitHubNotFound",
            );
          }),
      );
      yield* effect;
      // Each `merged`, and each failed answer, is settled by the PR.
      expect(lines().slice(0, 5)).toEqual([
        "GET /repos/o/r/pulls/7/merge-async/u1",
        "GET /repos/o/r/pulls/7/merge-async/u1",
        "GET /repos/o/r/pulls/7",
        "GET /repos/o/r/pulls/7/merge-async/u1",
        "GET /repos/o/r/pulls/7",
      ]);
    }),
  );

  it.effect("onlyMergeloopsOwnRequestsForChangesAreDismissed", () =>
    Effect.gen(function* () {
      // The Rust's fixture, with each review's author, which the Rust did not read: MergeLoop's
      // bot wrote the first.
      const reviews = `[
            {"id":1,"state":"CHANGES_REQUESTED","body":"**MergeLoop's review** <!-- mark -->","user":{"login":"mergeloop[bot]","type":"Bot"}},
            {"id":2,"state":"CHANGES_REQUESTED","body":"a human's","user":{"login":"ada","type":"User"}},
            {"id":3,"state":"COMMENTED","body":"<!-- mark -->","user":{"login":"mergeloop[bot]","type":"Bot"}}
        ]`;
      const { effect, lines, calls } = withGitHub(
        [ok(reviews), ok('{"slug":"mergeloop"}'), ok("{}")],
        (gh) => gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "cleared"),
      );
      expect(yield* effect).toBe(1);
      expect(lines()).toEqual([
        "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
        "GET /app",
        "PUT /repos/o/r/pulls/7/reviews/1/dismissals",
      ]);
      expect(JSON.parse(calls[2]?.body ?? "")).toEqual({ message: "cleared", event: "DISMISS" });
    }),
  );

  // The reruns half of `a_job_failed_on_its_first_attempt_may_run_again_once`.
  it.effect("aJobFailedOnItsFirstAttemptMayRunAgainOnce", () =>
    Effect.gen(function* () {
      const REFUSED = '{"message":"Resource not accessible by integration"}';
      const { effect, lines, calls } = withGitHub(
        [
          [201, "", "{}"],
          // Refused while the request for `actions: write` is pending.
          [403, "", REFUSED],
          ok('{"permissions":{"actions":"write"}}'),
          ok('{"permissions":{"actions":"read"}}'),
          // Refused while the App does not request it.
          [403, "", REFUSED],
          ok('{"permissions":{"checks":"write"}}'),
          // Refused, and the App's permissions could not be read: retried as a read here.
          [403, "", REFUSED],
          ...Array.from({ length: 5 }, () => [500, "", "{}"] as Scripted),
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.rerunFailedJobs(repo(), "abc", 1)).toEqual({ kind: "started" });
            const pending = yield* gh.rerunFailedJobs(repo(), "abc", 1);
            expect(pending.kind === "refused" && pending.reason).toContain(
              "request for the `actions: write` permission is pending",
            );
            const unrequested = yield* gh.rerunFailedJobs(repo(), "abc", 1);
            const reason = unrequested.kind === "refused" ? unrequested.reason : "";
            expect(reason).toContain("does not request the `actions: write` permission");
            expect(reason).not.toContain("accepts");
            const unread = yield* passingTime(gh.rerunFailedJobs(repo(), "abc", 1));
            expect(unread._tag).toBe("Success");
            // Unread, the permission may be granted: GitHub's answer may be to a run going again.
            const said =
              unread._tag === "Success" && unread.value.kind === "inDoubt"
                ? unread.value.reason
                : "";
            expect(said).toContain("Resource not accessible by integration");
            expect(said).toContain("reading the App's permissions failed");
          }),
      );
      yield* effect;
      expect(lines()[0]).toBe("POST /repos/o/r/actions/runs/1/rerun-failed-jobs");
      expect(lines()[2]).toBe("GET /app");
      expect(lines()[3]).toBe("GET /app/installations/1");
      // The App's reads are signed as the App, not as the installation.
      expect(calls[2]?.token.split(".").length).toBe(3);
    }),
  );

  // Not in the Rust suite, which refused on any of them: what a rerun's other answers are. A 404
  // can only mean the run is gone; a 403 with the permission granted, a 409 and a 422 are also
  // GitHub's answer to a run already running again.
  it.effect("aRerunIsRefusedOnA404InDoubtOnA403WithThePermissionOrA409OrA422AndFailsOnA5xx", () =>
    Effect.gen(function* () {
      for (const [status, kind] of [
        [404, "refused"],
        [409, "inDoubt"],
        [422, "inDoubt"],
      ] as const) {
        const { effect } = withGitHub([[status, "", '{"message":"no"}']], (gh) =>
          gh.rerunFailedJobs(repo(), "abc", 1),
        );
        const outcome = yield* effect;
        expect(outcome.kind).toBe(kind);
        expect(outcome.kind !== "started" && outcome.reason).toContain(
          `${status} {"message":"no"}`,
        );
      }
      const granted = withGitHub(
        [
          [403, "", '{"message":"This workflow is already running"}'],
          ok('{"permissions":{"actions":"write"}}'),
          ok('{"permissions":{"actions":"write"}}'),
        ],
        (gh) => gh.rerunFailedJobs(repo(), "abc", 1),
      );
      const running = yield* granted.effect;
      expect(running.kind).toBe("inDoubt");
      expect(running.kind === "inDoubt" && running.reason).toContain("already running");
      const { effect, calls } = withGitHub([[502, "", ""]], (gh) =>
        gh.rerunFailedJobs(repo(), "abc", 1),
      );
      const e = yield* Effect.flip(effect);
      expect(e._tag === "GitHubFailed" && e.reason).toContain("sent once");
      expect(calls.length).toBe(1);
    }),
  );

  // Not in the Rust suite: each write's requests and bodies.
  it.effect("eachWriteSendsWhatTheRustSends", () =>
    Effect.gen(function* () {
      const { effect, lines, calls } = withGitHub(
        [
          [201, "", "{}"],
          [204, "", null],
          ok("{}"),
          [201, "", '{"sha":"m","commit":{"tree":{"sha":"tr"}}}'],
          [201, "", '{"number":12}'],
          [201, "", "{}"],
          ok("[]"),
          [204, "", null],
          ok("{}"),
          ok("{}"),
        ],
        (gh) =>
          Effect.gen(function* () {
            yield* gh.createBranch(repo(), "mergeloop/b", "s1");
            yield* gh.deleteBranch(repo(), "mergeloop/b");
            yield* gh.fastForwardBranch(repo(), "main", "s2");
            expect(yield* gh.mergeIntoBranch(repo(), "b", "h", "msg")).toEqual(
              Option.some({ sha: "m", tree: "tr" }),
            );
            expect(yield* gh.openDraftPr(repo(), "h", "main", "T", "B")).toBe(12);
            yield* gh.createLabel(repo(), { name: "mp", color: "0e8a16", description: "d" });
            yield* gh.addLabel(repo(), 7, "mp");
            yield* gh.removeLabel(repo(), 7, "live test:priority");
            yield* gh.setBody(repo(), 7, "the body\n");
            yield* gh.approve(repo(), 7, "h", "lgtm");
          }),
      );
      yield* effect;
      expect(lines()).toEqual([
        "POST /repos/o/r/git/refs",
        "DELETE /repos/o/r/git/refs/heads/mergeloop/b",
        "PATCH /repos/o/r/git/refs/heads/main",
        "POST /repos/o/r/merges",
        "POST /repos/o/r/pulls",
        "POST /repos/o/r/labels",
        "POST /repos/o/r/issues/7/labels",
        // A space and a colon, as a repo's own label may have: encoded.
        "DELETE /repos/o/r/issues/7/labels/live%20test%3Apriority",
        "PATCH /repos/o/r/pulls/7",
        "POST /repos/o/r/pulls/7/reviews",
      ]);
      const bodies = calls.map((c) => (c.body === "" ? null : JSON.parse(c.body)));
      expect(bodies).toEqual([
        { ref: "refs/heads/mergeloop/b", sha: "s1" },
        null,
        { sha: "s2", force: false },
        { base: "b", head: "h", commit_message: "msg" },
        { head: "h", base: "main", title: "T", body: "B", draft: true },
        { name: "mp", color: "0e8a16", description: "d" },
        { labels: ["mp"] },
        null,
        { body: "the body\n" },
        { commit_id: "h", event: "APPROVE", body: "lgtm" },
      ]);
    }),
  );

  it.effect(
    "a branch's delete: gone only on a 404 or a 422 that says so; a ruleset's 422 fails",
    () =>
      Effect.gen(function* () {
        for (const [status, message] of [
          [404, ""],
          [422, "Reference does not exist"],
        ] as const) {
          const t = withGitHub([[status, "", JSON.stringify({ message })]], (g) =>
            g.deleteBranch(repo(), "feature"),
          );
          yield* t.effect;
        }
        for (const message of ["Repository rule violations found", ""]) {
          const t = withGitHub([[422, "", JSON.stringify({ message })]], (g) =>
            g.deleteBranch(repo(), "feature"),
          );
          expect((yield* Effect.flip(t.effect))._tag, message).toBe("GitHubFailed");
        }
      }),
  );

  // Not in the Rust suite: the statuses each write reads as a value.
  it.effect("aWritesStatusesAreItsValues", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [
          [404, "", "{}"],
          [422, "", '{"message":"Reference does not exist"}'],
          [409, "", '{"message":"Merge conflict"}'],
          [204, "", null],
          [
            422,
            "",
            '{"message":"Validation Failed","errors":[{"resource":"Label","code":"already_exists","field":"name"}]}',
          ],
          [
            422,
            "",
            '{"message":"Validation Failed","errors":[{"code":"invalid","field":"color"}]}',
          ],
          [404, "", '{"message":"Label does not exist"}'],
          [422, "", '{"message":"Reference already exists"}'],
          // Read: at another sha, so the refusal stands.
          ok('{"object":{"sha":"elsewhere"}}'),
        ],
        (gh) =>
          Effect.gen(function* () {
            yield* gh.deleteBranch(repo(), "gone");
            yield* gh.deleteBranch(repo(), "gone");
            expect(yield* gh.mergeIntoBranch(repo(), "b", "h", "m")).toEqual(Option.none());
            expect(yield* gh.mergeIntoBranch(repo(), "b", "h", "m")).toEqual(Option.none());
            yield* gh.createLabel(repo(), { name: "mp", color: "0e8a16", description: "" });
            expect(
              (yield* Effect.flip(
                gh.createLabel(repo(), { name: "mp", color: "x", description: "" }),
              ))._tag,
            ).toBe("GitHubFailed");
            yield* gh.removeLabel(repo(), 7, "mp");
            expect((yield* Effect.flip(gh.createBranch(repo(), "b", "s")))._tag).toBe(
              "GitHubFailed",
            );
          }),
      );
      yield* effect;
    }),
  );

  // Not in the Rust suite: a write that creates something goes once; one that sets a state is
  // retried as a read is.
  it.effect("aWriteIsRetriedOnlyWhenARepeatIsHarmless", () =>
    Effect.gen(function* () {
      const once: ReadonlyArray<
        readonly [string, (gh: GitHub["Service"]) => Effect.Effect<unknown, unknown>]
      > = [
        ["createBranch", (gh) => gh.createBranch(repo(), "b", "s")],
        ["mergeIntoBranch", (gh) => gh.mergeIntoBranch(repo(), "b", "h", "m")],
        ["openDraftPr", (gh) => gh.openDraftPr(repo(), "h", "main", "t", "b")],
        ["approve", (gh) => gh.approve(repo(), 7, "h", "b")],
        ["rerunFailedJobs", (gh) => gh.rerunFailedJobs(repo(), "s", 1)],
      ];
      for (const [name, write] of once) {
        const { effect, calls } = withGitHub([[502, "", ""]], write);
        const e = yield* Effect.flip(effect);
        expect(e, name).toMatchObject({ _tag: "GitHubFailed" });
        expect((e as { reason: string }).reason, name).toContain("GitHub may have done it");
        expect(calls.length, name).toBe(1);
      }
      const retried: ReadonlyArray<
        readonly [string, (gh: GitHub["Service"]) => Effect.Effect<unknown, unknown>, Scripted]
      > = [
        ["deleteBranch", (gh) => gh.deleteBranch(repo(), "b"), [204, "", null]],
        ["fastForwardBranch", (gh) => gh.fastForwardBranch(repo(), "b", "s"), ok("{}")],
        [
          "createLabel",
          (gh) => gh.createLabel(repo(), { name: "mp", color: "c", description: "" }),
          [201, "", "{}"],
        ],
        ["addLabel", (gh) => gh.addLabel(repo(), 7, "mp"), ok("[]")],
        ["removeLabel", (gh) => gh.removeLabel(repo(), 7, "mp"), [204, "", null]],
        ["setBody", (gh) => gh.setBody(repo(), 7, "b"), ok("{}")],
        [
          "merge",
          (gh) => gh.merge(repo(), 7, "abc", "squash"),
          ok('{"status":"merged","details":{"sha":"m"}}'),
        ],
        [
          "mergeStatus",
          (gh) => gh.mergeStatus(repo(), 7, "abc", "u"),
          ok('{"status":"merged","details":{"sha":"m"}}'),
        ],
      ];
      for (const [name, write, answer] of retried) {
        // A merge's answer is confirmed by the PR, one request more.
        const confirm: ReadonlyArray<Scripted> = name.startsWith("merge")
          ? [ok(MERGED_AT_ABC)]
          : [];
        const { effect, calls } = withGitHub([[502, "", ""], answer, ...confirm], write);
        const exit = yield* passingTime(effect);
        expect(exit._tag, name).toBe("Success");
        expect(calls.length, name).toBe(2 + confirm.length);
      }
      // A comment is edited with retries, and posted once.
      const posted = withGitHub([ok("[]"), [502, "", ""]], (gh) =>
        gh.stickyComment(repo(), 7, "x", Option.none()),
      );
      expect((yield* Effect.flip(posted.effect))._tag).toBe("GitHubFailed");
      expect(posted.calls.length).toBe(2);
    }),
  );

  // Not in the Rust suite: the status comment by the id the caller kept.
  it.effect("aKnownStatusCommentIsEditedByItsId", () =>
    Effect.gen(function* () {
      const comment = (id: number, type = "Bot", pr = 7) =>
        JSON.stringify({
          id,
          user: { type },
          body: `${STICKY_MARKER}\nold`,
          issue_url: `https://api.github.com/repos/o/r/issues/${pr}`,
        });
      const { effect, lines } = withGitHub(
        [
          // Known, and there: read, then edited. No listing, which may not show it yet.
          ok(comment(77)),
          ok("{}"),
          // Known, but deleted: the listing finds none, so one is posted.
          [404, "", '{"message":"Not Found"}'],
          ok("[]"),
          [201, "", '{"id":88}'],
          // Known, but a user's: the listing finds MergeLoop's.
          ok(comment(77, "User")),
          ok(`[${comment(90)}]`),
          ok("{}"),
          // Known, but on another PR.
          ok(comment(77, "Bot", 8)),
          ok("[]"),
          [201, "", '{"id":91}'],
          // Known, read, then deleted before the edit.
          ok(comment(77)),
          [404, "", "{}"],
          ok(`[${comment(92)}]`),
          ok("{}"),
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.stickyComment(repo(), 7, "new", Option.some(77))).toBe(77);
            expect(yield* gh.stickyComment(repo(), 7, "new", Option.some(77))).toBe(88);
            expect(yield* gh.stickyComment(repo(), 7, "new", Option.some(77))).toBe(90);
            expect(yield* gh.stickyComment(repo(), 7, "new", Option.some(77))).toBe(91);
            expect(yield* gh.stickyComment(repo(), 7, "new", Option.some(77))).toBe(92);
          }),
      );
      yield* effect;
      expect(lines().slice(0, 5)).toEqual([
        "GET /repos/o/r/issues/comments/77",
        "PATCH /repos/o/r/issues/comments/77",
        "GET /repos/o/r/issues/comments/77",
        "GET /repos/o/r/issues/7/comments?per_page=100&page=1",
        "POST /repos/o/r/issues/7/comments",
      ]);
    }),
  );

  // Not in the Rust suite: no failure of any write holds the token.
  it.effect("noFailureOfAnyWriteHoldsTheToken", () =>
    Effect.gen(function* () {
      const all: ReadonlyArray<(gh: GitHub["Service"]) => Effect.Effect<unknown, unknown>> = [
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
        (gh) => gh.mergeStatus(repo(), 7, "abc", "u"),
        (gh) => gh.rerunFailedJobs(repo(), "s", 1),
        (gh) => gh.createBranch(repo(), "b", "s"),
        (gh) => gh.deleteBranch(repo(), "b"),
        (gh) => gh.fastForwardBranch(repo(), "b", "s"),
        (gh) => gh.mergeIntoBranch(repo(), "b", "h", "m"),
        (gh) => gh.openDraftPr(repo(), "h", "main", "t", "b"),
        (gh) => gh.createLabel(repo(), { name: "mp", color: "c", description: "" }),
        (gh) => gh.addLabel(repo(), 7, "mp"),
        (gh) => gh.removeLabel(repo(), 7, "mp"),
        (gh) => gh.stickyComment(repo(), 7, "x", Option.some(1)),
        (gh) => gh.setBody(repo(), 7, "b"),
        (gh) => gh.dismissReviewsMarked(repo(), 7, ["m"], "x"),
        (gh) => gh.approve(repo(), 7, "h", "b"),
      ];
      let failures = 0;
      for (const status of [401, 403, 410, 451]) {
        const fake = answeredBy(() => [status, "", '{"message":"no"}']);
        for (const write of all) {
          const exit = yield* Effect.exit(
            GitHub.use(write).pipe(Effect.provide(clientLayer(fake.http))),
          );
          if (exit._tag === "Failure") {
            failures++;
            expectNoSecret(exit.cause);
          }
        }
      }
      expect(failures).toBeGreaterThan(40);
    }),
  );
});
