// Not in the Rust suite: how many HTTP requests each read makes on a representative fixture, so
// a change that adds requests shows here. A Durable Object caller has a hard limit per
// invocation; see the worst cases in the comments.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Tokens } from "../src/auth/Tokens.ts";
import * as Client from "../src/Client.ts";
import { GitHub } from "../src/GitHub.ts";
import { countRequests } from "../src/http/RequestCount.ts";
import { Reads } from "../src/Reads.ts";
import { answeredBy, type Call, repo, type Scripted } from "./support/fake.ts";

const PR = `{"number":7,"state":"OPEN","title":"t","body":"","isDraft":false,"isCrossRepository":false,"reviewDecision":null,"baseRefName":"main","headRefName":"b","headRefOid":"h","labels":{"nodes":[{"name":"mp"}]},"files":{"nodes":[]},"url":"u","createdAt":"c","additions":0,"deletions":0,"changedFiles":0,"author":null,"latestOpinionatedReviews":{"nodes":[]},"reviewRequests":{"nodes":[]},"commits":{"nodes":[]}}`;

/** One answer per endpoint, enough for each read to finish. */
const github = (call: Call): Scripted => {
  const p = call.path;
  const ok = (body: string): Scripted => [200, "", body];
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
  if (p.includes("/git/commits/")) return ok('{"tree":{"sha":"t"}}');
  if (p.includes("/pulls/")) return ok('{"merged":false,"body":"b"}');
  throw new Error(`no answer for ${p}`);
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
  ["changesUnder", (gh) => gh.changesUnder(repo(), 7, "x/"), 1],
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
  ["commitTree", (gh) => gh.commitTree(repo(), "c"), 1],
  ["prBody", (gh) => gh.prBody(repo(), 7), 1],
  ["unresolvedThreads", (gh) => gh.unresolvedThreads(repo(), 7), 1],
];

describe("request counts", () => {
  for (const [method, read, requests] of TABLE) {
    it.effect(`${method}Makes${requests}`, () =>
      Effect.gen(function* () {
        const { http, calls } = answeredBy(github);
        const layer = Client.layer.pipe(
          Layer.provide(Tokens.layerFixed(1, "t")),
          Layer.provide(http),
        );
        const [, n] = yield* countRequests(GitHub.use((gh) => Reads.use((r) => read(gh, r)))).pipe(
          Effect.provide(layer),
        );
        expect(n).toBe(requests);
        expect(calls.length).toBe(requests);
      }),
    );
  }
});
