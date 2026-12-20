// GraphQL's JSON of a PR and a repository, read as serde reads it in `crates/github/src/repo.rs`
// (`PullRequest`'s `Deserialize`, `from_node`, `queued`, `RepoSnapshot::from_parts`) and
// `codeowners.rs` (`from_repository`). A field serde requires fails the read when it is missing
// or of another type; one with `#[serde(default)]` reads as its default when missing.
import type { RepoConfig } from "@mergeloop/core";
import { Str, Trailers } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as CodeOwners from "../codeOwners.ts";
import {
  type Actor,
  checkCodeOwners,
  type LabelEvent,
  type LabelHistory,
  type PullRequest,
  type RepoSnapshot,
  type ReviewNode,
  type StandingReview,
} from "../pullRequest.ts";
import { arr, at, bool, isNull, type Json, need, obj, str, u64, WireError } from "./json.ts";

/** A required field of `node`, read by `read`, which gives `undefined` for the wrong type. */
const field = <A>(node: Json, key: string, read: (v: Json) => A | undefined): A => {
  const o = need(obj(node), `expected an object around \`${key}\``);
  if (!Object.hasOwn(o, key)) throw new WireError(`missing field \`${key}\``);
  return need(read(at(o, key)), `invalid type at \`${key}\``);
};

/** A `#[serde(default)]` field: missing reads as `fallback`; present, it must read. */
const defaulted = <A>(node: Json, key: string, read: (v: Json) => A | undefined, fallback: A): A =>
  Object.hasOwn(obj(node) ?? {}, key) ? field(node, key, read) : fallback;

/** `Option<T>`: `null` is none. serde reads a missing `Option` field as none too: `defaulted`. */
const option =
  <A>(read: (v: Json) => A | undefined) =>
  (v: Json): Option.Option<A> | undefined => {
    if (isNull(v)) return Option.none();
    const a = read(v);
    return a === undefined ? undefined : Option.some(a);
  };

/** `{ nodes: [...] }`, each node read by `read`. */
const nodes =
  <A>(read: (v: Json) => A | undefined) =>
  (v: Json): ReadonlyArray<A> | undefined => {
    const list = arr(field(v, "nodes", (n) => n));
    if (list === undefined) return undefined;
    const out: Array<A> = [];
    for (const n of list) out.push(need(read(n), "invalid node"));
    return out;
  };

const actor = (v: Json): Actor | undefined => {
  if (obj(v) === undefined) return undefined;
  return {
    login: field(v, "login", str),
    avatarUrl: field(v, "avatarUrl", str),
    typename: defaulted(v, "__typename", str, ""),
  };
};

const reviewNode = (v: Json): ReviewNode | undefined =>
  obj(v) === undefined
    ? undefined
    : {
        state: field(v, "state", str),
        author: defaulted(v, "author", option(actor), Option.none()),
        viewerDidAuthor: defaulted(v, "viewerDidAuthor", bool, false),
      };

/**
 * A writer's standing review: one counts only from a person. None of a deleted account, which
 * names no one, nor of an App or any other kind of author, whose login may equal a person's.
 */
const standingReview = (v: Json): ReadonlyArray<StandingReview> | undefined => {
  if (obj(v) === undefined) return undefined;
  const login = str(at(v, "author", "login"));
  const state = str(at(v, "state"));
  if (state === undefined) return undefined;
  return login === undefined || at(v, "author", "__typename") !== "User"
    ? []
    : [{ login, state, commit: Option.fromUndefinedOr(str(at(v, "commit", "oid"))) }];
};

/** `serde_json::from_value::<Actor>(...).ok()`: a team, which comes back as `{}`, is none. */
const tryActor = (v: Json): Actor | undefined => {
  try {
    return actor(v);
  } catch (e) {
    if (e instanceof WireError) return undefined;
    throw e;
  }
};

/** An item of the PR's timeline the read cannot take for an event of a named label. */
const UNREADABLE: LabelEvent = { kind: "unreadable" };

/**
 * Whether an event's `actor` is this App's bot, `bot` its login (`<slug>[bot]`): GraphQL names a
 * bot by its slug, and logins ignore ASCII case. With no `bot`, no event is the App's.
 */
const byBot = (v: Json, bot: string | undefined): boolean => {
  const login = str(at(v, "actor", "login"));
  if (bot === undefined || at(v, "actor", "__typename") !== "Bot" || login === undefined) {
    return false;
  }
  return Str.eqIgnoreAsciiCase(login, bot) || Str.eqIgnoreAsciiCase(`${login}[bot]`, bot);
};

/** Whether any of a PR node's label events was made by a bot: only then is the App's login needed. */
export const hasBotLabelEvent = (node: Json): boolean =>
  (arr(at(node, "labelEvents", "nodes")) ?? []).some((v) => at(v, "actor", "__typename") === "Bot");

/** A `LabeledEvent` or `UnlabeledEvent` of a named label at a time; anything else is unreadable. */
const labelEvent = (v: Json, bot: string | undefined): LabelEvent => {
  if (obj(v) === undefined) return UNREADABLE;
  const id = str(at(v, "id"));
  const placed = id === undefined || id === "" ? {} : { id };
  const typename = at(v, "__typename");
  const kind =
    typename === "LabeledEvent"
      ? "labeled"
      : typename === "UnlabeledEvent"
        ? "unlabeled"
        : undefined;
  const created = str(at(v, "createdAt"));
  const when = created === undefined ? Number.NaN : Date.parse(created);
  const label = str(at(v, "label", "name"));
  if (kind === undefined || !Number.isFinite(when) || label === undefined || label === "") {
    return { ...UNREADABLE, ...placed };
  }
  return { kind, label, at: when, ...placed, ...(byBot(v, bot) ? { byApp: true as const } : {}) };
};

/**
 * The PR's label events, never failing the read of the PR: a connection or list it cannot read
 * is one unreadable item, so the timeline says nothing it can be taken at.
 */
const labelEvents = (node: Json, bot: string | undefined): ReadonlyArray<LabelEvent> => {
  if (!Object.hasOwn(obj(node) ?? {}, "labelEvents")) return [];
  const list = arr(at(node, "labelEvents", "nodes"));
  return list === undefined ? [UNREADABLE] : list.map((v) => labelEvent(v, bot));
};

/** The count of all the PR's label events the answer gives, if it gives a whole number. */
const labelEventCount = (node: Json): { readonly labelEventCount?: number } => {
  const n = u64(at(node, "labelEvents", "totalCount"));
  return n === undefined ? {} : { labelEventCount: n };
};

/** A PR node's label events and their count: `LabelHistory`. */
export const readLabelHistory = (node: Json, bot?: string): LabelHistory => ({
  labelEvents: labelEvents(node, bot),
  ...labelEventCount(node),
});

/**
 * A PR node read, without its code owners checked: serde's `PullRequest`, and its label events,
 * those of `bot` (this App's login) marked the App's.
 */
export const readPullRequest = (node: Json, bot?: string): PullRequest => {
  need(obj(node), "a PR node is an object");
  const labelName = (l: Json) => (obj(l) === undefined ? undefined : field(l, "name", str));
  const filePath = (f: Json) => (obj(f) === undefined ? undefined : field(f, "path", str));
  const thread = (t: Json) => (obj(t) === undefined ? undefined : field(t, "isResolved", bool));
  const stack = (v: Json) =>
    obj(v) === undefined
      ? undefined
      : { number: field(v, "number", u64), baseRefName: field(v, "baseRefName", str) };
  const headRepository = (v: Json) =>
    obj(v) === undefined
      ? undefined
      : {
          nameWithOwner: field(v, "nameWithOwner", str),
          owner: { kind: field(at(v, "owner"), "__typename", str) },
        };
  const commits = field(node, "commits", (v) => v);
  // `fixes_in_commits` reads a `Value`: anything but a list of commits counts none.
  const fixMessages = (arr(at(node, "fixCommits", "nodes")) ?? [])
    .map((n) => str(at(n, "commit", "message")))
    .filter((m): m is string => m !== undefined);
  return {
    number: field(node, "number", u64),
    state: field(node, "state", str),
    title: field(node, "title", str),
    body: field(node, "body", str),
    isDraft: field(node, "isDraft", bool),
    isCrossRepository: field(node, "isCrossRepository", bool),
    reviewDecision: defaulted(node, "reviewDecision", option(str), Option.none()),
    baseRefName: field(node, "baseRefName", str),
    headRefName: field(node, "headRefName", str),
    headRefOid: field(node, "headRefOid", str),
    labels: field(node, "labels", nodes(labelName)),
    labelEvents: labelEvents(node, bot),
    ...labelEventCount(node),
    files: defaulted(node, "files", nodes(filePath), []),
    awaitsCodeOwner: false,
    fixCommits: Trailers.fixesUsed(fixMessages.reverse()),
    conflicting: Option.contains(
      defaulted(node, "mergeable", option(str), Option.none<string>()),
      "CONFLICTING",
    ),
    stack: defaulted(node, "stack", option(stack), Option.none()),
    maintainerCanModify: defaulted(node, "maintainerCanModify", bool, false),
    headRepository: defaulted(node, "headRepository", option(headRepository), Option.none()),
    unresolvedThreads: defaulted(
      node,
      "reviewThreads",
      (v) => nodes(thread)(v)?.filter((resolved) => !resolved).length,
      0,
    ),
    viewerDidAuthor: defaulted(node, "viewerDidAuthor", bool, false),
    details: {
      url: field(node, "url", str),
      createdAt: field(node, "createdAt", str),
      additions: field(node, "additions", u64),
      deletions: field(node, "deletions", u64),
      changedFiles: field(node, "changedFiles", u64),
      author: defaulted(node, "author", option(actor), Option.none()),
      latestOpinionatedReviews: field(node, "latestOpinionatedReviews", nodes(reviewNode)),
      standingReviews: defaulted(node, "standingReviews", nodes(standingReview), []).flat(),
      requestedReviewers: field(
        node,
        "reviewRequests",
        nodes((r) => r),
      ).flatMap((r) => {
        const a = tryActor(at(r, "requestedReviewer"));
        return a === undefined ? [] : [a];
      }),
      checks: Option.fromUndefinedOr(
        str(at(commits, "nodes", 0, "commit", "statusCheckRollup", "state")),
      ),
    },
  };
};

/** The code owners whose review the trunk's rules require, if they require one. */
export const codeOwnersFromRepository = (repo: Json): Option.Option<CodeOwners.CodeOwners> => {
  const rules = arr(at(repo, "defaultBranchRef", "rules", "nodes"));
  if (rules === undefined) return Option.none();
  const required = rules.some((r) => at(r, "parameters", "requireCodeOwnerReview") === true);
  const text = [0, 1, 2]
    .map((i) => str(at(repo, `codeowners${i}`, "text")))
    .find((t) => t !== undefined);
  const branch = str(at(repo, "defaultBranchRef", "name"));
  if (text === undefined || branch === undefined || !required) return Option.none();
  return Option.some(CodeOwners.parse(branch, text));
};

/**
 * A PR node with the code owners of the repository it came with: `PullRequest::from_node`. Its
 * label events of `bot`, this App's login, are the App's.
 */
export const fromNode = (node: Json, repository: Json, bot?: string): PullRequest =>
  checkCodeOwners(readPullRequest(node, bot), codeOwnersFromRepository(repository));

/** Whether a PR node is open with the label: in the snapshot. */
export const queued = (pr: Json, label: string): boolean =>
  at(pr, "state") === "OPEN" &&
  (arr(at(pr, "labels", "nodes"))?.some((l) => at(l, "name") === label) ?? false);

/** Rust's `Option` order: none first. */
const compareOption = <A>(a: A | undefined, b: A | undefined, cmp: (x: A, y: A) => number) =>
  a === undefined ? (b === undefined ? 0 : -1) : b === undefined ? 1 : cmp(a, b);

/** The snapshot of a repository and PR nodes: `RepoSnapshot::from_parts`. */
export const fromParts = (
  repository: Json,
  prs: ReadonlyArray<Json>,
  labels: RepoConfig.Labels,
  bot?: string,
): RepoSnapshot => {
  const r = repository;
  const labeled = prs
    .filter((pr) => queued(pr, labels.trigger))
    .sort(
      (a, b) =>
        compareOption(str(at(a, "createdAt")), str(at(b, "createdAt")), Str.compareCodePoints) ||
        compareOption(u64(at(a, "number")), u64(at(b, "number")), (x, y) => x - y),
    )
    .map((pr) => fromNode(pr, r, bot));
  const failed = prs.filter((pr) => queued(pr, labels.failed)).map((pr) => fromNode(pr, r, bot));
  const missingLabels = (
    [
      ["trigger", labels.trigger],
      ["priority", labels.priority],
      ["failed", labels.failed],
    ] as const
  )
    .filter(([alias]) => isNull(at(r, alias)))
    .map(([, name]) => name);
  const methods = [
    ["squash", "squashMergeAllowed"],
    ["rebase", "rebaseMergeAllowed"],
    ["merge", "mergeCommitAllowed"],
  ] as const;
  return {
    id: need(str(at(r, "id")), "repository.id"),
    defaultBranch: need(str(at(r, "defaultBranchRef", "name")), "default branch"),
    trunkSha: need(str(at(r, "defaultBranchRef", "target", "oid")), "trunk sha"),
    private: bool(at(r, "isPrivate")) ?? true,
    mergeMethod: (str(at(r, "viewerDefaultMergeMethod")) ?? "MERGE").toLowerCase(),
    mergeMethods: methods.filter(([, f]) => bool(at(r, f)) ?? true).map(([method]) => method),
    labeled,
    failed,
    missingLabels,
  };
};
