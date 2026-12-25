// The GraphQL queries the reads send, byte for byte the Rust's: they were tuned against GitHub's
// node limits, and a query's cost depends on its lists. Each names its Rust source.
import { RepoConfig } from "@mergeloop/core";

/** `summary_fields!` in `crates/github/src/repo.rs`: what a PR shows on the dashboard. */
export const SUMMARY_FIELDS = `number state title body isDraft isCrossRepository reviewDecision baseRefName headRefName headRefOid labels(first: 100) { nodes { name } } stack { number baseRefName }
  maintainerCanModify headRepository { nameWithOwner owner { __typename } }
  url createdAt additions deletions changedFiles author { __typename login avatarUrl }
  viewerDidAuthor latestOpinionatedReviews(first: 20) { nodes { state viewerDidAuthor author { login avatarUrl } } }
  reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login avatarUrl } } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

/** How many of a PR's last label events a read returns: `LABEL_EVENTS_FIELDS`' `last`. */
export const LABEL_EVENTS = 20;

/**
 * Differs from the Rust on purpose: the PR's last label events, oldest first, which say when a
 * fork PR's label went on, who made each (`actor`), its node `id`, and how many label events the
 * PR has in all (`totalCount`), which places each event of the window in the PR's whole history.
 * What a deleted label leaves there is for a live check to record: an item the read cannot take
 * for an event of a named label reads as one it cannot tell.
 */
const labelEventsFields = (last: string) =>
  ` labelEvents: timelineItems(last: ${last}, itemTypes: [LABELED_EVENT, UNLABELED_EVENT]) { totalCount nodes { __typename ... on LabeledEvent { id createdAt actor { __typename login } label { name } } ... on UnlabeledEvent { id createdAt actor { __typename login } label { name } } } }`;

export const LABEL_EVENTS_FIELDS = labelEventsFields(String(LABEL_EVENTS));

/** The most label events one read of a PR's history returns: GitHub's page size. */
export const LABEL_HISTORY_MOST = 100;

/** A PR's last `$last` label events, as `LABEL_EVENTS_FIELDS` reads them, and their count. */
export const LABEL_HISTORY = `query($owner: String!, $name: String!, $number: Int!, $last: Int!) {
              repository(owner: $owner, name: $name) {
                pullRequest(number: $number) {${labelEventsFields("$last")} }
              }
            }`;

/** `PR_FIELDS` in `repo.rs`: a PR as the queue reads it, with its label events. */
export const PR_FIELDS = `${SUMMARY_FIELDS} mergeable fixCommits: commits(last: 7) { nodes { commit { message } } } files(first: 100) { nodes { path } } reviewThreads(first: 100) { nodes { isResolved } }${LABEL_EVENTS_FIELDS}`;

/** `FIELDS` in `crates/github/src/codeowners.rs`: the trunk's name, rules and CODEOWNERS. */
export const CODE_OWNERS_FIELDS = `defaultBranchRef { name rules(first: 50) { nodes { parameters { ... on PullRequestParameters { requireCodeOwnerReview } } } } }
  codeowners0: object(expression: "HEAD:.github/CODEOWNERS") { ... on Blob { text } }
  codeowners1: object(expression: "HEAD:CODEOWNERS") { ... on Blob { text } }
  codeowners2: object(expression: "HEAD:docs/CODEOWNERS") { ... on Blob { text } }`;

/** `Installation::snapshot_parts` in `repo.rs`: the repo and a page of its trigger-labeled PRs. */
export const SNAPSHOT = `query($owner: String!, $name: String!, $label: String!, $priority: String!, $failed: String!, $page: Int!, $after: String) {
              repository(owner: $owner, name: $name) {
                id
                isPrivate
                trigger: label(name: $label) { name }
                priority: label(name: $priority) { name }
                failed: label(name: $failed) { name }
                viewerDefaultMergeMethod
                squashMergeAllowed
                rebaseMergeAllowed
                mergeCommitAllowed
                defaultBranchRef { name target { oid } }
                ${CODE_OWNERS_FIELDS}
                pullRequests(states: OPEN, labels: [$label], first: $page, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
                  nodes { ${PR_FIELDS} }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }`;

/** The same, over the failed label's PRs: the Rust's `query.replace`. */
export const SNAPSHOT_FAILED = SNAPSHOT.replace("labels: [$label]", "labels: [$failed]");

/** `Installation::pull_request_node` in `repo.rs`. */
export const PULL_REQUEST_NODE = `query($owner: String!, $name: String!, $number: Int!) {
              repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${PR_FIELDS} } }
            }`;

/** The most standing reviews the single PR's read lists: the last of them. */
export const STANDING_REVIEWS_READ = 20;

/**
 * The latest review that approves or asks for changes of each person who may write to the repo,
 * the last 20 of them, with the commit each is of and its author's type: what a review's answer
 * is checked against. A review counts only from a person.
 * Only on the single-PR read, and not the Rust's.
 */
export const STANDING_REVIEWS = `standingReviews: latestOpinionatedReviews(last: ${STANDING_REVIEWS_READ}, writersOnly: true) { nodes { state author { __typename login } commit { oid } } }`;

/** `Installation::pull_request` in `repo.rs`, and the standing reviews (`STANDING_REVIEWS`). */
export const PULL_REQUEST = `query($owner: String!, $name: String!, $number: Int!) {
              repository(owner: $owner, name: $name) {
                pullRequest(number: $number) { ${PR_FIELDS} ${STANDING_REVIEWS} }
                ${CODE_OWNERS_FIELDS}
              }
            }`;

/** `Installation::unresolved_threads` in `repo.rs`. */
export const UNRESOLVED_THREADS = `query($owner: String!, $name: String!, $number: Int!) {
                  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
                    reviewThreads(first: 100) { nodes { isResolved } } } }
                }`;

/** `Installation::commit_messages` in `repo.rs`. */
export const COMMIT_MESSAGES = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
            repository(owner: $owner, name: $name) {
              pullRequest(number: $number) {
                commits(first: 100, after: $after) {
                  pageInfo { hasNextPage endCursor }
                  nodes { commit { message } }
                }
              }
            }
        }`;

/** `config_file_query` in `crates/github/src/files.rs`: each config path as `c0`, `c1`. */
export const CONFIG_FILE = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
          defaultBranchRef { name target { oid ... on Commit { ${RepoConfig.CONFIG_PATH_ALL.map(
            (at, i) =>
              `c${i}: file(path: ${JSON.stringify(RepoConfig.configPathPath(at))}) { object { ... on Blob { text } } }`,
          ).join(" ")} } } } } }`;
