import { describe, expect, it } from "@effect/vitest";
import { Trailers } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as CodeOwners from "../src/codeOwners.ts";
import * as PullRequest from "../src/pullRequest.ts";

/**
 * nebula#11186 before its approval: `reviewDecision` is empty, though `main` requires a code
 * owner's review and the PR changes an owned file. The Rust reads it from GraphQL's JSON.
 */
const UNREVIEWED: PullRequest.PullRequest = {
  number: 11186,
  state: "OPEN",
  title: "ci",
  body: "",
  isDraft: false,
  isCrossRepository: false,
  reviewDecision: Option.none(),
  baseRefName: "main",
  headRefName: "ci",
  headRefOid: "abc",
  labels: [],
  labelEvents: [],
  files: [".github/dependabot.yml"],
  awaitsCodeOwner: false,
  fixCommits: 0,
  conflicting: false,
  stack: Option.none(),
  maintainerCanModify: false,
  headRepository: Option.none(),
  unresolvedThreads: 0,
  viewerDidAuthor: false,
  details: { ...PullRequest.emptyPrDetails, additions: 1, changedFiles: 1 },
};
const OWNERS = Option.some(CodeOwners.parse("main", "/.github/ @joaquim-verges @jnsdls\n"));
const NO_OWNERS = Option.none<CodeOwners.CodeOwners>();

const read = (
  pr: PullRequest.PullRequest,
  owners: Option.Option<CodeOwners.CodeOwners> = OWNERS,
): PullRequest.PullRequest => PullRequest.checkCodeOwners(pr, owners);

const review = (state: string, viewerDidAuthor: boolean): PullRequest.ReviewNode => ({
  state,
  author: Option.none(),
  viewerDidAuthor,
});

describe("pullRequest", () => {
  it("aPrThatAwaitsACodeOwnerIsHeldThoughReviewDecisionIsEmpty", () => {
    const pr = read(UNREVIEWED);
    expect(PullRequest.holdReason(pr)).toEqual(Option.some({ kind: "review_required" }));
    expect(PullRequest.summary(pr).reviewDecision).toEqual(Option.some("REVIEW_REQUIRED"));
  });

  it("aPrAuthoredByItsSoleCodeOwnerIsNotHeld", () => {
    const soleOwner = Option.some(CodeOwners.parse("main", "/.github/ @joaquim-verges\n"));
    const bySoleOwner: PullRequest.PullRequest = {
      ...UNREVIEWED,
      details: {
        ...UNREVIEWED.details,
        author: Option.some({ login: "joaquim-verges", avatarUrl: "a", typename: "User" }),
      },
    };
    const pr = read(bySoleOwner, soleOwner);
    expect(PullRequest.holdReason(pr)).toEqual(Option.none());
    expect(PullRequest.summary(pr).reviewDecision).toEqual(Option.none());
  });

  /**
   * Whether the author's own approval may stand: GitHub takes none from them, so it stands only
   * while GitHub asks no approval before it merges.
   */
  it("anAuthorsOwnApprovalStandsOnlyWhereNoneIsRequired", () => {
    const byAda: PullRequest.PullRequest = {
      ...UNREVIEWED,
      details: {
        ...UNREVIEWED.details,
        author: Option.some({ login: "Ada", avatarUrl: "a", typename: "User" }),
      },
    };
    const required = { ...byAda, reviewDecision: Option.some("REVIEW_REQUIRED") };
    const cases: ReadonlyArray<readonly [PullRequest.PullRequest, boolean]> = [
      [read(byAda, NO_OWNERS), false],
      [read(required, NO_OWNERS), true],
      [read(byAda), true],
    ];
    for (const [pr, awaits] of cases) {
      expect(PullRequest.authoredBy(pr, "ada") && !PullRequest.authoredBy(pr, "bo")).toBe(true);
      expect(PullRequest.awaitsApproval(pr)).toBe(awaits);
    }
  });

  it("changesOnlyMergeloopAsksForAreNotGithubsHold", () => {
    const asked = (reviews: ReadonlyArray<PullRequest.ReviewNode>) =>
      read(
        {
          ...UNREVIEWED,
          reviewDecision: Option.some("CHANGES_REQUESTED"),
          details: { ...UNREVIEWED.details, latestOpinionatedReviews: reviews },
        },
        NO_OWNERS,
      );
    const ours = review("CHANGES_REQUESTED", true);
    const theirs = review("CHANGES_REQUESTED", false);
    const changes = Option.some({ kind: "changes_requested" });
    const cases = [
      [[ours], true, Option.none()],
      [[ours, theirs], true, changes],
      [[theirs], false, changes],
    ] as const;
    for (const [nodes, byUs, hold] of cases) {
      const pr = asked(nodes);
      expect(PullRequest.changesRequestedByViewer(pr)).toBe(byUs);
      expect(PullRequest.holdReason(pr)).toEqual(hold);
    }
  });

  it("theDefaultBranchCodeOwnersDoNotHoldAPrIntoAnotherBranch", () => {
    const pr = read({ ...UNREVIEWED, baseRefName: "release" });
    expect(PullRequest.holdReason(pr)).toEqual(Option.none());
  });

  /** The Rust reads the PR from GraphQL's JSON; here it is built as that read would leave it. */
  it("summaryReadsGraphql", () => {
    const pr: PullRequest.PullRequest = {
      ...UNREVIEWED,
      number: 7,
      title: "Fix it",
      reviewDecision: Option.some("APPROVED"),
      headRefName: "fix",
      labels: ["mergeloop"],
      files: ["src/a.rs"],
      // `fixCommits` nodes oldest first, read newest first.
      fixCommits: Trailers.fixesUsed(["Fix ci\n\nFixed-by: mergeloop, a", "the author's"]),
      details: {
        url: "https://github.com/o/r/pull/7",
        createdAt: "2026-10-01T00:00:00Z",
        additions: 3,
        deletions: 1,
        changedFiles: 2,
        author: Option.some({ login: "mergeloop", avatarUrl: "m", typename: "Bot" }),
        latestOpinionatedReviews: [
          {
            state: "APPROVED",
            author: Option.some({ login: "ann", avatarUrl: "a", typename: "" }),
            viewerDidAuthor: false,
          },
          review("CHANGES_REQUESTED", false),
        ],
        standingReviews: [],
        // The team asked, `{}`, is gone by now.
        requestedReviewers: [{ login: "bob", avatarUrl: "b", typename: "" }],
        checks: Option.some("PENDING"),
      },
    };
    const s = PullRequest.summary(pr);
    expect(Option.getOrThrow(s.author).bot).toBe(true);
    expect(s.headRef).toBe("fix");
    expect(s.reviews).toEqual([
      { reviewer: { login: "ann", avatarUrl: "a", bot: false }, state: "APPROVED" },
    ]);
    expect(s.requested).toEqual([{ login: "bob", avatarUrl: "b", bot: false }]);
    expect(s.checks).toEqual(Option.some("PENDING"));
    expect(s.fixes).toBe(1);
  });

  // Not in the Rust suite: the small predicates the loop reads.
  it("aStackedLayerMergesIntoItsStacksBase", () => {
    const layer = {
      ...UNREVIEWED,
      baseRefName: "layer-1",
      stack: Option.some({ number: 3, baseRefName: "main" }),
    };
    expect(PullRequest.mergesInto(layer)).toBe("main");
    expect(PullRequest.mergesInto(UNREVIEWED)).toBe("main");
    // So the trunk's code owners hold a layer above the bottom one too.
    expect(PullRequest.awaitsApproval(read(layer))).toBe(true);
    expect(PullRequest.isOpen(UNREVIEWED)).toBe(true);
    expect(PullRequest.hasLabel({ ...UNREVIEWED, labels: ["mergeloop"] }, "mergeloop")).toBe(true);
    expect(PullRequest.holdReason({ ...UNREVIEWED, isDraft: true })).toEqual(
      Option.some({ kind: "draft" }),
    );
    const approved = {
      ...UNREVIEWED,
      details: { ...UNREVIEWED.details, latestOpinionatedReviews: [review("APPROVED", true)] },
    };
    expect(PullRequest.approvedByViewer(approved)).toBe(true);
    expect(PullRequest.approvedByViewer(UNREVIEWED)).toBe(false);
  });
});
