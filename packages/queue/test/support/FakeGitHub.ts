// GitHub as the queue sees it: `Fake` and `State` of `crates/mergepatrol/src/queue/loop_tests.rs`,
// ported whole, the parts this slice does not use too. It is the encoding of how GitHub
// behaves. Where the TypeScript `GitHub` contract differs from the Rust trait, it follows the
// contract, and says so.
import type { CheckFailure, PrNumber, RepoConfig } from "@mergeloop/core";
import {
  Checks,
  GitHub,
  GitHubBudgetExceeded,
  type GitHubError,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  PullRequest,
} from "@mergeloop/github";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export const TRIGGER = "mergeloop";
export const FAILED = "mergeloop:failed";

export type CheckState = Checks.CheckState;
export type CheckMap = Map<string, CheckState>;

/**
 * A change to GitHub that runs on the next `checks` call, before it answers: how a test changes
 * GitHub while a job waits for checks. It may return an Effect, as one that reads the store.
 */
export type Action = (s: State) => void | Effect.Effect<void, unknown>;

/**
 * What a deleted label leaves on a PR's timeline, each way GitHub's schema allows until a live
 * check records which: its events `dropped`, `kept` under its name, a `null` item in each place,
 * or each `unnamed` (no label). The client reads the last two as items it cannot tell.
 */
export type DeletedLabelEvents = "dropped" | "kept" | "null" | "unnamed";

/** What the next merge does instead of answering: Rust's `MergeHang`. */
export type MergeHang = "merged" | "pending";

/**
 * The merge never answered: the step that asked is cut short, as a restart does, the Rust's
 * `std::future::pending()`. The driver takes it for an eviction.
 */
export class Hung extends Error {
  constructor() {
    super("the merge never answered");
  }
}

const fail = (reason: string): Effect.Effect<never, GitHubError> =>
  Effect.fail(new GitHubFailed({ reason }));
const notFound = (what: string, pr?: number): Effect.Effect<never, GitHubError> =>
  Effect.fail(new GitHubNotFound(pr === undefined ? { what } : { what, pr }));

/** `BTreeMap` order of a map's keys: code point order. */
const sorted = <V>(m: ReadonlyMap<string, V>): Map<string, V> =>
  new Map([...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type Pr = Mutable<PullRequest.PullRequest>;

export class State {
  /** Runs once, as the next merge lands. */
  onMerge: Option.Option<Action> = Option.none();
  /** The config file on the trunk. */
  config: Option.Option<string> = Option.none();
  private = false;
  /** The repo's GraphQL node id, as GitHub names it across the deployment. */
  repoNodeId = "R";
  trunk = "trunk-0";
  branches = new Map<string, string>();
  prs = new Map<PrNumber, Pr>();
  /** The PR API lags behind a branch update for this many reads, as GitHub's does. */
  lagReads = 0;
  stale = new Map<PrNumber, [string, number]>();
  /**
   * PRs the snapshot shows as they were when frozen, open, with their labels and head then, for
   * this many snapshots: a GraphQL replica lagging behind a push, a label write or a merge. The
   * snapshot is two queries, of the trigger label and of the failed one, each of which may lag.
   */
  frozen = new Map<PrNumber, [Pr, number, "both" | "labeled" | "failed"]>();
  /** A stack's layers as a lagging read lists them, for this many reads. */
  staleStacks = new Map<PrNumber, [Array<PrNumber>, number]>();
  /** The next snapshots list their PRs in reverse order: GitHub promises none. */
  unsortedSnapshots = 0;
  /** The pull ref lags behind a branch update for this many reads, as GitHub's may for 30s. */
  pullRefLagReads = 0;
  stalePullRefs = new Map<PrNumber, [string, number]>();
  required: Array<string> = [];
  strict = false;
  /**
   * A stack's next merge lands only its first this many layers, then GitHub refuses the next, as
   * GitHub merges a stack layer by layer.
   */
  landsPrefix: Option.Option<number> = Option.none();
  /** The merge methods a ruleset allows, if one narrows them. The repo's default is `merge`. */
  mergeMethods: Option.Option<Array<string>> = Option.none();
  /** The checks that pass without running. */
  skipped: Array<string> = [];
  /** The checks skipped on one commit, in place of `skipped`. */
  readonly skippedOn = new Map<string, Array<string>>();
  commitMessages = new Map<PrNumber, Array<string>>();
  fixesUsed = new Map<PrNumber, number>();
  /** The merge methods the repo's settings allow, if they narrow them. */
  repoMergeMethods: Option.Option<Array<string>> = Option.none();
  /** The checks on every commit, unless `checksOn` has the commit. */
  checks: CheckMap = new Map([["ci", "Passed"]]);
  checksOn = new Map<string, CheckMap>();
  comments: Array<[PrNumber, string]> = [];
  /** Each merge GitHub took, and the head it was asked to merge at. */
  mergedHeads: Array<[PrNumber, string]> = [];
  /** The PRs whose request for changes MergeLoop dismissed, in order. */
  dismissed: Array<PrNumber> = [];
  /** The PRs MergeLoop approved, and the head it approved, in order. */
  approved: Array<[PrNumber, string]> = [];
  /** The unresolved threads GitHub has on a PR now, where the PR's read lags behind them. */
  liveThreads = new Map<PrNumber, number>();
  merges = 0;
  /**
   * GitHub merges a stack only when its history is linear, every layer's head in the history of
   * the layer above. Off by default: a test of a lower layer moved under the same top asks GitHub
   * for no more than the top's head.
   */
  linearStacks = false;
  /** The head of the layer below each head sits on, as its push left it. */
  readonly sitsOn = new Map<string, string>();
  /** A commit's parent, where a test needs one: a layer set back to a commit the one above holds. */
  readonly parents = new Map<string, string>();
  /** Merged PRs stay, closed, as on GitHub. */
  merged: Array<PrNumber> = [];
  /** Trees by commit, as the PRs merged into them in order: `t-1-2`. Unknown commits are `t`. */
  trees = new Map<string, string>();
  /** Commits a test made, by sha: their parents and message, as `commit` reads them. */
  made = new Map<string, { parents: ReadonlyArray<string>; message: string }>();
  /** The PR whose change breaks CI: every commit that has it fails `ci`. */
  breaks: Option.Option<PrNumber> = Option.none();
  /** PRs that conflict when merged into a batch. */
  conflicts: Array<PrNumber> = [];
  /** PRs whose merge GitHub rejects. */
  rejects: Array<PrNumber> = [];
  /** PRs whose next merge GitHub rejects. */
  rejectsOnce: Array<PrNumber> = [];
  /** PRs whose squash merge comes out as another tree than the batch's. */
  diverges: Array<PrNumber> = [];
  /** The titles of the draft PRs opened, and the branches deleted. */
  drafts: Array<string> = [];
  deleted: Array<string> = [];
  /** Each draft PR's labels, by its number. */
  draftLabels = new Map<PrNumber, Array<string>>();
  /** The branch each draft PR heads, in the order they opened. */
  draftHeads: Array<string> = [];
  /** Each workflow run a draft PR started: the commit, and the labels its event carried. */
  draftRuns: Array<[string, Array<string>]> = [];
  /** The labels the repo has. */
  repoLabels: Array<string> = [];
  /** Each stack's PRs, bottom to top. */
  stacks = new Map<PrNumber, Array<PrNumber>>();
  /**
   * New: lets a stack have a PR's number, which the queue assumes GitHub never gives one, for the
   * tests of the queue's check of that alone. Otherwise the fake refuses such a stack (`numbered`).
   */
  stackNumbersOfPrs = false;

  /**
   * Refuses a stack numbered as a PR, however a test made it: in `addPr` and `addStack`, and in each
   * snapshot and stack listing, for a stack or PR written straight into the maps.
   */
  numbered(): void {
    if (this.stackNumbersOfPrs) return;
    for (const [stack, layers] of this.stacks)
      if (this.prs.has(stack) || layers.includes(stack))
        throw new Error(
          `stack #${stack} has a PR's number: the queue assumes GitHub never gives one`,
        );
  }
  /** How many PR reads fail next, as in a GitHub outage. */
  outage = 0;
  /** Heads with a workflow run that has yet to finish, and no Actions check run. */
  queuedWorkflows: Array<string> = [];
  /** Heads GitHub started no `pull_request` workflow run on. */
  noPrRuns: Array<string> = [];
  /** Heads with an unfinished run of another workflow, which reports no check the PR has. */
  otherWorkflows: Array<string> = [];
  /**
   * The required check that a second workflow run, not listed when the checks passed, starts
   * again on the head as its merge is asked for, and how many check reads it runs for.
   */
  restartOnMerge: Option.Option<[string, number]> = Option.none();
  /** The head that second run is on, and the check reads it has left. */
  restarted: Option.Option<[string, number]> = Option.none();
  /** How many times checks were read. */
  checksReads = 0;
  /** How many merges were asked for, and how many times their status. */
  mergeAsks = 0;
  mergeStatusAsks = 0;
  /** How many comments fail next. */
  failingComments = 0;
  /** New: the next comment on each of these PRs fails, once. */
  failingCommentsOn: Array<PrNumber> = [];
  /** How many label removals fail next. */
  failingLabelRemovals = 0;
  /** PRs whose every label write GitHub refuses. */
  refusingLabelsOn: Array<PrNumber> = [];
  /** How many snapshots fail next, as when GraphQL is rate limited. */
  failingSnapshots = 0;
  /** Whether the next merge never answers: GitHub merges it meanwhile, or not yet. */
  mergeHangs: Option.Option<MergeHang> = Option.none();
  /**
   * New: how many times GitHub's asynchronous merge answers `pending` before it finishes, to
   * the ask and to each `mergeStatus` after. The Rust's merge polled inside the call.
   */
  mergePending = 0;
  /** Each merged PR's merge commit. */
  mergeCommits = new Map<PrNumber, string>();
  /** The branches refuse a force-push, as a protection that blocks them does. */
  forbidsForce = false;
  /** Heads that need a rebase onto the trunk. Every other head is on it. */
  behind: Array<string> = [];
  /** Each head's diff id, by `${base}\n${head}`: a restack keeps one. */
  diffIds = new Map<string, string>();
  /** The commits of a head since it left a base, oldest first, by `${base}\n${head}`. */
  commits = new Map<string, Array<string>>();
  /**
   * Whether a head's diff id and commits, where a test set none, are what GitHub would say of the
   * fake's own pushes: a head's changes its own, a clean rebase's those of the head it replays
   * (`sameChanges`), and a commit pushed on a head listing the commits under it (`history`). Off,
   * only what a test sets: as the Rust's fake, whose queue carried approvals across its own rebase.
   */
  derivesChanges = false;
  /** A head whose changes are another's: a clean rebase, by the head it replays. */
  readonly sameChanges = new Map<string, string>();
  /** A head's commits since the trunk, oldest first, as its pushes made them. */
  readonly history = new Map<string, Array<string>>();
  /** Heads whose workflow runs wait for a maintainer's approval. */
  awaitingApproval: Array<string> = [];
  /** PRs that change workflow files. */
  changeWorkflows: Array<PrNumber> = [];
  /** PRs that add a file under `alembic/versions/`. */
  addMigrations: Array<PrNumber> = [];
  /** PRs with more files than GitHub lists. */
  cutLists: Array<PrNumber> = [];
  /**
   * One runs per `commitMessages` call: the queue's last read between a PR's checks passing and
   * its merge.
   */
  onCommitMessages: Array<(s: State) => void> = [];
  /** The checks are GitHub Actions jobs, in one workflow run per commit, which may run again. */
  actions = false;
  /** The commits of those workflow runs, by run id from 1: a second workflow's as `<sha>#2`. */
  workflowRuns: Array<string> = [];
  /** New: the checks a second workflow runs, in a run of its own on each commit. */
  secondWorkflow: Array<string> = [];
  /** The commits whose failed jobs ran again: a second workflow's as `<sha>#2`. */
  reran: Array<string> = [];
  /** A failed job run again passes. */
  flaky = false;
  /** Why GitHub refuses to run failed jobs again, if it does. */
  rerunRefused: Option.Option<string> = Option.none();
  /** GitHub takes a rerun's ask, and never starts it: the run stays one to run again. */
  rerunNeverStarts = false;
  /** New: GitHub answers a rerun's ask with an error that leaves in doubt whether it started. */
  rerunInDoubt: Option.Option<string> = Option.none();
  /**
   * New: how many reads of a commit's checks still list a run GitHub took to run again, as its
   * API lags; and asked again meanwhile, GitHub answers that it is already running.
   */
  rerunLag = 0;
  /** The reads each commit's checks still lag by, with what they list meanwhile. */
  private readonly lagging = new Map<string, { reads: number; listing: Map<string, number> }>();
  /** New: the failed jobs run again keep running: their checks read pending from then. */
  rerunPending = false;
  /** New: how many times GitHub was asked to run again a run already running again. */
  rerunsAlreadyRunning = 0;
  /** What ended the failed jobs: no step, as a lost runner does, or by default `test`. */
  lostRunner = false;
  /** The comments on the PRs, MergeLoop's status comments among them, by id. */
  issueComments: Array<{ id: number; pr: PrNumber; body: string }> = [];
  /** GitHub's comment listing does not show a comment posted just before, as after a lost reply. */
  commentListLags = false;
  /**
   * New: the next call of this name is refused for GitHub's rate limit, used up until then; and
   * every call after it, until then.
   */
  rateLimitNext: Option.Option<readonly [string, number]> = Option.none();
  /** Until when GitHub refuses every call: its rate limit used up. */
  limitedUntil = -1;
  /** How many calls GitHub refused for its rate limit. */
  refused = 0;
  /** New: calls of these names always fail, as a write GitHub keeps refusing. */
  failingAlways: Array<string> = [];
  /** New: the next call of each of these names fails once, with a 502. */
  failNext: Array<string> = [];
  /** The next call of each name is answered not found, naming no PR: the repo itself gone. */
  notFoundNext: Array<string> = [];
  /** The next call of each name finds the alarm's budget of requests spent, and sends nothing. */
  budgetNext: Array<string> = [];
  /** New: the next merge fails with a 502, after GitHub merged it or before. */
  mergeFails: Option.Option<"before" | "after"> = Option.none();

  /** The PRs by number, as the Rust's `BTreeMap` iterates them. */
  sortedPrs(): Array<Pr> {
    return [...this.prs.values()].sort((a, b) => a.number - b.number);
  }

  addPr(number: PrNumber): void {
    const before = this.prs.get(number);
    const branch = `pr-${number}`;
    const head = `${branch}-v0`;
    this.branches.set(branch, head);
    this.prs.set(number, {
      number,
      state: "OPEN",
      title: `PR ${number}`,
      body: "",
      isDraft: false,
      conflicting: false,
      fixCommits: 0,
      isCrossRepository: false,
      reviewDecision: Option.none(),
      baseRefName: "main",
      headRefName: branch,
      headRefOid: head,
      labels: [TRIGGER],
      labelEvents: [],
      files: [],
      awaitsCodeOwner: false,
      stack: Option.none(),
      maintainerCanModify: false,
      headRepository: Option.none(),
      unresolvedThreads: 0,
      viewerDidAuthor: false,
      details: PullRequest.emptyPrDetails,
    });
    this.numbered();
    this.timeLabels(this.pr(number), before);
  }

  /** A PR from a user's fork, whose author allows edits by maintainers. */
  addForkPr(number: PrNumber): void {
    this.addPr(number);
    const pr = this.pr(number);
    pr.isCrossRepository = true;
    pr.maintainerCanModify = true;
    pr.headRepository = Option.some({ nameWithOwner: "someone/r", owner: { kind: "User" } });
  }

  /** Stacks the PRs `layers`, bottom to top, as stack `number`. Only `labeled` keep the label. */
  addStack(
    number: PrNumber,
    layers: ReadonlyArray<PrNumber>,
    labeled: ReadonlyArray<PrNumber>,
  ): void {
    let base = "main";
    let below: string | undefined;
    for (const n of layers) {
      this.addPr(n);
      const pr = this.pr(n);
      // Each layer as the stack began sits on the layer below.
      if (below !== undefined) this.sitsOn.set(pr.headRefOid, below);
      below = pr.headRefOid;
      pr.baseRefName = base;
      pr.stack = Option.some({ number, baseRefName: "main" });
      if (!labeled.includes(n)) pr.labels = [];
      base = pr.headRefName;
    }
    this.stacks.set(number, [...layers]);
    this.numbered();
  }

  /**
   * Whether GitHub refuses the next label write `name` on PR `number`, as this fake stands before
   * the call: a refused write changes nothing on GitHub.
   */
  refusesLabelWrite(name: "addLabel" | "removeLabel", number: PrNumber): boolean {
    if ([this.failingAlways, this.failNext, this.notFoundNext].some((ns) => ns.includes(name)))
      return true;
    if (this.refusingLabelsOn.includes(number)) return true;
    return name === "removeLabel" && this.failingLabelRemovals > 0;
  }

  /** The test's clock, which the harness hands over: label changes are timed by it. */
  clock: { currentTimeMillisUnsafe(): number } | undefined;

  /** Now, to GitHub's precision: the second. */
  /** How far GitHub's clock is from the queue's, in ms: it dates its events by its own. */
  githubSkew = 0;

  private second(): number {
    const ms = (this.clock?.currentTimeMillisUnsafe() ?? 0) + this.githubSkew;
    return Math.floor(ms / 1000) * 1000;
  }

  /** Each PR's labels, behind the accessor that times every change on its timeline. */
  private readonly labelsOf = new WeakMap<Pr, ReadonlyArray<string>>();
  /** Each PR's whole timeline: `labelEvents` reads its last 20, as the query asks GitHub. */
  private readonly timelineOf = new WeakMap<Pr, ReadonlyArray<PullRequest.LabelEvent>>();

  /**
   * GitHub's timeline of a PR's labels: each label put on or taken off is an event the moment it
   * happens, in order, to the second. A test's assignment to `labels` is one person's edit, and
   * one to `labelEvents` rewrites the timeline. The timeline is kept whole, so the last 20 are
   * the last 20 of what a renamed or deleted label leaves.
   */
  private timeLabels(pr: Pr, before?: Pr): void {
    this.labelsOf.set(pr, pr.labels);
    const at = this.second();
    // A PR added again is the same PR: its history goes on, and its labels now are a person's
    // change of the ones it had.
    const was = before === undefined ? [] : (this.labelsOf.get(before) ?? []);
    const history = before === undefined ? [] : (this.timelineOf.get(before) ?? []);
    if (before !== undefined) this.nextOrdinal.set(pr, this.nextOrdinal.get(before) ?? 0);
    this.setTimeline(pr, [
      ...history,
      ...was
        .filter((label) => !pr.labels.includes(label))
        .map((label) => ({ kind: "unlabeled" as const, label, at })),
      ...pr.labels
        .filter((label) => !was.includes(label))
        .map((label) => ({ kind: "labeled" as const, label, at })),
    ]);
    Object.defineProperty(pr, "labelEvents", {
      enumerable: true,
      configurable: true,
      get: () => (this.timelineOf.get(pr) ?? []).slice(-20),
      set: (next: ReadonlyArray<PullRequest.LabelEvent>) => {
        this.setTimeline(pr, next);
      },
    });
    Object.defineProperty(pr, "labels", {
      enumerable: true,
      configurable: true,
      get: () => this.labelsOf.get(pr) ?? [],
      set: (next: ReadonlyArray<string>) => {
        const before = this.labelsOf.get(pr) ?? [];
        const now = this.second();
        const events = [...(this.timelineOf.get(pr) ?? [])];
        const by = this.byApp ? { byApp: true as const } : {};
        for (const l of before) {
          if (!next.includes(l)) events.push({ kind: "unlabeled", label: l, at: now, ...by });
        }
        for (const l of next) {
          if (!before.includes(l)) events.push({ kind: "labeled", label: l, at: now, ...by });
        }
        this.setTimeline(pr, events);
        this.labelsOf.set(pr, next);
      },
    });
  }

  /**
   * A repo admin renames a label: GitHub sends no `labeled` or `unlabeled` delivery, and the PRs'
   * past events show the new name, as they reference the label itself.
   */
  renameLabel(from: string, to: string): void {
    for (const pr of this.prs.values()) {
      this.labelsOf.set(
        pr,
        pr.labels.map((l) => (l === from ? to : l)),
      );
      // A renamed label's events are the same events: each keeps its place.
      this.setTimeline(
        pr,
        (this.timelineOf.get(pr) ?? []).map((e) =>
          e.kind !== "unreadable" && e.label === from ? this.same(e, { ...e, label: to }) : e,
        ),
      );
    }
    this.repoLabels = this.repoLabels.map((l) => (l === from ? to : l));
  }

  /** What a deleted label leaves on the timelines: see `DeletedLabelEvents`. */
  deletedLabelEvents: DeletedLabelEvents = "dropped";

  /** A repo admin deletes a label: off every PR, its events as `deletedLabelEvents`, no delivery. */
  deleteLabel(name: string): void {
    const mode = this.deletedLabelEvents;
    for (const pr of this.prs.values()) {
      this.labelsOf.set(
        pr,
        pr.labels.filter((l) => l !== name),
      );
      if (mode === "kept") continue;
      this.setTimeline(
        pr,
        (this.timelineOf.get(pr) ?? []).flatMap((e) =>
          e.kind === "unreadable" || e.label !== name
            ? [e]
            : mode === "dropped"
              ? []
              : // A null item has no id; an event whose label is gone keeps its own.
                mode === "null"
                ? [this.same<PullRequest.LabelEvent>(e, { kind: "unreadable" })]
                : [this.same<PullRequest.LabelEvent>(e, { kind: "unreadable", id: this.idOf(e) })],
        ),
      );
    }
    this.repoLabels = this.repoLabels.filter((l) => l !== name);
  }

  /** When `label` last went on, or came off, PR `number`, as its timeline shows it. */
  labelTime(number: PrNumber, label: string, kind: "labeled" | "unlabeled"): number | undefined {
    const last = this.pr(number).labelEvents.findLast(
      (e) => e.kind !== "unreadable" && e.label === label && e.kind === kind,
    );
    return last === undefined || last.kind === "unreadable" ? undefined : last.at;
  }

  pr(number: PrNumber): Pr {
    const pr = this.prs.get(number);
    if (pr === undefined) throw new Error(`no PR ${number}`);
    return pr;
  }

  /** The layers of `number`'s stack up to it, or `number` alone. */
  /** The layer below PR `number` in its stack, if its stack lists one. */
  below(number: PrNumber): PrNumber | undefined {
    const stack = this.pr(number).stack;
    if (Option.isNone(stack)) return undefined;
    const layers = this.stacks.get(stack.value.number) ?? [];
    const at = layers.indexOf(number);
    return at > 0 ? layers[at - 1] : undefined;
  }

  /**
   * Whether `upper` holds `lower` in its history: it is it, sits on it, or on a commit whose
   * parents lead to it. A head whose push the fake never saw sits on whatever is below it.
   */
  holds(upper: string, lower: string): boolean {
    if (upper === lower) return true;
    let at = this.sitsOn.get(upper);
    if (at === undefined) return true;
    for (let hops = 0; at !== undefined && hops < 100; hops++) {
      if (at === lower) return true;
      at = this.parents.get(at);
    }
    return false;
  }

  upTo(number: PrNumber): Array<PrNumber> {
    const stack = this.pr(number).stack;
    if (Option.isNone(stack)) return [number];
    const layers = this.stacks.get(stack.value.number);
    if (layers === undefined) throw new Error(`no stack ${stack.value.number}`);
    const at = layers.indexOf(number);
    if (at < 0) throw new Error(`#${number} is no layer of stack ${stack.value.number}`);
    return layers.slice(0, at + 1);
  }

  /** The next `reads` snapshots show PR `number` as it is now, open, in `query` or both. */
  freeze(number: PrNumber, reads: number, query: "both" | "labeled" | "failed" = "both"): void {
    const pr = this.pr(number);
    this.frozen.set(number, [{ ...pr, state: "OPEN", labels: [...pr.labels] }, reads, query]);
  }

  /** The next `reads` reads of PR `number` alone show it as it is now: a lagging `pullRequest`. */
  readonly frozenPulls = new Map<PrNumber, [Pr, number]>();
  freezePull(number: PrNumber, reads: number): void {
    const pr = this.pr(number);
    this.frozenPulls.set(number, [{ ...pr, labels: [...pr.labels] }, reads]);
  }

  /**
   * The next `reads` reads of PR `number`, by either query, show its timeline as it is now while
   * its labels move on: GitHub's timeline lagging its labels on one read.
   */
  readonly laggingTimelines = new Map<PrNumber, [ReadonlyArray<PullRequest.LabelEvent>, number]>();
  lagTimeline(number: PrNumber, reads: number): void {
    this.laggingTimelines.set(number, [[...this.pr(number).labelEvents], reads]);
  }

  /**
   * The next `reads` reads of PR `number`, by either query, show its labels as they are now while
   * its history moves on: GitHub's labels lagging its timeline on one read.
   */
  readonly laggingLabels = new Map<PrNumber, [ReadonlyArray<string>, number]>();
  lagLabels(number: PrNumber, reads: number): void {
    this.laggingLabels.set(number, [[...this.pr(number).labels], reads]);
  }
  /** PR `pr` with its labels as a read shows them: lagging, if they are, counting this read. */
  labelsAsRead(pr: Pr, count: boolean): Pr {
    const lag = this.laggingLabels.get(pr.number);
    if (lag === undefined) return pr;
    if (count) {
      lag[1] -= 1;
      if (lag[1] <= 0) this.laggingLabels.delete(pr.number);
    }
    return { ...pr, labels: [...lag[0]] };
  }

  /**
   * Whether a label change is this App's own: true inside the fake's `addLabel` and `removeLabel`.
   * Any other change of `labels`, as a test's, is someone else's.
   */
  byApp = false;

  /** Runs `change` as this App's own label change. */
  asApp(change: () => void): void {
    this.byApp = true;
    try {
      change();
    } finally {
      this.byApp = false;
    }
  }

  /**
   * Each event's index in its PR's whole history, given as it joins the timeline: what GitHub's
   * count of a PR's label events places the events of a read by. A test's assignment to
   * `labelEvents` names what reads show; an event in it not seen before joins the history after
   * every event before it. A history shorter than a read's page is all of it, as GitHub counts
   * it: its events are its first, numbered from 0.
   */
  private readonly ordinals = new WeakMap<PullRequest.LabelEvent, number>();
  private readonly nextOrdinal = new WeakMap<Pr, number>();
  private setTimeline(pr: Pr, events: ReadonlyArray<PullRequest.LabelEvent>): void {
    if (events.length < 20) {
      for (const [i, e] of events.entries()) this.ordinals.set(e, i);
      this.nextOrdinal.set(pr, events.length);
      this.timelineOf.set(pr, events);
      return;
    }
    let next = this.nextOrdinal.get(pr) ?? 0;
    for (const e of events) {
      if (!this.ordinals.has(e)) this.ordinals.set(e, next++);
      else next = Math.max(next, (this.ordinals.get(e) as number) + 1);
    }
    this.nextOrdinal.set(pr, next);
    this.timelineOf.set(pr, events);
  }
  /** `copy`, the same event as `e` in the history: its index too. */
  private same<E extends PullRequest.LabelEvent>(e: PullRequest.LabelEvent, copy: E): E {
    const at = this.ordinals.get(e);
    if (at !== undefined) this.ordinals.set(copy, at);
    if (this.eventIds.has(e)) this.eventIds.set(copy, this.eventIds.get(e) as string);
    return copy;
  }
  /** GitHub's count of a PR's label events, as a read showing `window`, its last ones, counts it. */
  private countOf(window: ReadonlyArray<PullRequest.LabelEvent>): number {
    const last = window.at(-1);
    return last === undefined ? 0 : (this.ordinals.get(last) ?? window.length - 1) + 1;
  }

  /** Each event's node id, given the first time a read shows it: its place in the history. */
  private readonly eventIds = new WeakMap<PullRequest.LabelEvent, string>();
  private nextEventId = 1;
  private idOf(e: PullRequest.LabelEvent): string {
    let id = e.id ?? this.eventIds.get(e);
    if (id === undefined) {
      id = `LE_${this.nextEventId++}`;
      this.eventIds.set(e, id);
    }
    return id;
  }
  /** `e` with its id: an item the read cannot take keeps the one it has, if any. */
  private placed(e: PullRequest.LabelEvent): PullRequest.LabelEvent {
    return e.id !== undefined || e.kind === "unreadable" ? e : { ...e, id: this.idOf(e) };
  }

  /** PR `pr`'s last `last` label events and their count, as GitHub's longer read of them shows. */
  labelHistoryOf(pr: Pr, last: number): PullRequest.LabelHistory {
    const window = (this.timelineOf.get(pr) ?? []).slice(-Math.min(last, 100));
    return {
      labelEvents: window.map((e) => this.placed(e)),
      labelEventCount: this.countOf(window),
    };
  }

  /**
   * PRs whose next reads count one label event more than they show, a short window, as a read
   * GitHub counted at another moment than it listed: by PR, how many reads.
   */
  readonly miscounted = new Map<number, number>();

  /** PR `pr` as a read shows it: its timeline lagging, if it is, each event with its node id. */
  timelineAsRead(pr: Pr): Pr {
    const lag = this.laggingTimelines.get(pr.number);
    const window = lag === undefined ? pr.labelEvents : lag[0];
    if (lag !== undefined) {
      lag[1] -= 1;
      if (lag[1] <= 0) this.laggingTimelines.delete(pr.number);
    }
    const off = this.miscounted.get(pr.number) ?? 0;
    if (off > 0) {
      if (off === 1) this.miscounted.delete(pr.number);
      else this.miscounted.set(pr.number, off - 1);
    }
    return {
      ...pr,
      labelEvents: window.map((e) => this.placed(e)),
      labelEventCount: this.countOf(window) + (off > 0 ? 1 : 0),
    };
  }

  /** Moves a PR's branch, as a push does. The PR API sees it `lagReads` reads later. */
  push(number: PrNumber, sha: string): void {
    const pr = this.pr(number);
    // A layer pushed sits on the branch below as it is: the push builds on it.
    const below = this.below(number);
    if (below !== undefined) this.sitsOn.set(sha, this.head(below));
    // A commit on the PR's head: on top of the commits under it.
    this.history.set(sha, [...(this.history.get(pr.headRefOid) ?? [pr.headRefOid]), sha]);
    this.branches.set(pr.headRefName, sha);
    if (this.lagReads > 0) this.stale.set(number, [pr.headRefOid, this.lagReads]);
    if (this.pullRefLagReads > 0) {
      this.stalePullRefs.set(number, [pr.headRefOid, this.pullRefLagReads]);
    }
    pr.headRefOid = sha;
  }

  /** The head of the branch `base`: `trunk` for `main`. */
  trunkOf(base: string): string {
    if (base === "main") return this.trunk;
    const sha = this.branches.get(base);
    if (sha === undefined) throw new Error(`no branch ${base}`);
    return sha;
  }

  /** A branch other than `main` for PRs to merge into, at its first commit. */
  addBranch(branch: string): void {
    this.branches.set(branch, `${branch}-0`);
  }

  retarget(number: PrNumber, base: string): void {
    this.pr(number).baseRefName = base;
  }

  head(number: PrNumber): string {
    const sha = this.branches.get(this.pr(number).headRefName);
    if (sha === undefined) throw new Error(`no branch for ${number}`);
    return sha;
  }

  /** The workflow run of the commit `sha`. */
  workflowRun(sha: string, check = ""): number {
    const key = this.secondWorkflow.includes(check) ? `${sha}#2` : sha;
    let i = this.workflowRuns.indexOf(key);
    if (i < 0) {
      this.workflowRuns.push(key);
      i = this.workflowRuns.length - 1;
    }
    return i + 1;
  }

  /** The failed checks on `sha` that may run again, by their workflow run. */
  reruns(sha: string): Map<string, number> {
    const lag = this.lagging.get(sha);
    if (lag !== undefined && lag.reads > 0) {
      lag.reads -= 1;
      return new Map(lag.listing);
    }
    if (!this.actions) return new Map();
    const failed = [...this.checksOf(sha)].filter(([, s]) => s === "Failed").map(([n]) => n);
    const rerunnable = failed
      .map((n) => [n, this.workflowRun(sha, n)] as const)
      .filter(([, run]) => !this.reran.includes(this.workflowRuns[run - 1] ?? ""));
    return new Map(rerunnable);
  }

  /** GitHub Actions runs the failed jobs of `run` again: a flaky one passes now. */
  rerun(run: number): Checks.RerunOutcome {
    if (Option.isSome(this.rerunRefused))
      return { kind: "refused", reason: this.rerunRefused.value };
    if (Option.isSome(this.rerunInDoubt))
      return { kind: "inDoubt", reason: this.rerunInDoubt.value };
    if (this.rerunNeverStarts) return { kind: "started" };
    const key = this.workflowRuns[run - 1];
    if (key === undefined) throw new Error(`no workflow run ${run}`);
    const sha = key.replace(/#2$/, "");
    if (this.reran.includes(key)) {
      // Asked twice only past a lag GitHub's API shows: otherwise the loop asked twice for nothing.
      if (this.rerunLag === 0) throw new Error(`${sha} ran again twice`);
      this.rerunsAlreadyRunning += 1;
      return { kind: "inDoubt", reason: "403 This workflow is already running" };
    }
    if (this.rerunLag > 0)
      this.lagging.set(sha, { reads: this.rerunLag, listing: this.reruns(sha) });
    this.reran.push(key);
    if (this.rerunPending) {
      const checks = this.checksOf(sha);
      for (const [n, s] of checks)
        if (s === "Failed" && this.workflowRun(sha, n) === run) checks.set(n, "Pending");
      this.checksOn.set(sha, checks);
    } else if (this.flaky) {
      const checks = this.checksOf(sha);
      for (const [n, s] of checks)
        if (s === "Failed" && this.workflowRun(sha, n) === run) checks.set(n, "Passed");
      this.checksOn.set(sha, checks);
    }
    return { kind: "started" };
  }

  checksOf(sha: string): CheckMap {
    const byName = new Map(this.checksOn.get(sha) ?? this.checks);
    if (this.broken(sha)) byName.set("ci", "Failed");
    return sorted(byName);
  }

  tree(sha: string): string {
    return this.trees.get(sha) ?? "t";
  }

  /** Whether `sha` has the breaking PR: merged into its tree, or rebased as its head. */
  broken(sha: string): boolean {
    return Option.exists(
      this.breaks,
      (b) => this.tree(sha).split("-").includes(String(b)) || sha.startsWith(`pr-${b}-r`),
    );
  }
}

/** Runs around each call of the service, with the call's name: where a test aborts or interleaves. */
export type Intercept = <A, E>(
  name: string,
  args: ReadonlyArray<unknown>,
  call: Effect.Effect<A, E>,
) => Effect.Effect<A, E>;

/** A write the Rust's fake panics on, as a merge of a merged PR: the loop is wrong. */
export class Violation extends Error {}

/** The calls that change GitHub, which the fake logs. */
const WRITES = [
  "createLabel",
  "addLabel",
  "removeLabel",
  "stickyComment",
  "setBody",
  "merge",
  "mergeStatus",
  "createBranch",
  "deleteBranch",
  "fastForwardBranch",
  "mergeIntoBranch",
  "openDraftPr",
  "approve",
  "dismissReviewsMarked",
  "rerunFailedJobs",
];

export class Fake {
  readonly state: State;
  /** Rust's `actions`: one runs per `checks` call. */
  readonly actions: Array<Action> = [];
  private readonly pendingMerges = new Map<
    string,
    { number: PrNumber; sha: string; method: string; left: number }
  >();
  /** How each asynchronous merge ended, and of what: GitHub answers the same when asked again. */
  private readonly endedMerges = new Map<
    string,
    { number: PrNumber; sha: string; outcome: PullRequest.MergeOutcome }
  >();
  /** Every call that changes GitHub, and every sandbox job started, in order: name, then args. */
  readonly log: Array<readonly [string, ...ReadonlyArray<unknown>]> = [];
  /**
   * The calls a test lets repeat, each once: those GitHub took since the last commit before an
   * eviction, whose answers the eviction lost, as `name` and its arguments. Any other repeat the
   * Rust's fake panics on fails.
   */
  tolerate: Array<string> = [];
  /** What `onMerge` returned, to run once the merge's call ends. */
  private afterMerge: Effect.Effect<void, unknown> | undefined;

  /** The writes of `name` logged, as their arguments. */
  writes(name: string): Array<ReadonlyArray<unknown>> {
    return this.log.filter(([n]) => n === name).map(([, ...args]) => args);
  }

  /** The pending merges left: none, once a test is done. */
  get pendingLeft(): number {
    return this.pendingMerges.size;
  }

  /** Fails as the Rust's fake panics, unless this repeat is the one a test let through. */
  violation(call: string, args: ReadonlyArray<unknown>, why: string): boolean {
    const key = JSON.stringify([call, ...args]);
    const i = this.tolerate.indexOf(key);
    if (i >= 0) {
      this.tolerate.splice(i, 1);
      return true;
    }
    throw new Violation(`${why}: ${key}`);
  }

  constructor(setup: (s: State) => void = () => {}) {
    this.state = new State();
    setup(this.state);
  }

  /**
   * While a job waits for checks: one change to GitHub per `checks` call. Rust's `then`, which a
   * class may not name: a value with `then` reads as a promise.
   */
  andThen(action: Action): void {
    this.actions.push(action);
  }

  /**
   * As the asynchronous merge does: a stacked PR merges with every layer below it, or none.
   * Differs from the Rust's: a PR merged at `sha` already answers `merged`, as the TypeScript
   * contract asks of a merge asked for again after its reply was lost.
   */
  mergeNow(number: PrNumber, sha: string, method: string): PullRequest.MergeOutcome {
    const s = this.state;
    if (Option.isSome(s.restartOnMerge)) {
      const [check, reads] = s.restartOnMerge.value;
      s.restartOnMerge = Option.none();
      const checks = s.checksOf(sha);
      checks.set(check, "Pending");
      s.checksOn.set(sha, checks);
      s.queuedWorkflows.push(sha);
      s.restarted = Option.some([sha, reads]);
    }
    if (s.head(number) !== sha) return { kind: "rejected", reason: "head moved" };
    const allowed = [...Option.toArray(s.repoMergeMethods), ...Option.toArray(s.mergeMethods)];
    if (allowed.some((m) => !m.includes(method))) {
      return { kind: "rejected", reason: `${method} merges are not allowed on this repository` };
    }
    const layers = s.upTo(number).filter((n) => !s.merged.includes(n));
    for (const [i, n] of s.linearStacks ? layers.entries() : []) {
      const above = layers[i + 1];
      if (above !== undefined && !s.holds(s.head(above), s.head(n))) {
        return { kind: "rejected", reason: "the stack's history is not linear" };
      }
    }
    s.mergedHeads.push([number, sha]);
    if (Option.isSome(s.landsPrefix)) {
      const landed = layers.slice(0, s.landsPrefix.value);
      s.landsPrefix = Option.none();
      for (const n of landed) {
        s.mergeCommits.set(n, `merge-${n}`);
        s.pr(n).state = "MERGED";
        s.trunk = `merge-${n}`;
      }
      s.merged.push(...landed);
      if (landed.length < layers.length) {
        return { kind: "rejected", reason: "Pull Request is not mergeable" };
      }
      s.merges += 1;
      return { kind: "merged", sha: s.trunk };
    }
    // As a ruleset does: every required check must have passed on each layer's head.
    for (const n of layers) {
      const checks = s.checksOf(s.head(n));
      const missing = s.required.find((r) => checks.get(r) !== "Passed");
      if (missing !== undefined) {
        return { kind: "rejected", reason: `Required status check "${missing}" is expected.` };
      }
      if (s.rejects.includes(n)) return { kind: "rejected", reason: "Base branch was modified" };
      const once = s.rejectsOnce.indexOf(n);
      if (once >= 0) {
        s.rejectsOnce.splice(once, 1);
        return { kind: "rejected", reason: "Pull Request is not mergeable" };
      }
    }
    s.merges += 1;
    if (Option.isSome(s.onMerge)) {
      const action = s.onMerge.value;
      s.onMerge = Option.none();
      const effect = action(s);
      if (Effect.isEffect(effect)) this.afterMerge = effect;
    }
    const first = layers[0];
    if (first === undefined) throw new Error("a merge of no layers");
    const base = PullRequest.mergesInto(s.pr(first));
    let tree = s.tree(s.trunkOf(base));
    for (const n of layers) {
      tree = `${tree}-${n}`;
      if (s.diverges.includes(n)) tree += "x";
    }
    const trunk = `merge-${number}`;
    if (base === "main") s.trunk = trunk;
    else s.branches.set(base, trunk);
    s.trees.set(trunk, tree);
    for (const n of layers) {
      s.mergeCommits.set(n, trunk);
      s.pr(n).state = "MERGED";
    }
    s.merged.push(...layers);
    return { kind: "merged", sha: trunk };
  }

  /**
   * What `onMerge` left to run, once the merge's call ends: every call in which a merge can land
   * ends through this, whatever it then answers.
   */
  ranAfterMerge(): Effect.Effect<void> {
    const after = this.afterMerge;
    this.afterMerge = undefined;
    return after === undefined ? Effect.void : Effect.orDie(after);
  }

  /** The branch heads a sandbox fetches for the layers, bottom to top. */
  fetched(layers: ReadonlyArray<PrNumber>): Array<string> {
    return layers.map((n) => this.state.head(n));
  }

  /** The `GitHub` service over this state, each call through `intercept`. */
  layer(intercept: Intercept = (_, __, call) => call): Layer.Layer<GitHub> {
    const service = this.service();
    const s = this.state;
    const log = this.log;
    const wrapped: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(service)) {
      const call = (args: ReadonlyArray<unknown>) =>
        Effect.flatMap(Clock.currentTimeMillis, (now): Effect.Effect<unknown, unknown> => {
          // The repo argument is the same on every call: the log keeps the rest.
          if (WRITES.includes(name)) log.push([name, ...args.slice(1)]);
          if (Option.isSome(s.rateLimitNext) && s.rateLimitNext.value[0] === name) {
            s.limitedUntil = s.rateLimitNext.value[1];
            s.rateLimitNext = Option.none();
          }
          // Used up, GitHub refuses every call until the limit lifts.
          if (now < s.limitedUntil) {
            s.refused += 1;
            return Effect.fail(
              new GitHubRateLimited({ until: DateTime.makeUnsafe(s.limitedUntil) }),
            );
          }
          if (s.failingAlways.includes(name)) return fail(`${name}: 500 Internal Server Error`);
          const gone = s.notFoundNext.indexOf(name);
          if (gone >= 0) {
            s.notFoundNext.splice(gone, 1);
            return notFound(`repo, at ${name}`);
          }
          const spent = s.budgetNext.indexOf(name);
          if (spent >= 0) {
            s.budgetNext.splice(spent, 1);
            return Effect.fail(new GitHubBudgetExceeded(800));
          }
          const once = s.failNext.indexOf(name);
          if (once >= 0) {
            s.failNext.splice(once, 1);
            return fail(`${name}: 502 Bad Gateway`);
          }
          return (value as (...a: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown>)(
            ...args,
          );
        });
      wrapped[name] =
        typeof value === "function"
          ? (...args: ReadonlyArray<unknown>) => intercept(name, args, call(args))
          : value;
    }
    return Layer.succeed(GitHub, wrapped as unknown as GitHub["Service"]);
  }

  service(): GitHub["Service"] {
    const s = this.state;
    const self = this;
    const ok = <A>(f: () => A) => Effect.sync(f);
    const answer = (number: PrNumber, sha: string, uuid: string): PullRequest.MergeOutcome => {
      s.mergeStatusAsks += 1;
      const ended = self.endedMerges.get(uuid);
      if (ended !== undefined) {
        if (ended.number !== number || ended.sha !== sha) {
          throw new Violation(`merge ${uuid} was of #${ended.number} at ${ended.sha}`);
        }
        return ended.outcome;
      }
      const pending = self.pendingMerges.get(uuid);
      if (pending === undefined) throw new Violation(`no pending merge ${uuid}`);
      if (pending.number !== number || pending.sha !== sha) {
        throw new Violation(`merge ${uuid} is of #${pending.number} at ${pending.sha}`);
      }
      if (pending.left > 0) {
        pending.left -= 1;
        return { kind: "pending", uuid };
      }
      self.pendingMerges.delete(uuid);
      const outcome = self.mergeNow(pending.number, pending.sha, pending.method);
      self.endedMerges.set(uuid, { number, sha, outcome });
      return outcome;
    };
    const copy = (pr: Pr): Pr => ({ ...pr, labels: [...pr.labels] });
    return GitHub.of({
      installationId: 1,
      configFile: () => ok(() => ({ at: "current" as const, text: s.config })),
      snapshot: (_, labels) =>
        Effect.suspend(() => {
          s.numbered();
          if (s.failingSnapshots > 0) {
            s.failingSnapshots -= 1;
            return fail("GraphQL: API rate limit already exceeded");
          }
          const live = (pr: Pr) => pr.state === "OPEN" && !s.merged.includes(pr.number);
          const query = (which: "labeled" | "failed", label: string) =>
            s.sortedPrs().flatMap((pr) => {
              const frozen = s.frozen.get(pr.number);
              const seen =
                frozen !== undefined && frozen[2] !== (which === "labeled" ? "failed" : "labeled");
              const shown = s.labelsAsRead(seen ? frozen[0] : pr, false);
              return (seen || live(pr)) && PullRequest.hasLabel(shown, label)
                ? [s.timelineAsRead(copy(shown))]
                : [];
            });
          let labeled = query("labeled", labels.trigger);
          let failed = query("failed", labels.failed);
          for (const [n, frozen] of [...s.frozen]) {
            frozen[1] -= 1;
            if (frozen[1] <= 0) s.frozen.delete(n);
          }
          for (const n of [...s.laggingLabels.keys()]) s.labelsAsRead(s.pr(n), true);
          if (s.unsortedSnapshots > 0) {
            s.unsortedSnapshots -= 1;
            labeled = labeled.reverse();
            failed = failed.reverse();
          }
          return Effect.succeed({
            id: s.repoNodeId,
            defaultBranch: "main",
            trunkSha: s.trunk,
            private: s.private,
            mergeMethod: "merge",
            mergeMethods: Option.getOrElse(s.repoMergeMethods, () => ["squash", "rebase", "merge"]),
            labeled,
            failed,
            missingLabels: [labels.trigger, labels.priority, labels.failed].filter(
              (l) => !s.repoLabels.includes(l),
            ),
          });
        }),
      pullRequest: (_, number) =>
        Effect.suspend(() => {
          if (s.outage > 0) {
            s.outage -= 1;
            return fail(`GET /pulls/${number}: 502 Bad Gateway`);
          }
          const live = s.prs.get(number);
          if (live === undefined) return notFound(`pull ${number}`, number);
          const frozen = s.frozenPulls.get(number);
          if (frozen !== undefined) {
            frozen[1] -= 1;
            if (frozen[1] <= 0) s.frozenPulls.delete(number);
          }
          const found = frozen === undefined ? live : frozen[0];
          const pr = s.timelineAsRead(copy(s.labelsAsRead(found, true)));
          const stale = s.stale.get(number);
          if (stale !== undefined) {
            pr.headRefOid = stale[0];
            stale[1] -= 1;
            if (stale[1] <= 0) s.stale.delete(number);
          }
          return Effect.succeed(pr);
        }),
      labelHistory: (_, number, last) =>
        Effect.suspend(() => {
          const live = s.prs.get(number);
          if (live === undefined) return notFound(`pull ${number}`, number);
          return Effect.succeed(s.labelHistoryOf(live, last));
        }),
      // The open layers only, as the seam's contract has it: merged and closed ones are left out.
      // A stack GitHub has not is not found.
      stackLayers: (_, stack) =>
        Effect.suspend((): Effect.Effect<Array<PrNumber>, GitHubError> => {
          const layers = s.stacks.get(stack);
          if (layers === undefined) return notFound(`stack ${stack}`);
          s.numbered();
          const stale = s.staleStacks.get(stack);
          if (stale !== undefined) {
            stale[1] -= 1;
            if (stale[1] <= 0) s.staleStacks.delete(stack);
            return Effect.succeed([...stale[0]]);
          }
          return Effect.succeed(
            layers.filter((n) => !s.merged.includes(n) && s.prs.get(n)?.state === "OPEN"),
          );
        }),
      // A branch deleted, as GitHub answers it: not found.
      branchSha: (_, branch) =>
        branch === "main" || s.branches.has(branch)
          ? ok(() => s.trunkOf(branch))
          : Effect.fail(new GitHubNotFound({ what: `branch ${branch}` })),
      pullHead: (_, number) =>
        ok(() => {
          const stale = s.stalePullRefs.get(number);
          if (stale === undefined) return s.head(number);
          stale[1] -= 1;
          if (stale[1] <= 0) s.stalePullRefs.delete(number);
          return stale[0];
        }),
      behind: (_, _base, head) => ok(() => s.behind.includes(head)),
      diffId: (_, base, head) =>
        ok(() => {
          const set = s.diffIds.get(`${base}\n${head}`);
          if (set !== undefined || !s.derivesChanges) return Option.fromNullishOr(set);
          return Option.some(s.sameChanges.get(head) ?? head);
        }),
      commits: (_, base, head) =>
        ok(() => {
          const set = s.commits.get(`${base}\n${head}`);
          if (set !== undefined || !s.derivesChanges) return Option.fromNullishOr(set);
          return Option.some(s.history.get(head) ?? [head]);
        }),
      awaitingApproval: (_, sha) => ok(() => s.awaitingApproval.includes(sha)),
      changesMatching: (_, number, patterns, ifCut) =>
        ok(() => {
          const [pattern] = patterns;
          const cut = ifCut && s.cutLists.includes(number);
          if (pattern === ".github/workflows/") return s.changeWorkflows.includes(number) || cut;
          if (pattern !== "alembic/versions/**") throw new Error(`changesMatching ${patterns}`);
          return s.addMigrations.includes(number) || cut;
        }),
      // The rules of the branch asked: a PR's own branch has none, as on GitHub.
      branchRules: (_, branch) =>
        ok(() => {
          const ofPr = s.sortedPrs().some((pr) => pr.headRefName === branch);
          return {
            checks: ofPr ? [] : [...s.required],
            strict: ofPr ? false : s.strict,
            mergeMethods: Option.getOrElse(s.mergeMethods, () => [...Checks.MERGE_METHODS]),
          };
        }),
      checks: (_, sha) =>
        Effect.gen(function* () {
          s.checksReads += 1;
          const action = self.actions.shift();
          if (action !== undefined) {
            const effect = action(s);
            if (Effect.isEffect(effect)) yield* Effect.orDie(effect);
          }
          if (Option.isSome(s.restarted) && s.restarted.value[0] === sha) {
            s.restarted.value[1] -= 1;
            if (s.restarted.value[1] === 0) {
              s.checksOn.delete(sha);
              s.queuedWorkflows = s.queuedWorkflows.filter((h) => h !== sha);
              s.restarted = Option.none();
            }
          }
          return Checks.Checks.make({
            byName: s.checksOf(sha),
            skipped: s.skippedOn.get(sha) ?? s.skipped,
            workflowsRunning: Option.none(),
            reruns: s.reruns(sha),
          });
        }),
      workflowsRunning: (_, sha) =>
        ok(() => s.queuedWorkflows.includes(sha) || s.otherWorkflows.includes(sha)),
      checkListing: (_, sha) =>
        ok(() => {
          const checkRuns = [...s.checksOf(sha)].map(([name, state], i) => ({
            id: i,
            name,
            status: state === "Pending" ? "in_progress" : "completed",
            conclusion:
              state === "Pending"
                ? Option.none<string>()
                : Option.some(state === "Passed" ? "success" : "failure"),
            suite: Option.some(1),
            completedAt: Option.none<string>(),
          }));
          const run = (
            id: number,
            workflowId: number,
            event: string,
            status: string,
            suite: number,
          ) => ({
            id,
            workflowId,
            event,
            status,
            conclusion: Option.none<string>(),
            createdAt: "",
            suite: Option.some(suite),
            runStartedAt: Option.none<string>(),
          });
          const workflowRuns = s.noPrRuns.includes(sha)
            ? []
            : [run(1, 1, "pull_request", "completed", 1)];
          // A second run of the same workflow, started again over the first's results.
          if (s.queuedWorkflows.includes(sha)) {
            workflowRuns.push(run(3, 1, "pull_request", "queued", 3));
          }
          if (s.otherWorkflows.includes(sha)) workflowRuns.push(run(2, 2, "push", "waiting", 2));
          return { checkRuns, workflowRuns };
        }),
      commitMessages: (_, number) =>
        ok(() => {
          s.onCommitMessages.shift()?.(s);
          return [...(s.commitMessages.get(number) ?? [])];
        }),
      prBody: (_, number) => ok(() => s.prs.get(number)?.body ?? ""),
      unresolvedThreads: (_, number) =>
        ok(() => s.liveThreads.get(number) ?? s.prs.get(number)?.unresolvedThreads ?? 0),
      setBody: (_, number, body) =>
        Effect.suspend(() => {
          const pr = s.prs.get(number);
          if (pr === undefined) return fail(`PATCH /pulls/${number}: 404`);
          pr.body = body;
          return Effect.void;
        }),
      fixesUsed: (_, number) => ok(() => s.fixesUsed.get(number) ?? 0),
      checkFailures: (_, _sha, names) =>
        ok((): Array<CheckFailure> => names.map((name) => ({ name, details: "it broke" }))),
      failedJobs: (_, run, names) =>
        ok(() =>
          names.map((name) => ({
            name,
            url: `https://github.com/o/r/actions/runs/${run}/job/${name}`,
            cause: s.lostRunner
              ? ({ kind: "infrastructure", conclusion: "failure" } as const)
              : ({ kind: "step", step: "test" } as const),
          })),
        ),
      // The TypeScript contract answers a refusal as a value; the Rust failed with it.
      rerunFailedJobs: (_, _sha, run) => ok(() => s.rerun(run)),
      merge: (_, number, sha, method) =>
        Effect.suspend((): Effect.Effect<PullRequest.MergeOutcome, GitHubError> => {
          s.mergeAsks += 1;
          // The Rust's fake panics on a merge of a merged PR; and a loop that waits for a pending
          // merge polls it rather than asking again.
          const done = s.mergeCommits.get(number);
          // Never let through after an eviction: the loop saves a merge's intent before it asks,
          // and asks GitHub whether that merge landed before it asks for it again.
          if (s.merged.includes(number) && done !== undefined && s.head(number) === sha) {
            throw new Violation(`a merge of a merged PR: #${number} at ${sha}`);
          }
          const waiting = [...self.pendingMerges].find(
            ([, m]) => m.number === number && m.sha === sha,
          );
          if (waiting !== undefined) {
            self.violation("merge", [number, sha, method], "a merge asked again while pending");
            return Effect.succeed({ kind: "pending", uuid: waiting[0] });
          }
          if (Option.isSome(s.mergeFails)) {
            const when = s.mergeFails.value;
            s.mergeFails = Option.none();
            if (when === "after") self.mergeNow(number, sha, method);
            return Effect.andThen(self.ranAfterMerge(), fail("PUT /pulls/merge: 502 Bad Gateway"));
          }
          if (Option.isSome(s.mergeHangs)) {
            const hang = s.mergeHangs.value;
            s.mergeHangs = Option.none();
            if (hang === "merged") self.mergeNow(number, sha, method);
            return Effect.andThen(self.ranAfterMerge(), Effect.die(new Hung()));
          }
          if (s.mergePending > 0) {
            const uuid = `merge-${self.pendingMerges.size + self.endedMerges.size + 1}-${number}`;
            self.pendingMerges.set(uuid, { number, sha, method, left: s.mergePending - 1 });
            s.mergePending = 0;
            return Effect.succeed({ kind: "pending", uuid } as const);
          }
          const outcome = self.mergeNow(number, sha, method);
          return Effect.as(self.ranAfterMerge(), outcome);
        }),
      mergeStatus: (_, number, sha, uuid) =>
        Effect.suspend(() => {
          const outcome = answer(number, sha, uuid);
          return Effect.as(self.ranAfterMerge(), outcome);
        }),
      mergeState: (_, number) =>
        ok(() => ({ merged: s.mergeCommits.has(number), head: s.head(number) })),
      mergedAs: (_, number, head) =>
        ok(() => {
          const sha = s.mergeCommits.get(number);
          return sha !== undefined && s.head(number) === head ? Option.some(sha) : Option.none();
        }),
      createBranch: (_, branch, sha) =>
        ok(() => {
          if (s.branches.has(branch)) throw new Error(`${branch} exists`);
          s.branches.set(branch, sha);
        }),
      deleteBranch: (_, branch) =>
        ok(() => {
          if (s.branches.delete(branch)) s.deleted.push(branch);
        }),
      fastForwardBranch: (_, branch, sha) =>
        ok(() => {
          if (!s.branches.has(branch)) throw new Error(`${branch} is missing`);
          s.branches.set(branch, sha);
          const i = s.draftHeads.lastIndexOf(branch);
          if (i >= 0) s.draftRuns.push([sha, [...(s.draftLabels.get(1001 + i) ?? [])]]);
        }),
      mergeIntoBranch: (_, branch, head) =>
        ok(() => {
          if (!s.branches.has(branch)) throw new Error(`no branch ${branch}`);
          const number = s.sortedPrs().find((pr) => s.head(pr.number) === head)?.number;
          if (number === undefined) throw new Error("a PR head");
          const layers = s.upTo(number);
          if (layers.some((n) => s.conflicts.includes(n))) return Option.none();
          let tree = s.tree(s.branches.get(branch) ?? "");
          for (const n of layers) tree = `${tree}-${n}`;
          const sha = `${branch}@${tree}`;
          s.trees.set(sha, tree);
          s.branches.set(branch, sha);
          return Option.some({ sha, tree });
        }),
      openDraftPr: (_, head, base, title) =>
        ok(() => {
          if (!s.branches.has(head) || (base !== "main" && !s.branches.has(base))) {
            throw new Error("a draft PR of unknown branches");
          }
          s.drafts.push(title);
          s.draftHeads.push(head);
          s.draftRuns.push([s.branches.get(head) ?? "", []]);
          return 1000 + s.drafts.length;
        }),
      commitTree: (_, sha) => ok(() => s.tree(sha)),
      commit: (_, sha) =>
        ok(() => ({ tree: s.tree(sha), ...(s.made.get(sha) ?? { parents: [], message: "" }) })),
      // The TypeScript contract: a label the repo has already is no failure. The Rust's fake
      // asserted it was never created twice.
      createLabel: (_, label: RepoConfig.LabelSpec) =>
        ok(() => {
          if (s.repoLabels.includes(label.name)) {
            self.violation("createLabel", [label], "a label created twice");
            return;
          }
          s.repoLabels.push(label.name);
        }),
      // GitHub's labels are a set: one put on twice is on once, as a step tried again puts it.
      // The Rust's fake pushed it again, which no Rust test reached. A write the loop repeats
      // needlessly still shows in the write log the crash sweep compares.
      // A PR GitHub has not answers not found; a batch's draft PRs are the fake's own.
      addLabel: (_, number, label) =>
        Effect.suspend((): Effect.Effect<void, GitHubError> => {
          if (s.refusingLabelsOn.includes(number)) {
            return fail(`POST /issues/${number}/labels: 422 Unprocessable Entity`);
          }
          const pr = s.prs.get(number);
          if (pr !== undefined) {
            if (!pr.labels.includes(label)) s.asApp(() => (pr.labels = [...pr.labels, label]));
            return Effect.void;
          }
          if (number <= 1000 || number > 1000 + s.drafts.length) {
            return notFound(`issue ${number}`);
          }
          const labels = s.draftLabels.get(number) ?? [];
          if (!labels.includes(label)) labels.push(label);
          s.draftLabels.set(number, labels);
          return Effect.void;
        }),
      removeLabel: (_, number, label) =>
        Effect.suspend(() => {
          if (s.failingLabelRemovals > 0 || s.refusingLabelsOn.includes(number)) {
            if (s.failingLabelRemovals > 0) s.failingLabelRemovals -= 1;
            return fail(`DELETE /issues/${number}/labels/${label}: 502 Bad Gateway`);
          }
          // GitHub answers a label the PR does not have, or a PR it has not, with a 404, which
          // the client answers as done: the label is off.
          const pr = s.prs.get(number);
          if (pr !== undefined) s.asApp(() => (pr.labels = pr.labels.filter((l) => l !== label)));
          return Effect.void;
        }),
      dismissReviewsMarked: (_, number) =>
        ok(() => {
          s.dismissed.push(number);
          const pr = s.pr(number);
          pr.reviewDecision = Option.none();
          pr.details = PullRequest.emptyPrDetails;
          return 1;
        }),
      approve: (_, number, head) =>
        ok(() => {
          s.approved.push([number, head]);
          const pr = s.pr(number);
          pr.reviewDecision = Option.some("APPROVED");
          pr.details = {
            ...PullRequest.emptyPrDetails,
            latestOpinionatedReviews: [
              { state: "APPROVED", viewerDidAuthor: true, author: Option.none() },
            ],
          };
        }),
      // As the TypeScript contract has it: by the id the caller kept, else by the marker, else a
      // new comment. A second status comment on one PR is what the Rust's never makes.
      stickyComment: (_, number, body, known) =>
        Effect.suspend((): Effect.Effect<number, GitHubError> => {
          if (!s.prs.has(number)) return notFound(`issue ${number}`);
          if (s.failingComments > 0) {
            s.failingComments -= 1;
            return fail(`POST /issues/${number}/comments: 502 Bad Gateway`);
          }
          const on = s.failingCommentsOn.indexOf(number);
          if (on >= 0) {
            s.failingCommentsOn.splice(on, 1);
            return fail(`POST /issues/${number}/comments: 502 Bad Gateway`);
          }
          s.comments.push([number, body]);
          const byId = Option.flatMap(known, (id) =>
            Option.fromNullishOr(s.issueComments.find((c) => c.id === id && c.pr === number)),
          );
          const found = Option.isSome(byId)
            ? byId
            : s.commentListLags
              ? Option.none()
              : Option.fromNullishOr(s.issueComments.find((c) => c.pr === number));
          if (Option.isSome(found)) {
            found.value.body = body;
            return Effect.succeed(found.value.id);
          }
          if (s.issueComments.some((c) => c.pr === number)) {
            self.violation("stickyComment", [number, body, known], "a second status comment");
          }
          const id = 100 + s.issueComments.length;
          s.issueComments.push({ id, pr: number, body });
          return Effect.succeed(id);
        }),
    });
  }
}
