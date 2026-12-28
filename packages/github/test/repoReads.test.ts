// The tests of `crates/github/src/repo.rs`, `files.rs` and `codeowners.rs` that exercise the
// reads, against the fake, with the Rust's fixtures verbatim; and the cases the seam's contracts
// name that the Rust suite does not test.

import { describe, expect, it } from "@effect/vitest";
import type { Hold, RepoConfig } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GitHub } from "../src/GitHub.ts";
import * as PullRequest from "../src/pullRequest.ts";
import { Reads } from "../src/Reads.ts";
import { COMPARE_FILES, commitsOf, diffIdOf } from "../src/wire/compare.ts";
import type { Json } from "../src/wire/json.ts";
import { codeOwnersFromRepository, readPullRequest } from "../src/wire/pullRequestNode.ts";
import { repo, type Scripted, serve } from "./support/fake.ts";

/** Runs `f` against the client, served `responses`; and the request lines it sent. */
const withGitHub = <A, E>(
  responses: ReadonlyArray<Scripted>,
  f: (gh: GitHub["Service"]) => Effect.Effect<A, E>,
) => {
  const fake = serve(responses);
  return { ...fake, effect: Effect.provide(GitHub.use(f), fake.layer) };
};

/** A labeled PR as the snapshot query returns it. */
const prNode = (number: number) =>
  `{"number":${number},"state":"OPEN","title":"t","body":"","isDraft":false,"isCrossRepository":false,"reviewDecision":null,"baseRefName":"main","headRefName":"b${number}","headRefOid":"h${number}","labels":{"nodes":[{"name":"mp"}]},"files":{"nodes":[]},"stack":null,"url":"u","createdAt":"2026-10-01T00:00:00Z","additions":0,"deletions":0,"changedFiles":0,"author":null,"latestOpinionatedReviews":{"nodes":[]},"reviewRequests":{"nodes":[]},"commits":{"nodes":[]}}`;

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

const snapshotPage = (numbers: ReadonlyArray<number>, next?: string) => {
  const pageInfo =
    next === undefined
      ? '{"hasNextPage":false,"endCursor":null}'
      : `{"hasNextPage":true,"endCursor":"${next}"}`;
  return `{"data":{"repository":{"id":"R","trigger":{"name":"mp"},"priority":null,"failed":{"name":"mp:failed"},"viewerDefaultMergeMethod":"SQUASH","defaultBranchRef":{"name":"main","target":{"oid":"t"}},"pullRequests":{"nodes":[${numbers.map(prNode).join(",")}],"pageInfo":${pageInfo}}}}}`;
};

const failedLabel = (page: string) => page.replaceAll('"name":"mp"', '"name":"mp:failed"');

const labels: RepoConfig.Labels = { trigger: "mp", priority: "mp:priority", failed: "mp:failed" };

/** nebula#11186 before its approval: `reviewDecision` is empty, though `main` requires a code
 * owner's review and the PR changes an owned file. */
const UNREVIEWED = `{"data":{"repository":{
        "pullRequest":{"number":11186,"state":"OPEN","title":"ci","body":"","isDraft":false,"isCrossRepository":false,
            "reviewDecision":null,"baseRefName":"main","headRefName":"ci","headRefOid":"abc",
            "labels":{"nodes":[]},"files":{"nodes":[{"path":".github/dependabot.yml"}]},
            "url":"","createdAt":"","additions":1,"deletions":0,"changedFiles":1,"author":null,
            "latestOpinionatedReviews":{"nodes":[]},"reviewRequests":{"nodes":[]},"commits":{"nodes":[]}},
        "defaultBranchRef":{"name":"main","rules":{"nodes":[{"parameters":{"requireCodeOwnerReview":true}},{"parameters":null}]}},
        "codeowners0":{"text":"/.github/ @joaquim-verges @jnsdls\\n"},"codeowners1":null,"codeowners2":null}}}`;

const OWNED = `"codeowners0":{"text":"/.github/ @joaquim-verges @jnsdls\\n"}`;

describe("repo reads", () => {
  it.effect("theSnapshotReadsEveryPageOfLabeledPrs", () =>
    Effect.gen(function* () {
      const { effect, calls } = withGitHub(
        [
          [200, "", snapshotPage(range(1, 101), "c1")],
          [200, "", snapshotPage(range(101, 103))],
          [200, "", failedLabel(snapshotPage(range(103, 203), "f1"))],
          [200, "", failedLabel(snapshotPage(range(203, 205)))],
        ],
        (gh) => gh.snapshot(repo(), labels),
      );
      const snap = yield* effect;
      expect(snap.labeled.map((p) => p.number)).toEqual(range(1, 103));
      expect(snap.failed.map((p) => p.number)).toEqual(range(103, 205));
      expect(snap.missingLabels).toEqual(["mp:priority"]);
      expect(calls.length).toBe(4);
      // Not in the Rust test: the pages it asked for, by cursor, and the failed label's query.
      const sent = calls.map((c) => JSON.parse(c.body));
      expect(sent.map((b) => b.variables.after)).toEqual([null, "c1", null, "f1"]);
      expect(sent.map((b) => b.variables.page)).toEqual([25, 25, 25, 25]);
      expect(sent[0].query).toContain("labels: [$label]");
      expect(sent[2].query).toContain("labels: [$failed]");
      expect(sent[0].query).toMatch(/^query\(.*\) \{ rateLimit \{ cost remaining resetAt \} /);
    }),
  );

  // Not in the Rust suite: the parts the cache keeps, by number, each once, the repository
  // without its PRs.
  it.effect("theSnapshotPartsAreByNumberEachOnce", () =>
    Effect.gen(function* () {
      const fake = serve([
        [200, "", snapshotPage([3, 1])],
        [200, "", failedLabel(snapshotPage([2, 3]))],
      ]);
      const parts = yield* Effect.provide(
        Reads.use((r) => r.snapshotParts(repo(), labels)),
        fake.layer,
      );
      expect(parts.prs.map((p) => (p as { number: number }).number)).toEqual([1, 2, 3]);
      expect(parts.repository).not.toHaveProperty("pullRequests");
      expect(parts.repository).toHaveProperty("id", "R");
    }),
  );

  it.effect("aPrThatAwaitsACodeOwnerIsHeldThoughReviewDecisionIsEmpty", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub([[200, "", UNREVIEWED]], (gh) => gh.pullRequest(repo(), 11186));
      const pr = yield* effect;
      expect(PullRequest.holdReason(pr)).toEqual(Option.some({ kind: "review_required" }));
      expect(PullRequest.summary(pr).reviewDecision).toEqual(Option.some("REVIEW_REQUIRED"));
    }),
  );

  it.effect("anAuthorsOwnApprovalStandsOnlyWhereNoneIsRequired", () =>
    Effect.gen(function* () {
      const byAda = UNREVIEWED.replace(
        '"author":null',
        '"author":{"__typename":"User","login":"Ada","avatarUrl":"a"}',
      );
      const unowned = byAda.replace(OWNED, '"codeowners0":null');
      const required = unowned.replace(
        '"reviewDecision":null',
        '"reviewDecision":"REVIEW_REQUIRED"',
      );
      for (const [body, awaits] of [
        [unowned, false],
        [required, true],
        [byAda, true],
      ] as const) {
        const { effect } = withGitHub([[200, "", body]], (gh) => gh.pullRequest(repo(), 11186));
        const pr = yield* effect;
        expect(PullRequest.authoredBy(pr, "ada") && !PullRequest.authoredBy(pr, "bo")).toBe(true);
        expect(PullRequest.awaitsApproval(pr), body).toBe(awaits);
      }
    }),
  );

  it.effect("changesOnlyMergeloopAsksForAreNotGithubsHold", () =>
    Effect.gen(function* () {
      const asked = (reviews: string) =>
        UNREVIEWED.replace(OWNED, '"codeowners0":null')
          .replace('"reviewDecision":null', '"reviewDecision":"CHANGES_REQUESTED"')
          .replace('"latestOpinionatedReviews":{"nodes":[]}', reviews);
      const ours = '{"state":"CHANGES_REQUESTED","viewerDidAuthor":true,"author":null}';
      const theirs = '{"state":"CHANGES_REQUESTED","viewerDidAuthor":false,"author":null}';
      const changes: Hold.Hold = { kind: "changes_requested" };
      for (const [nodes, byUs, hold] of [
        [`[${ours}]`, true, Option.none()],
        [`[${ours},${theirs}]`, true, Option.some(changes)],
        [`[${theirs}]`, false, Option.some(changes)],
      ] as const) {
        const reviews = `"latestOpinionatedReviews":{"nodes":${nodes}}`;
        const { effect } = withGitHub([[200, "", asked(reviews)]], (gh) =>
          gh.pullRequest(repo(), 11186),
        );
        const pr = yield* effect;
        expect(PullRequest.changesRequestedByViewer(pr), nodes).toBe(byUs);
        expect(PullRequest.holdReason(pr), nodes).toEqual(hold);
      }
    }),
  );

  it.effect("theSinglePrReadAsksEachWritersStandingReviewWithItsCommit", () =>
    Effect.gen(function* () {
      const standing = `"standingReviews":{"nodes":[${[
        '{"state":"APPROVED","author":{"__typename":"User","login":"ann"},"commit":{"oid":"c1"}}',
        '{"state":"CHANGES_REQUESTED","author":null,"commit":{"oid":"c2"}}',
        '{"state":"CHANGES_REQUESTED","author":{"__typename":"User","login":"bo"},"commit":null}',
        // A review counts only from a person: an App's, or any other kind of author's, is none.
        '{"state":"APPROVED","author":{"__typename":"Bot","login":"ann"},"commit":{"oid":"c3"}}',
        '{"state":"APPROVED","author":{"__typename":"Mannequin","login":"bo"},"commit":{"oid":"c4"}}',
        '{"state":"APPROVED","author":{"login":"cy"},"commit":{"oid":"c5"}}',
      ].join(",")}]}`;
      const body = UNREVIEWED.replace(
        '"latestOpinionatedReviews":{"nodes":[]}',
        `"latestOpinionatedReviews":{"nodes":[]},${standing}`,
      );
      const { effect, calls } = withGitHub([[200, "", body]], (gh) =>
        gh.pullRequest(repo(), 11186),
      );
      const pr = yield* effect;
      expect(pr.details.standingReviews).toEqual([
        { login: "ann", state: "APPROVED", commit: Option.some("c1") },
        { login: "bo", state: "CHANGES_REQUESTED", commit: Option.none() },
      ]);
      // A standing review with no state is no answer of GitHub's this read takes.
      const stateless = UNREVIEWED.replace(
        '"latestOpinionatedReviews":{"nodes":[]}',
        '"latestOpinionatedReviews":{"nodes":[]},"standingReviews":{"nodes":[{"author":{"login":"ann"}}]}',
      );
      const bad = withGitHub([[200, "", stateless]], (gh) =>
        Effect.flip(gh.pullRequest(repo(), 11186)),
      );
      expect((yield* bad.effect)._tag).toBe("GitHubFailed");
      // Nor a node that is none.
      const nothing = UNREVIEWED.replace(
        '"latestOpinionatedReviews":{"nodes":[]}',
        '"latestOpinionatedReviews":{"nodes":[]},"standingReviews":{"nodes":[null]}',
      );
      const none = withGitHub([[200, "", nothing]], (gh) =>
        Effect.flip(gh.pullRequest(repo(), 11186)),
      );
      expect((yield* none.effect)._tag).toBe("GitHubFailed");
      // Asked of writers, the last 20, on this read.
      expect(JSON.parse(calls[0]?.body ?? "{}").query).toContain(
        "standingReviews: latestOpinionatedReviews(last: 20, writersOnly: true) { nodes { state author { __typename login } commit { oid } } }",
      );
    }),
  );

  it.effect("theDefaultBranchCodeOwnersDoNotHoldAPrIntoAnotherBranch", () =>
    Effect.gen(function* () {
      const intoRelease = UNREVIEWED.replace('"baseRefName":"main"', '"baseRefName":"release"');
      const { effect } = withGitHub([[200, "", intoRelease]], (gh) =>
        gh.pullRequest(repo(), 11186),
      );
      expect(PullRequest.holdReason(yield* effect)).toEqual(Option.none());
    }),
  );

  it("summaryReadsGraphql", () => {
    const pr = readPullRequest({
      number: 7,
      state: "OPEN",
      title: "Fix it",
      body: "",
      isDraft: false,
      isCrossRepository: false,
      reviewDecision: "APPROVED",
      baseRefName: "main",
      headRefName: "fix",
      headRefOid: "abc",
      labels: { nodes: [{ name: "mergeloop" }] },
      files: { nodes: [{ path: "src/a.rs" }] },
      url: "https://github.com/o/r/pull/7",
      createdAt: "2026-10-01T00:00:00Z",
      additions: 3,
      deletions: 1,
      changedFiles: 2,
      author: { __typename: "Bot", login: "mergeloop", avatarUrl: "m" },
      latestOpinionatedReviews: {
        nodes: [
          { state: "APPROVED", author: { login: "ann", avatarUrl: "a" } },
          { state: "CHANGES_REQUESTED", author: null },
        ],
      },
      reviewRequests: {
        nodes: [{ requestedReviewer: { login: "bob", avatarUrl: "b" } }, { requestedReviewer: {} }],
      },
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
      fixCommits: {
        nodes: [
          { commit: { message: "the author's" } },
          { commit: { message: "Fix ci\n\nFixed-by: mergeloop, a" } },
        ],
      },
    });
    const s = PullRequest.summary(pr);
    expect(Option.getOrThrow(s.author).bot).toBe(true);
    expect(s.headRef).toBe("fix");
    expect(s.reviews).toEqual([
      { reviewer: { login: "ann", avatarUrl: "a", bot: false }, state: "APPROVED" },
    ]);
    expect(s.requested).toEqual([{ login: "bob", avatarUrl: "b", bot: false }]);
    // Not asked by this read: no standing reviews.
    expect(pr.details.standingReviews).toEqual([]);
    expect(s.checks).toEqual(Option.some("PENDING"));
    expect(s.fixes).toBe(1);
  });

  // Not in the Rust suite: a field serde requires fails the read; one it defaults does not.
  it("aPrNodeReadsAsSerdeReadsIt", () => {
    const node = JSON.parse(prNode(7)) as { [k: string]: Json };
    const { files: _files, stack: _stack, ...bare } = node;
    const pr = readPullRequest(bare);
    expect(pr.files).toEqual([]);
    expect(pr.stack).toEqual(Option.none());
    expect(pr.conflicting).toBe(false);
    expect(readPullRequest({ ...node, mergeable: "CONFLICTING" }).conflicting).toBe(true);
    expect(
      readPullRequest({
        ...node,
        reviewThreads: { nodes: [{ isResolved: true }, { isResolved: false }] },
      }).unresolvedThreads,
    ).toBe(1);
    const { title: _title, ...untitled } = node;
    expect(() => readPullRequest(untitled)).toThrow("missing field `title`");
    expect(() => readPullRequest({ ...node, body: null })).toThrow("`body`");
  });

  const compare = (files: Json): Json => ({ behind_by: 0, files });
  const file = (name: string, patch: string): Json => ({
    filename: name,
    status: "modified",
    changes: 2,
    patch,
  });

  it.effect("aRestackThatMovesALayersLinesKeepsItsDiffId", () =>
    Effect.gen(function* () {
      const id = (c: Json) => Effect.promise(() => diffIdOf(c));
      const at12 = yield* id(compare([file("a.rs", "@@ -12,2 +12,2 @@ fn f\n-old\n+new")]));
      const at40 = yield* id(compare([file("a.rs", "@@ -40,2 +40,2 @@ fn f\n-old\n+new")]));
      expect(at12).toBeDefined();
      expect(at12).toBe(at40);
      const other = yield* id(compare([file("a.rs", "@@ -12,2 +12,2 @@ fn f\n-old\n+newer")]));
      expect(at12, "a changed line").not.toBe(other);
      const elsewhere = yield* id(compare([file("b.rs", "@@ -12,2 +12,2 @@ fn f\n-old\n+new")]));
      expect(at12, "another file").not.toBe(elsewhere);
      // The context places the edit: the same lines put elsewhere in the file are another
      // change, so a change in the context is reviewed again, as it may be one.
      const here = yield* id(compare([file("a.rs", "@@ -12,3 +12,3 @@\n read();\n-old\n+new")]));
      const there = yield* id(compare([file("a.rs", "@@ -40,3 +40,3 @@\n delete();\n-old\n+new")]));
      expect(here, "the same lines elsewhere").not.toBe(there);
    }),
  );

  // Not in the Rust suite: the id is the Rust's, byte for byte, for a diff it hashed.
  it.effect("aDiffIdIsTheRustsSha256", () =>
    Effect.gen(function* () {
      const id = yield* Effect.promise(() =>
        diffIdOf(compare([file("a.rs", "@@ -12,2 +12,2 @@ fn f\n-old\n+new")])),
      );
      // sha256 of "a.rs\0\0modified\0\0@@ fn f\n-old\n+new\n\0".
      const bytes = new TextEncoder().encode("a.rs\0\0modified\0\0@@ fn f\n-old\n+new\n\0");
      const want = Buffer.from(
        yield* Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)),
      ).toString("hex");
      expect(id).toBe(want);
    }),
  );

  it.effect("aDiffGithubDoesNotShowWholeHasNoId", () =>
    Effect.gen(function* () {
      const id = (c: Json) => Effect.promise(() => diffIdOf(c));
      const binary = (sha: string): Json => ({
        filename: "a.png",
        status: "modified",
        changes: 0,
        sha,
      });
      const renamed: Json = {
        filename: "b.rs",
        previous_filename: "a.rs",
        status: "renamed",
        changes: 0,
        sha: "s",
      };
      const one = yield* id(compare([binary("1"), renamed]));
      expect(one).toBeDefined();
      expect(one, "another image").not.toBe(yield* id(compare([binary("2"), renamed])));
      const large: Json = { filename: "big.rs", status: "modified", changes: 9000 };
      expect(yield* id(compare([large]))).toBeUndefined();
      const many = Array.from({ length: COMPARE_FILES }, (_, i) => file(`${i}.rs`, "+x"));
      expect(yield* id(compare(many))).toBeUndefined();
    }),
  );

  /** A compare from `base` of `commits`, as (sha, parents), listed in the order given. */
  const compareOf = (
    base: string,
    commits: ReadonlyArray<readonly [string, ReadonlyArray<string>]>,
  ) => ({
    merge_base_commit: { sha: base },
    total_commits: commits.length,
    commits: commits.map(([sha, parents]) => ({ sha, parents: parents.map((p) => ({ sha: p })) })),
  });

  it("aLineOfCommitsReadsOldestFirstWhateverOrderGithubListsThemIn", () => {
    const listed = compareOf("b", [
      ["2", ["1"]],
      ["1", ["b"]],
      ["3", ["2"]],
    ]);
    expect(commitsOf(listed)).toEqual(["1", "2", "3"]);
    expect(commitsOf(compareOf("b", []))).toEqual([]);
  });

  it("commitsThatAreNotOneLineReadAsNone", () => {
    const merge = compareOf("b", [
      ["1", ["b"]],
      ["m", ["1", "t"]],
    ]);
    expect(commitsOf(merge), "a merge").toBeUndefined();
    const fork = compareOf("b", [
      ["1", ["b"]],
      ["2", ["b"]],
    ]);
    expect(commitsOf(fork), "two lines").toBeUndefined();
    expect(commitsOf(compareOf("b", [["1", ["x"]]])), "not from the base").toBeUndefined();
    const some = { ...compareOf("b", [["1", ["b"]]]), total_commits: 300 };
    expect(commitsOf(some), "GitHub listed only some").toBeUndefined();
  });

  const answer = (current?: string, legacy?: string) => {
    const f = (t?: string) => (t === undefined ? null : { object: { text: t } });
    return JSON.stringify({
      data: {
        repository: {
          defaultBranchRef: { name: "main", target: { oid: "abc", c0: f(current), c1: f(legacy) } },
        },
      },
    });
  };

  it.effect("theConfigFileIsAtTheNewPathBeforeTheOld", () =>
    Effect.gen(function* () {
      const found = (c?: string, l?: string) =>
        Effect.map(
          withGitHub([[200, "", answer(c, l)]], (gh) => gh.configFile(repo())).effect,
          (f) => [f.at, Option.getOrUndefined(f.text)],
        );
      expect(yield* found()).toEqual(["current", undefined]);
      expect(yield* found(undefined, "old")).toEqual(["legacy", "old"]);
      expect(yield* found("new", "old")).toEqual(["current", "new"]);
      const { effect, calls } = withGitHub([[200, "", answer()]], (gh) => gh.configFile(repo()));
      yield* effect;
      expect(JSON.parse(calls[0]?.body ?? "").query).toContain(
        'c1: file(path: ".mergepatrol/mergepatrol.yml")',
      );
    }),
  );

  // Not in the Rust suite: a repo GitHub cannot show is not found; a missing file is `None`.
  it.effect("aMissingRepoHasNoConfigFile", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [[200, "", '{"data":{"repository":null},"errors":[{"type":"NOT_FOUND"}]}']],
        (gh) => gh.configFile(repo()),
      );
      expect((yield* Effect.flip(effect))._tag).toBe("GitHubNotFound");
      const empty = withGitHub(
        [[200, "", '{"data":{"repository":{"defaultBranchRef":null}}}']],
        (gh) => gh.configFile(repo()),
      );
      expect((yield* Effect.flip(empty.effect))._tag).toBe("GitHubFailed");
    }),
  );

  it("onlyARuleThatRequiresCodeOwnersReadsThem", () => {
    const repository = (required: boolean): Json => ({
      defaultBranchRef: {
        name: "main",
        rules: {
          nodes: [{ parameters: null }, { parameters: { requireCodeOwnerReview: required } }],
        },
      },
      codeowners0: null,
      codeowners1: { text: "* @ann" },
      codeowners2: null,
    });
    expect(Option.isSome(codeOwnersFromRepository(repository(true)))).toBe(true);
    expect(Option.isNone(codeOwnersFromRepository(repository(false)))).toBe(true);
  });

  // The seam's trap: a missing branch that prefixes others answers 200 with an array.
  it.effect("aBranchGithubAnswersWithAnArrayOfPrefixesIsNotFound", () =>
    Effect.gen(function* () {
      const prefixes = JSON.stringify([
        { ref: "refs/heads/feat/a", object: { sha: "1" } },
        { ref: "refs/heads/feat/b", object: { sha: "2" } },
      ]);
      const { effect, lines } = withGitHub(
        [
          [200, "", '{"ref":"refs/heads/main","object":{"sha":"abc","type":"commit"}}'],
          [200, "", prefixes],
          [404, "", '{"message":"Not Found"}'],
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.branchSha(repo(), "main")).toBe("abc");
            expect(yield* Effect.flip(gh.branchSha(repo(), "feat"))).toMatchObject({
              _tag: "GitHubNotFound",
              what: "ref heads/feat",
            });
            expect((yield* Effect.flip(gh.branchSha(repo(), "gone")))._tag).toBe("GitHubNotFound");
          }),
      );
      yield* effect;
      expect(lines()).toEqual([
        "GET /repos/o/r/git/ref/heads/main",
        "GET /repos/o/r/git/ref/heads/feat",
        "GET /repos/o/r/git/ref/heads/gone",
      ]);
    }),
  );

  // Not in the Rust suite: the other REST reads, their requests and their answers.
  it.effect("theRestReadsAskAndReadAsTheRustDoes", () =>
    Effect.gen(function* () {
      const { effect, lines } = withGitHub(
        [
          [200, "", '{"object":{"sha":"ph"}}'],
          [200, "", '{"behind_by":2}'],
          [200, "", JSON.stringify(compareOf("b", [["1", ["b"]]]))],
          [200, "", '{"total_count":1,"workflow_runs":[{}]}'],
          [
            200,
            "",
            '{"pull_requests":[{"number":1,"state":"open"},{"number":2,"state":"open"},{"number":3,"state":"merged"}]}',
          ],
          [200, "", '{"merged":true,"head":{"sha":"abc"},"merge_commit_sha":"m1"}'],
          [200, "", '{"merged":true,"head":{"sha":"other"},"merge_commit_sha":"m1"}'],
          [200, "", '{"tree":{"sha":"tr"}}'],
          [200, "", '{"body":null}'],
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.pullHead(repo(), 7)).toBe("ph");
            expect(yield* gh.behind(repo(), "main", "h")).toBe(true);
            expect(yield* gh.commits(repo(), "main", "h")).toEqual(Option.some(["1"]));
            expect(yield* gh.awaitingApproval(repo(), "abc")).toBe(true);
            expect(yield* gh.stackLayers(repo(), 9)).toEqual([1, 2]);
            expect(yield* gh.mergedAs(repo(), 7, "abc")).toEqual(Option.some("m1"));
            expect(yield* gh.mergedAs(repo(), 7, "abc")).toEqual(Option.none());
            expect(yield* gh.commitTree(repo(), "c")).toBe("tr");
            expect(yield* gh.prBody(repo(), 7)).toBe("");
          }),
      );
      yield* effect;
      expect(lines()).toEqual([
        "GET /repos/o/r/git/ref/pull/7/head",
        "GET /repos/o/r/compare/main...h",
        "GET /repos/o/r/compare/main...h",
        "GET /repos/o/r/actions/runs?head_sha=abc&status=action_required&per_page=1",
        "GET /repos/o/r/stacks/9",
        "GET /repos/o/r/pulls/7",
        "GET /repos/o/r/pulls/7",
        "GET /repos/o/r/git/commits/c",
        "GET /repos/o/r/pulls/7",
      ]);
    }),
  );

  // Not in the Rust suite: REST's `merged` answers, whatever head the pull shows; a pull without
  // it fails, never "not merged".
  it.effect("mergeStateTakesRestsMergedAndRecordsTheHead", () =>
    Effect.gen(function* () {
      const { effect, lines } = withGitHub(
        [
          [200, "", '{"merged":true,"head":{"sha":"new"},"merge_commit_sha":null}'],
          [200, "", '{"merged":false,"head":{"sha":"old"},"merge_commit_sha":"m1"}'],
          [200, "", '{"head":{"sha":"old"}}'],
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.mergeState(repo(), 7)).toEqual({ merged: true, head: "new" });
            expect(yield* gh.mergeState(repo(), 7)).toEqual({ merged: false, head: "old" });
            const lacking = yield* Effect.flip(gh.mergeState(repo(), 7));
            expect(lacking._tag).toBe("GitHubFailed");
          }),
      );
      yield* effect;
      expect(lines()).toEqual([
        "GET /repos/o/r/pulls/7",
        "GET /repos/o/r/pulls/7",
        "GET /repos/o/r/pulls/7",
      ]);
    }),
  );

  // Not in the Rust suite: the PR's files page by page, until one matches, or a short page.
  it.effect("changesMatchingReadsPagesUntilItFindsOne", () =>
    Effect.gen(function* () {
      const page = (prefix: string, n: number) =>
        JSON.stringify(Array.from({ length: n }, (_, i) => ({ filename: `${prefix}/${i}.ts` })));
      const { effect, lines } = withGitHub(
        [
          [200, "", page("src", 100)],
          [200, "", JSON.stringify([{ filename: "x.ts", previous_filename: "infra/x.ts" }])],
          [200, "", page("src", 3)],
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.changesMatching(repo(), 7, ["infra/**"], true)).toBe(true);
            expect(yield* gh.changesMatching(repo(), 7, ["infra/**"], true)).toBe(false);
          }),
      );
      yield* effect;
      expect(lines()).toEqual([
        "GET /repos/o/r/pulls/7/files?per_page=100&page=1",
        "GET /repos/o/r/pulls/7/files?per_page=100&page=2",
        "GET /repos/o/r/pulls/7/files?per_page=100&page=1",
      ]);
    }),
  );

  // Not in the Rust suite: the commit messages by cursor, and the fixes they show.
  it.effect("commitMessagesReadEveryPageByCursor", () =>
    Effect.gen(function* () {
      const page = (messages: ReadonlyArray<string>, next?: string) =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                commits: {
                  pageInfo: { hasNextPage: next !== undefined, endCursor: next ?? null },
                  nodes: messages.map((message) => ({ commit: { message } })),
                },
              },
            },
          },
        });
      const fix = "Fix ci\n\nFixed-by: mergeloop, a";
      const { effect, calls } = withGitHub(
        [
          [200, "", page(["the author's"], "c1")],
          [200, "", page([fix, fix])],
          [200, "", page(["the author's"], "c1")],
          [200, "", page([fix])],
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.commitMessages(repo(), 7)).toEqual(["the author's", fix, fix]);
            expect(yield* gh.fixesUsed(repo(), 7)).toBe(1);
          }),
      );
      yield* effect;
      expect(calls.map((c) => JSON.parse(c.body).variables.after)).toEqual([
        null,
        "c1",
        null,
        "c1",
      ]);
    }),
  );

  // Not in the Rust suite: unresolved threads, and a PR that is not there.
  it.effect("unresolvedThreadsCountsTheFirst100", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [
          [
            200,
            "",
            '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[{"isResolved":false},{"isResolved":true},{"isResolved":false}]}}}}}',
          ],
          [
            200,
            "",
            '{"data":{"repository":{"pullRequest":null}},"errors":[{"type":"NOT_FOUND","message":"Could not resolve to a PullRequest with the number of 8."}]}',
          ],
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.unresolvedThreads(repo(), 7)).toBe(2);
            expect((yield* Effect.flip(gh.unresolvedThreads(repo(), 8)))._tag).toBe(
              "GitHubNotFound",
            );
          }),
      );
      yield* effect;
    }),
  );

  // Not in the Rust suite: a commit as Git has it, read by its sha.
  it.effect("aCommitIsItsTreeItsParentsInOrderAndItsMessage", () =>
    Effect.gen(function* () {
      // As GitHub's Git Data API answers, trimmed of its links and signature.
      const merge = JSON.stringify({
        sha: "c3",
        node_id: "C_kwDO",
        author: { name: "a", email: "a@example.test", date: "2026-12-01T00:00:00Z" },
        committer: { name: "a", email: "a@example.test", date: "2026-12-01T00:00:00Z" },
        tree: { sha: "t3", url: "u" },
        message: "Run the checks again\n\nThe agent found nothing to fix in the code.",
        parents: [
          { sha: "p1", url: "u", html_url: "h" },
          { sha: "p2", url: "u", html_url: "h" },
        ],
        verification: { verified: false, reason: "unsigned" },
      });
      const root = '{"sha":"c0","tree":{"sha":"t0"},"message":"","parents":[]}';
      const { effect, lines } = withGitHub(
        [
          [200, "", merge],
          [200, "", root],
          [200, "", '{"sha":"c4","tree":{"sha":"t4"},"parents":[{"sha":"p"}]}'],
          [200, "", '{"sha":"c5","tree":{"sha":"t5"},"message":"m","parents":[{}]}'],
          [404, "", '{"message":"Not Found"}'],
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.commit(repo(), "c3")).toEqual({
              tree: "t3",
              parents: ["p1", "p2"],
              message: "Run the checks again\n\nThe agent found nothing to fix in the code.",
            });
            expect(yield* gh.commit(repo(), "c0")).toEqual({
              tree: "t0",
              parents: [],
              message: "",
            });
            // A commit GitHub answers without its message or a parent's sha is no answer.
            expect((yield* Effect.flip(gh.commit(repo(), "c4")))._tag).toBe("GitHubFailed");
            expect((yield* Effect.flip(gh.commit(repo(), "c5")))._tag).toBe("GitHubFailed");
            expect((yield* Effect.flip(gh.commit(repo(), "c6")))._tag).toBe("GitHubNotFound");
          }),
      );
      yield* effect;
      expect(lines()).toEqual([
        "GET /repos/o/r/git/commits/c3",
        "GET /repos/o/r/git/commits/c0",
        "GET /repos/o/r/git/commits/c4",
        "GET /repos/o/r/git/commits/c5",
        "GET /repos/o/r/git/commits/c6",
      ]);
    }),
  );

  // Not in the Rust suite: the read cache's PR node, and one GitHub does not have.
  it.effect("aPrNodeIsGithubsJsonAndAMissingOneIsNotFound", () =>
    Effect.gen(function* () {
      const fake = serve([
        [200, "", `{"data":{"repository":{"pullRequest":${prNode(7)}}}}`],
        [200, "", '{"data":{"repository":{"pullRequest":null}}}'],
      ]);
      yield* Effect.provide(
        Reads.use((r) =>
          Effect.gen(function* () {
            expect(yield* r.pullRequestNode(repo(), 7)).toEqual(JSON.parse(prNode(7)));
            expect((yield* Effect.flip(r.pullRequestNode(repo(), 8)))._tag).toBe("GitHubNotFound");
          }),
        ),
        fake.layer,
      );
    }),
  );
});
