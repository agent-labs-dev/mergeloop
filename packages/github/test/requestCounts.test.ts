// Not in the Rust suite: how many HTTP requests each read makes on a representative fixture, so
// a change that adds requests shows here. A Durable Object caller has a hard limit per
// invocation; see the worst cases in the comments.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GitHub } from "../src/GitHub.ts";
import { countRequests } from "../src/http/RequestCount.ts";
import { Reads } from "../src/Reads.ts";
import { answeredBy, type Call, clientLayer, repo, type Scripted } from "./support/fake.ts";

const PR = `{"number":7,"state":"OPEN","title":"t","body":"","isDraft":false,"isCrossRepository":false,"reviewDecision":null,"baseRefName":"main","headRefName":"b","headRefOid":"h","labels":{"nodes":[{"name":"mp"}]},"files":{"nodes":[]},"url":"u","createdAt":"c","additions":0,"deletions":0,"changedFiles":0,"author":null,"latestOpinionatedReviews":{"nodes":[]},"reviewRequests":{"nodes":[]},"commits":{"nodes":[]}}`;

/** One answer per endpoint, enough for each read to finish. */
const github = (call: Call): Scripted => {
  const p = call.path;
  const ok = (body: string): Scripted => [200, "", body];
  const write = writeAnswer(call);
  if (write !== undefined) return write;
  if (p === "/graphql") {
    const { query } = JSON.parse(call.body) as { query: string };
    if (query.includes("c0: file")) {
      return ok(
        '{"data":{"repository":{"defaultBranchRef":{"name":"main","target":{"oid":"t","c0":null,"c1":null}}}}}',
      );
    }
    if (query.includes("pullRequests(states: OPEN")) {
      return ok(
        `{"data":{"repository":{"id":"R","defaultBranchRef":{"name":"main","target":{"oid":"t"}},"pullRequests":{"nodes":[${PR}],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}}`,
      );
    }
    if (query.includes("commits(first: 100")) {
      return ok(
        '{"data":{"repository":{"pullRequest":{"commits":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}',
      );
    }
    if (query.includes("reviewThreads(first: 100) { nodes { isResolved } } } }")) {
      return ok('{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}');
    }
    return ok(`{"data":{"repository":{"pullRequest":${PR}}}}`);
  }
  if (p.includes("/check-runs?")) {
    return ok(
      '{"total_count":2,"check_runs":[{"id":1,"name":"gate","status":"completed","conclusion":"failure","check_suite":{"id":9},"app":{"slug":"github-actions"},"output":{"annotations_count":1}},{"id":2,"name":"shard","status":"completed","conclusion":"failure","check_suite":{"id":9},"app":{"slug":"github-actions"},"output":{}}]}',
    );
  }
  if (p.includes("/actions/runs?"))
    return ok(
      '{"total_count":1,"workflow_runs":[{"id":3,"workflow_id":4,"check_suite_id":9,"status":"completed","run_attempt":1}]}',
    );
  if (p.includes("/status?")) return ok('{"total_count":0,"statuses":[]}');
  if (p.includes("/annotations")) return ok("[]");
  if (p.endsWith("/logs")) return ok("##[error]failed");
  if (p.includes("/jobs?")) return ok('{"total_count":0,"jobs":[]}');
  if (p.includes("/rules/branches/")) return ok("[]");
  if (p.includes("/protection/")) return [404, "", "{}"];
  if (p.includes("/git/ref/")) return ok('{"object":{"sha":"s"}}');
  if (p.includes("/compare/"))
    return ok(
      '{"behind_by":0,"total_commits":0,"commits":[],"merge_base_commit":{"sha":"b"},"files":[]}',
    );
  if (p.includes("/stacks/")) return ok('{"pull_requests":[]}');
  if (p.includes("/files?")) return ok("[]");
  if (p.includes("/git/commits/"))
    return ok('{"tree":{"sha":"t"},"parents":[{"sha":"p"}],"message":"m"}');
  if (p.includes("/pulls/")) {
    return ok('{"merged":true,"head":{"sha":"abc"},"merge_commit_sha":"m","body":"b"}');
  }
  throw new Error(`no answer for ${p}`);
};

/** The writes' endpoints, one answer each. */
const writeAnswer = (call: Call): Scripted | undefined => {
  const p = call.path;
  const m = call.method;
  const ok = (body: string | null, status = 200): Scripted => [status, "", body];
  if (p.includes("/merge-async")) return ok('{"status":"merged","details":{"sha":"m"}}');
  if (p.endsWith("/rerun-failed-jobs")) return ok("{}", 201);
  if (p.endsWith("/git/refs")) return ok("{}", 201);
  if (p.includes("/git/refs/") && m === "DELETE") return ok(null, 204);
  if (p.includes("/git/refs/") && m === "PATCH") return ok("{}");
  if (p.endsWith("/merges")) return ok('{"sha":"m","commit":{"tree":{"sha":"t"}}}', 201);
  if (p.endsWith("/pulls") && m === "POST") return ok('{"number":12}', 201);
  if (p.endsWith("/labels") && m === "POST") return ok("[]", p.includes("/issues/") ? 200 : 201);
  if (p.includes("/labels/") && m === "DELETE") return ok(null, 204);
  if (p.includes("/issues/comments/") && m === "GET") {
    return ok(
      '{"id":77,"user":{"type":"Bot"},"body":"<!-- mergeloop:status -->\\nx","issue_url":"https://api.github.com/repos/o/r/issues/7"}',
    );
  }
  if (p.includes("/issues/comments/") && m === "PATCH") return ok("{}");
  if (p.endsWith("/pulls/7") && m === "PATCH") return ok("{}");
  if (p.includes("/reviews?")) {
    return ok(
      '[{"id":1,"state":"CHANGES_REQUESTED","body":"mark","user":{"login":"mergeloop[bot]","type":"Bot"}}]',
    );
  }
  if (p === "/app") return ok('{"slug":"mergeloop"}');
  if (p.endsWith("/dismissals")) return ok("{}");
  if (p.endsWith("/reviews") && m === "POST") return ok("{}");
  return undefined;
};

const labels = { trigger: "mp", priority: "mp:priority", failed: "mp:failed" };

/** Each read, its fixture, the requests measured, and the worst case on a large repository. */
const TABLE: ReadonlyArray<
  readonly [
    string,
    (gh: GitHub["Service"], r: Reads["Service"]) => Effect.Effect<unknown, unknown>,
    number,
  ]
> = [
  // 1 GraphQL query, always.
  ["configFile", (gh) => gh.configFile(repo()), 1],
  // 1 per 25 trigger-labeled PRs + 1 per 25 failed-labeled PRs; at least 2.
  ["snapshot", (gh) => gh.snapshot(repo(), labels), 2],
  ["snapshotParts", (_, r) => r.snapshotParts(repo(), labels), 2],
  ["pullRequestNode", (_, r) => r.pullRequestNode(repo(), 7), 1],
  ["pullRequest", (gh) => gh.pullRequest(repo(), 7), 1],
  ["stackLayers", (gh) => gh.stackLayers(repo(), 9), 1],
  ["branchSha", (gh) => gh.branchSha(repo(), "main"), 1],
  ["pullHead", (gh) => gh.pullHead(repo(), 7), 1],
  ["behind", (gh) => gh.behind(repo(), "a", "b"), 1],
  ["diffId", (gh) => gh.diffId(repo(), "a", "b"), 1],
  ["commits", (gh) => gh.commits(repo(), "a", "b"), 1],
  ["awaitingApproval", (gh) => gh.awaitingApproval(repo(), "s"), 1],
  // 1 per 100 files, at most 30.
  ["changesMatching", (gh) => gh.changesMatching(repo(), 7, ["x/"], true), 1],
  // Always 2.
  ["branchRules", (gh) => gh.branchRules(repo(), "main"), 2],
  // 1 per 100 check runs + (with an Actions run) 1 per 100 workflow runs + 1 per 100 statuses.
  ["checks", (gh) => gh.checks(repo(), "s"), 3],
  // 1 per 100 workflow runs.
  ["workflowsRunning", (gh) => gh.workflowsRunning(repo(), "s"), 1],
  // 1 per 100 check runs (all attempts) + 1 per 100 workflow runs.
  ["checkListing", (gh) => gh.checkListing(repo(), "s"), 2],
  // 1 per 100 commits on the PR.
  ["fixesUsed", (gh) => gh.fixesUsed(repo(), 7), 1],
  ["commitMessages", (gh) => gh.commitMessages(repo(), 7), 1],
  // The pages of `checks`, + per named check run: 1 annotations if any + 1 log if Actions,
  // + the same for at most 5 upstream jobs. Here: runs, workflow runs, gate's annotations and
  // log, shard's log, statuses.
  ["checkFailures", (gh) => gh.checkFailures(repo(), "s", ["gate"]), 6],
  // 1 per 100 jobs.
  ["failedJobs", (gh) => gh.failedJobs(repo(), 3, ["gate"]), 1],
  ["mergedAs", (gh) => gh.mergedAs(repo(), 7, "h"), 1],
  ["mergeState", (gh) => gh.mergeState(repo(), 7), 1],
  ["commitTree", (gh) => gh.commitTree(repo(), "c"), 1],
  ["commit", (gh) => gh.commit(repo(), "c"), 1],
  ["prBody", (gh) => gh.prBody(repo(), 7), 1],
  ["unresolvedThreads", (gh) => gh.unresolvedThreads(repo(), 7), 1],
  // The writes. Worst cases are in `GitHub.ts`.
  // The merge, and the PR, which confirms every `merged`.
  ["merge", (gh) => gh.merge(repo(), 7, "abc", "squash"), 2],
  ["mergeStatus", (gh) => gh.mergeStatus(repo(), 7, "abc", "u"), 2],
  ["rerunFailedJobs", (gh) => gh.rerunFailedJobs(repo(), "abc", 1), 1],
  ["createBranch", (gh) => gh.createBranch(repo(), "b", "s"), 1],
  ["deleteBranch", (gh) => gh.deleteBranch(repo(), "b"), 1],
  ["fastForwardBranch", (gh) => gh.fastForwardBranch(repo(), "b", "s"), 1],
  ["mergeIntoBranch", (gh) => gh.mergeIntoBranch(repo(), "b", "h", "m"), 1],
  ["openDraftPr", (gh) => gh.openDraftPr(repo(), "h", "main", "t", "b"), 1],
  ["createLabel", (gh) => gh.createLabel(repo(), { name: "mp", color: "c", description: "" }), 1],
  ["addLabel", (gh) => gh.addLabel(repo(), 7, "mp"), 1],
  ["removeLabel", (gh) => gh.removeLabel(repo(), 7, "mp"), 1],
  // With the id kept: read it, edit it.
  ["stickyComment", (gh) => gh.stickyComment(repo(), 7, "x", Option.some(77)), 2],
  ["setBody", (gh) => gh.setBody(repo(), 7, "b"), 1],
  // The reviews, the bot's login once, the dismissal.
  ["dismissReviewsMarked", (gh) => gh.dismissReviewsMarked(repo(), 7, ["mark"], "m"), 3],
  ["approve", (gh) => gh.approve(repo(), 7, "h", "b"), 1],
];

describe("request counts", () => {
  for (const [method, read, requests] of TABLE) {
    it.effect(`${method}Makes${requests}`, () =>
      Effect.gen(function* () {
        const { http, calls } = answeredBy(github);
        const layer = clientLayer(http);
        const [, n] = yield* countRequests(GitHub.use((gh) => Reads.use((r) => read(gh, r)))).pipe(
          Effect.provide(layer),
        );
        expect(n).toBe(requests);
        expect(calls.length).toBe(requests);
      }),
    );
  }
});
