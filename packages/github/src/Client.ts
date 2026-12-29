// The HTTP client: `GitHub` and `Reads` over GitHub's REST and GraphQL APIs, as one installation.
// `crates/github/src` and its mapping onto the queue's trait in `crates/mergepatrol/src/github.rs`.
//
// It needs an `HttpClient` (`FetchHttpClient.layer` on Workers), `Tokens`, and the `App`, which
// signs the two reads `rerunFailedJobs` makes as the App itself. Every HTTP request it sends, a
// retry, a redirect hop or a token mint too, counts in `RequestCount`: `countRequests` measures a
// call, and caps it.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { App } from "./auth/Tokens.ts";
import { GitHub } from "./GitHub.ts";
import { Api } from "./http/Api.ts";
import { Reads } from "./Reads.ts";
import * as C from "./reads/checks.ts";
import * as R from "./reads/repo.ts";
import { writes } from "./writes/index.ts";

const github = Layer.effect(
  GitHub,
  Effect.gen(function* () {
    const api = yield* Api;
    const app = yield* App;
    return GitHub.of({
      installationId: api.installationId,
      configFile: (repo) => R.configFile(api, repo),
      // A label event says who made it: this App's bot is the queue's own writes. Its login is
      // read once, and only when a bot made a label event the read shows.
      snapshot: (repo, labels) => R.snapshot(api, repo, labels, app.botLogin),
      pullRequest: (repo, number) => R.pullRequest(api, repo, number, app.botLogin),
      labelHistory: (repo, number, last) => R.labelHistory(api, repo, number, last, app.botLogin),
      stackLayers: (repo, stack) => R.stackLayers(api, repo, stack),
      branchSha: (repo, branch) => R.branchSha(api, repo, branch),
      pullHead: (repo, number) => R.pullHead(api, repo, number),
      behind: (repo, base, head) => R.behind(api, repo, base, head),
      diffId: (repo, base, head) => R.diffId(api, repo, base, head),
      commits: (repo, base, head) => R.commits(api, repo, base, head),
      awaitingApproval: (repo, sha) => R.awaitingApproval(api, repo, sha),
      changesMatching: (repo, number, patterns, ifCut) =>
        R.changesMatching(api, repo, number, patterns, ifCut),
      branchRules: (repo, branch) => C.branchRules(api, repo, branch),
      checks: (repo, sha) => C.checks(api, repo, sha),
      workflowsRunning: (repo, sha) => C.workflowsRunning(api, repo, sha),
      checkListing: (repo, sha) => C.checkListing(api, repo, sha),
      fixesUsed: (repo, number) => R.fixesUsed(api, repo, number),
      checkFailures: (repo, sha, names) => C.checkFailures(api, repo, sha, names),
      failedJobs: (repo, runId, names) => C.failedJobs(api, repo, runId, names),
      mergedAs: (repo, number, head) => R.mergedAs(api, repo, number, head),
      mergeState: (repo, number) => R.mergeState(api, repo, number),
      commitTree: (repo, sha) => R.commitTree(api, repo, sha),
      commit: (repo, sha) => R.commit(api, repo, sha),
      commitMessages: (repo, number) => R.commitMessages(api, repo, number),
      prBody: (repo, number) => R.prBody(api, repo, number),
      unresolvedThreads: (repo, number) => R.unresolvedThreads(api, repo, number),
      ...writes(api, app),
    });
  }),
);

const reads = Layer.effect(
  Reads,
  Api.useSync((api) =>
    Reads.of({
      configFile: (repo) => R.configFile(api, repo),
      snapshotParts: (repo, labels) => R.snapshotParts(api, repo, labels),
      pullRequestNode: (repo, number) => R.pullRequestNode(api, repo, number),
    }),
  ),
);

/** `GitHub` and `Reads` as the installation `Tokens` acts for. */
export const layer = Layer.mergeAll(github, reads).pipe(Layer.provide(Api.layer));
