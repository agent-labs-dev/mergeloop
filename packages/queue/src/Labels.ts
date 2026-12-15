// The one place that knows the queue's own label writes can be ahead of what GitHub shows.
//
// A step that ends or begins an enqueue commits it whole, and the labels it requires go out after
// the commit, through the outbox (`Outbox.ts`). Until GitHub shows them, a read of GitHub may not:
// the write is not made yet, is retried while GitHub refuses it, or was made and the read is older
// than it (GraphQL lags a REST write). Every PR the steps read comes through here.
//
// The view only ever withholds. A label the queue is taking off and GitHub still shows is shown
// off: the queue does not admit a PR it is letting go. A label the queue is putting on and GitHub
// does not show yet is never shown on; it is named in the PR's `adding`, so a step can tell a label
// on its way from one a person took off, and waits for it. So admitting a PR, starting its job,
// merging it and billing it each stand on a label GitHub itself shows: a write of the queue's that
// is wrong, stale or never made can keep a PR out a while, and never put one in.
//
// No clock decides anything here. A write's place in time is its place in the PR's label history.
// GitHub counts a PR's label events with every read of them (`labelEventCount`), so each event of
// the last ones a read shows has an index in the PR's whole history. A write keeps how many label
// events the read it was decided from counted (its baseline), and "later than it" means an index
// at or past that count. A read that lags ends at a smaller count: nothing of it is later. A read
// whose count and events do not add up (fewer events than a full page, and a count that is not
// theirs; or more events than its count) places nothing: its PR is `unread` for that read, and
// nothing is decided of it. Who made an event is its actor: one this App's installation made is
// the queue's; any other actor's is someone else's decision (a person acting through MergeLoop's
// CLI or MCP acts with their own token, so theirs).
//
// The two rules:
// - Opposed: a write is opposed by another actor's event for its label, in the opposite
//   direction, later in the history than its baseline. It is then not made: whoever put the
//   trigger back after the queue decided to take it off decided later, and that stands. A read
//   whose window starts past the baseline cannot say a write is not opposed: the delivery reads
//   further back (`Outbox.ts`).
// - Settled: a write is settled by its own write appearing in the history (an event of the
//   queue's, for its label and direction, later than its baseline, and claimed by no earlier
//   write of the queue's, on a read whose labels show it too), by any other actor's later event
//   for its label, or by its label gone from the repo. A settled write applies no more. A write of
//   the queue's that a read shows settles every earlier one of its label too: GitHub shows the
//   later. A read whose labels lag its own history settles nothing of the queue's by it.
//
// Every label write has its baseline from the step that decided it: the count of a read of its PR
// in that step, or the store's count of the PR at the queue's last read of it, moved forward only
// (`QueueStore.sawLabels`). A step with neither decides no write of that PR (`Pending.commit`).
// An item the read cannot take for an event of a named label keeps its index and is skipped.
import type { PrNumber, RepoConfig } from "@mergeloop/core";
import {
  GitHub,
  type GitHubError,
  GitHubFailed,
  LABEL_EVENTS,
  PullRequest,
} from "@mergeloop/github";
import { type Baseline, type LabelEffect, QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Op } from "./Outbox.ts";

type LabelOp = Extract<Op, { op: "label" }>;

const opOf = (e: LabelEffect): LabelOp => e.op as LabelOp;

/** The event a write makes on GitHub's label history. */
const madeAs = (op: LabelOp) => (op.change === "add" ? "labeled" : "unlabeled");

type Event = Extract<PullRequest.LabelEvent, { readonly label: string }>;

/** What a read shows of a PR's label history: its last events, and their count in all. */
export type History = PullRequest.LabelHistory;

/**
 * Where a read of `history`, which asked for its last `page` events, stands: how many label events
 * it counts. None when it gives no count, or a count its events do not add up to: more events than
 * it counts, or fewer than a page and a count that is not theirs.
 */
export const baselineOf = (history: History, page = LABEL_EVENTS): Baseline | undefined => {
  const count = history.labelEventCount;
  const shown = history.labelEvents.length;
  if (count === undefined || count < shown || shown > page) return undefined;
  return shown < page && count !== shown ? undefined : count;
};

/** The named events of `history` with their indexes in the PR's whole history, if it is placed. */
const placed = (
  history: History,
  page: number,
):
  | { readonly first: number; readonly events: ReadonlyArray<readonly [number, Event]> }
  | undefined => {
  const count = baselineOf(history, page);
  if (count === undefined) return undefined;
  const first = count - history.labelEvents.length;
  return {
    first,
    events: history.labelEvents.flatMap((e, i) =>
      e.kind === "unreadable" ? [] : [[first + i, e] as const],
    ),
  };
};

/** The events of `history` later than `after`, in order; `undefined` when the read is unplaced. */
export const laterThan = (
  history: History,
  after: Baseline,
  page = LABEL_EVENTS,
): ReadonlyArray<Event> | undefined =>
  placed(history, page)
    ?.events.filter(([i]) => i >= after)
    .map(([, e]) => e);

/**
 * Whether another actor changed `effect`'s label against it later than its baseline, as the read
 * `history` shows: then the write is not made. `undefined` when the read cannot say: it is
 * unplaced; it lags, counting fewer events than the baseline; or it shows no opposing event and
 * starts past the baseline, so events it does not show could oppose.
 */
export const opposed = (
  effect: LabelEffect,
  history: History,
  page = LABEL_EVENTS,
): boolean | undefined => {
  const read = placed(history, page);
  if (read === undefined || (history.labelEventCount ?? 0) < effect.after) return undefined;
  const op = opOf(effect);
  const against = op.change === "remove" ? "labeled" : "unlabeled";
  const seen = read.events.some(
    ([i, ev]) =>
      i >= effect.after && ev.label === op.label && ev.kind === against && ev.byApp !== true,
  );
  if (seen) return true;
  return read.first > effect.after ? undefined : false;
};

/** What a read settles of a PR's writes: each settled, and the event of its own each claimed. */
interface Settled {
  readonly seqs: ReadonlyArray<number>;
  readonly claimed: ReadonlyMap<number, string>;
}

/**
 * What a read settles of `effects`, one PR's label writes in order, settled ones too: by its
 * history, and its `labels`, which must show a write of the queue's its history shows.
 */
export const settles = (
  effects: ReadonlyArray<LabelEffect>,
  read: History & { readonly labels: ReadonlyArray<string> },
): Settled => {
  const taken = new Set(effects.flatMap((e) => Option.toArray(e.claimed)));
  const seqs = new Set<number>();
  const claimed = new Map<number, string>();
  for (const e of effects) {
    if (Option.isSome(e.settled)) continue;
    const later = laterThan(read, e.after);
    if (later === undefined) continue;
    const op = opOf(e);
    const ofLabel = later.filter((ev) => ev.label === op.label);
    if (ofLabel.some((ev) => ev.byApp !== true)) {
      seqs.add(e.seq);
      continue;
    }
    // Only a write GitHub took shows as an event of the queue's, on labels that show it.
    if (Option.isNone(e.delivered) || read.labels.includes(op.label) !== (op.change === "add")) {
      continue;
    }
    const own = ofLabel.find(
      (ev) =>
        ev.byApp === true && ev.kind === madeAs(op) && ev.id !== undefined && !taken.has(ev.id),
    );
    if (own?.id === undefined) continue;
    seqs.add(e.seq);
    claimed.set(e.seq, own.id);
    taken.add(own.id);
  }
  for (const [seq] of claimed) {
    const label = opOf(effects.find((e) => e.seq === seq) as LabelEffect).label;
    for (const e of effects) {
      if (e.seq < seq && Option.isNone(e.settled) && opOf(e).label === label) seqs.add(e.seq);
    }
  }
  return { seqs: [...seqs].sort((a, b) => a - b), claimed };
};

/**
 * Where each PR's label history stood at the queue's last read of it: the baseline a label write
 * decided now keeps (`Pending.label`). Filled by the view's reads, each merged with the store's
 * count, so it moves forward only, in this alarm and across them.
 */
export class Reads {
  private readonly last = new Map<number, Baseline>();
  /** PR `pr`'s history stood at `count`, or later. */
  saw(pr: number, count: Baseline): void {
    this.last.set(pr, Math.max(count, this.last.get(pr) ?? 0));
  }
  baseline(pr: PrNumber): Baseline | undefined {
    return this.last.get(pr);
  }
}

/** The queue's `Reads`: a step's label writes are placed by what its reads showed. */
export const LabelReads = Context.Reference<Reads>("@mergeloop/queue/LabelReads", {
  defaultValue: () => new Reads(),
});

/**
 * PR `pr` as the queue decided it, and what this read settles of its writes: each label the
 * queue's last write of it still to settle takes off, off; each it puts on that GitHub does not
 * show, in `adding`, never in `labels`.
 */
export const shown = (
  pr: PullRequest.PullRequest,
  effects: ReadonlyArray<LabelEffect>,
): readonly [PullRequest.PullRequest, Settled] => {
  const own = effects.filter((e) => e.pr === pr.number);
  const settled = settles(own, pr);
  const last = new Map<string, LabelOp["change"]>();
  for (const e of own) {
    if (Option.isSome(e.settled) || settled.seqs.includes(e.seq)) continue;
    last.set(opOf(e).label, opOf(e).change);
  }
  const off = [...last].filter(([, change]) => change === "remove").map(([l]) => l);
  const adding = [...last]
    .filter(([l, change]) => change === "add" && !pr.labels.includes(l))
    .map(([l]) => l);
  if (off.every((l) => !pr.labels.includes(l)) && adding.length === 0) return [pr, settled];
  const view = { ...pr, labels: pr.labels.filter((l) => !off.includes(l)) };
  return [adding.length === 0 ? view : { ...view, adding }, settled];
};

/** How the view shows a PR over GitHub's read of it, and what the read settles: `shown`. */
export type Show = typeof shown;

/**
 * The view's `Show`: `shown`. Whatever it returns, a PR is admitted, run, merged and billed only
 * on the labels GitHub itself showed (`onGitHub`), which the view sets past it: a test puts an
 * adversary here to hold the loop to that.
 */
export const ShowLabels = Context.Reference<Show>("@mergeloop/queue/ShowLabels", {
  defaultValue: () => shown,
});

/** `show`'s view of `pr`, with the labels GitHub showed it with. */
const asShown =
  (show: Show): Show =>
  (pr, effects) => {
    const [view, settled] = show(pr, effects);
    return [{ ...view, onGitHub: pr.labels }, settled];
  };

/**
 * A repo's snapshot as the queue decided it: each listed PR as `show` shows it, kept in a list
 * while it shows that list's label. A PR whose read does not add up is named in `unread`.
 */
const shownSnapshot = (
  snap: PullRequest.RepoSnapshot,
  labels: RepoConfig.Labels,
  effects: ReadonlyArray<LabelEffect>,
  show: Show,
): readonly [PullRequest.RepoSnapshot, ReadonlyArray<Settled>] => {
  const settled: Array<Settled> = [];
  const seen = new Map<number, PullRequest.PullRequest>();
  const unread: Array<PrNumber> = [];
  for (const pr of [...snap.labeled, ...snap.failed]) {
    if (seen.has(pr.number)) continue;
    const [view, s] = show(pr, effects);
    settled.push(s);
    seen.set(pr.number, view);
    if (baselineOf(pr) === undefined) unread.push(pr.number);
  }
  // Each list is of the PRs GitHub listed that show its label, in the order GitHub listed them.
  const listed = [...seen.values()];
  const view = {
    ...snap,
    labeled: listed.filter((pr) => PullRequest.hasLabel(pr, labels.trigger)),
    failed: listed.filter((pr) => PullRequest.hasLabel(pr, labels.failed)),
  };
  return [unread.length === 0 ? view : { ...view, unread }, settled];
};

/**
 * GitHub as the steps read it: every PR as the queue decided it (`shown`), each read counting
 * where the PR's label history stands (`reads`, kept by the store too).
 *
 * A read whose count and events do not add up counts nothing and settles nothing: a label write
 * of its PR stands on the count the queue kept, or is not decided (`Pending.commit`). In a
 * snapshot, such a PR is named in `unread`, and nothing is decided of it this time.
 *
 * What a read settles, and the counts it saw, commit in a transaction of their own: what GitHub
 * shows is true whatever the step then does. A store that fails the view fails the read, as
 * GitHub failing it would: its step runs again.
 */
export const asDecided = (
  gh: GitHub["Service"],
  reads: Reads,
): Effect.Effect<GitHub["Service"], never, QueueStore | RepoStore> =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    const store = yield* RepoStore;
    const show = asShown(yield* ShowLabels);
    const effects = Effect.mapError(
      q.labelEffects,
      (e) => new GitHubFailed({ reason: `the label view's read: ${e.message}` }),
    );
    /** Commits what reads of `prs` settled and counted. */
    const record = (prs: ReadonlyArray<PullRequest.PullRequest>, settled: ReadonlyArray<Settled>) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const counts = new Map<number, Baseline>();
        for (const pr of prs) {
          const count = baselineOf(pr);
          if (count !== undefined) counts.set(pr.number, count);
        }
        const seqs = settled.flatMap((s) => s.seqs);
        const claimed = new Map(settled.flatMap((s) => [...s.claimed]));
        const known = yield* store.transaction(
          Effect.gen(function* () {
            yield* q.settle(seqs, now, claimed);
            yield* q.sawLabels([...counts], now);
            return yield* q.labelReads([...counts.keys()]);
          }),
        );
        for (const [pr, count] of known) reads.saw(pr, count);
      }).pipe(
        Effect.mapError(
          (e) => new GitHubFailed({ reason: `the label view's record: ${e.message}` }),
        ),
      );
    /** `read`, of PR `n`: failing otherwise than by GitHub's limit, it names the PR it failed for. */
    const ofPr = <A>(n: number, read: Effect.Effect<A, GitHubError>) =>
      Effect.mapError(read, (e) =>
        e._tag === "GitHubFailed" && e.of === undefined
          ? new GitHubFailed({ reason: e.reason, of: n })
          : e,
      );
    return GitHub.of({
      ...gh,
      pullHead: (repo, n) => ofPr(n, gh.pullHead(repo, n)),
      stackLayers: (repo, stack) => ofPr(stack, gh.stackLayers(repo, stack)),
      mergedAs: (repo, n, head) => ofPr(n, gh.mergedAs(repo, n, head)),
      unresolvedThreads: (repo, n) => ofPr(n, gh.unresolvedThreads(repo, n)),
      fixesUsed: (repo, n) => ofPr(n, gh.fixesUsed(repo, n)),
      snapshot: (repo, labels) =>
        Effect.gen(function* () {
          const snap = yield* gh.snapshot(repo, labels);
          const all = yield* effects;
          const [view, settled] = shownSnapshot(snap, labels, all, show);
          // A label the repo no longer has is on no PR: the writes of it are settled.
          const gone = all
            .filter((e) => Option.isNone(e.settled) && snap.missingLabels.includes(opOf(e).label))
            .map((e) => e.seq);
          yield* record(
            [...snap.labeled, ...snap.failed],
            [...settled, { seqs: gone, claimed: new Map() }],
          );
          return view;
        }),
      pullRequest: (repo, number) =>
        Effect.gen(function* () {
          const pr = yield* ofPr(number, gh.pullRequest(repo, number));
          const all = yield* effects;
          const [view, settled] = show(pr, all);
          yield* record([pr], [settled]);
          return view;
        }),
    });
  });
