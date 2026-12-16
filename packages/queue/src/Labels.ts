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
  isBudgetExceeded,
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

declare const usable: unique symbol;

/**
 * A read of a PR's label history a decision may use: placed, and behind nothing the queue has seen
 * of the PR. Only `fresh` makes one; every decision about the queue's label writes takes one.
 */
export interface Fresh {
  readonly [usable]: true;
  /** How many label events the PR has, as this read counts them. */
  readonly count: Baseline;
  /** The index of its first event in the PR's whole history. */
  readonly first: number;
  /** Its named events, each with its index. */
  readonly events: ReadonlyArray<readonly [number, Event]>;
}

/**
 * The one way a read of a PR's label history (`history`, which asked for its last `page` events)
 * becomes something a decision may use. None when it does not add up (`baselineOf`), or when it is
 * behind what the queue has seen of the PR: a count below `floor`, which each caller makes the
 * largest of the count the queue stored for the PR, every count read of it earlier in the same
 * operation, and the baseline of the write it decides.
 */
export const fresh = (history: History, floor: number, page = LABEL_EVENTS): Fresh | undefined => {
  const count = baselineOf(history, page);
  if (count === undefined || count < floor) return undefined;
  const first = count - history.labelEvents.length;
  return {
    count,
    first,
    events: history.labelEvents.flatMap((e, i) =>
      e.kind === "unreadable" ? [] : [[first + i, e] as const],
    ),
  } as unknown as Fresh;
};

/** The events of `read` later than `after`, in order. */
export const laterThan = (read: Fresh, after: Baseline): ReadonlyArray<Event> =>
  read.events.filter(([i]) => i >= after).map(([, e]) => e);

/**
 * Whether another actor changed `effect`'s label against it later than its baseline, as `read`
 * shows: then the write is not made. `undefined` when the read cannot say: it counts fewer events
 * than the baseline, or it shows no opposing event and starts past the baseline, so events it does
 * not show could oppose.
 */
export const opposed = (effect: LabelEffect, read: Fresh): boolean | undefined => {
  if (read.count < effect.after) return undefined;
  const op = opOf(effect);
  const against = op.change === "remove" ? "labeled" : "unlabeled";
  const seen = laterThan(read, effect.after).some(
    (ev) => ev.label === op.label && ev.kind === against && ev.byApp !== true,
  );
  if (seen) return true;
  return read.first > effect.after ? undefined : false;
};

/** What a read settles of a PR's writes: each settled, and the event of its own each claimed. */
interface Settled {
  readonly seqs: ReadonlyArray<number>;
  readonly claimed: ReadonlyMap<number, string>;
}

/** What a read that cannot be used settles: nothing. */
const nothing: Settled = { seqs: [], claimed: new Map() };

/**
 * What a read settles of `effects`, one PR's label writes in order, settled ones too: by its
 * history, and its `labels`, which must show a write of the queue's its history shows.
 */
export const settles = (
  effects: ReadonlyArray<LabelEffect>,
  read: Fresh,
  labels: ReadonlyArray<string>,
): Settled => {
  const taken = new Set(effects.flatMap((e) => Option.toArray(e.claimed)));
  const seqs = new Set<number>();
  const claimed = new Map<number, string>();
  for (const e of effects) {
    if (Option.isSome(e.settled)) continue;
    const later = laterThan(read, e.after);
    const op = opOf(e);
    const ofLabel = later.filter((ev) => ev.label === op.label);
    if (ofLabel.some((ev) => ev.byApp !== true)) {
      seqs.add(e.seq);
      continue;
    }
    // Only a write GitHub took shows as an event of the queue's, on labels that show it.
    if (Option.isNone(e.delivered) || labels.includes(op.label) !== (op.change === "add")) {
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
  read: Fresh | undefined,
): readonly [PullRequest.PullRequest, Settled] => {
  const own = effects.filter((e) => e.pr === pr.number);
  const settled = read === undefined ? nothing : settles(own, read, pr.labels);
  const last = new Map<string, LabelOp["change"]>();
  const refused = new Set<string>();
  for (const e of own) {
    if (Option.isSome(e.settled) || settled.seqs.includes(e.seq)) continue;
    last.set(opOf(e).label, opOf(e).change);
    if (e.refused) refused.add(opOf(e).label);
    else refused.delete(opOf(e).label);
  }
  const off = [...last].filter(([, change]) => change === "remove").map(([l]) => l);
  const adding = [...last]
    .filter(([l, change]) => change === "add" && !pr.labels.includes(l))
    .map(([l]) => l);
  if (off.every((l) => !pr.labels.includes(l)) && adding.length === 0) return [pr, settled];
  const view = { ...pr, labels: pr.labels.filter((l) => !off.includes(l)) };
  // Of the labels on their way, those GitHub refused for good: they will not come by themselves.
  const stuck = adding.filter((l) => refused.has(l));
  return [
    adding.length === 0
      ? view
      : { ...view, adding, ...(stuck.length === 0 ? {} : { refused: stuck }) },
    settled,
  ];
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
  (pr, effects, read) => {
    const [view, settled] = show(pr, effects, read);
    return [{ ...view, onGitHub: pr.labels }, settled];
  };

/**
 * A repo's snapshot as the queue decided it: each listed PR as `show` shows it, kept in a list
 * while it shows that list's label. A PR whose read is not `fresh` (it does not add up, or is
 * behind the count `stored` for it) is named in `unread`; `counts`, of the fresh ones.
 */
const shownSnapshot = (
  snap: PullRequest.RepoSnapshot,
  labels: RepoConfig.Labels,
  effects: ReadonlyArray<LabelEffect>,
  stored: ReadonlyMap<number, Baseline>,
  show: Show,
): readonly [PullRequest.RepoSnapshot, ReadonlyArray<Settled>, Map<number, Baseline>] => {
  const settled: Array<Settled> = [];
  const seen = new Map<number, PullRequest.PullRequest>();
  const unread: Array<PrNumber> = [];
  const counts = new Map<number, Baseline>();
  for (const pr of [...snap.labeled, ...snap.failed]) {
    if (seen.has(pr.number)) continue;
    const read = fresh(pr, stored.get(pr.number) ?? 0);
    const [view, s] = show(pr, effects, read);
    settled.push(s);
    seen.set(pr.number, view);
    if (read === undefined) unread.push(pr.number);
    else counts.set(pr.number, read.count);
  }
  // Each list is of the PRs GitHub listed that show its label, in the order GitHub listed them.
  const listed = [...seen.values()];
  const view = {
    ...snap,
    labeled: listed.filter((pr) => PullRequest.hasLabel(pr, labels.trigger)),
    failed: listed.filter((pr) => PullRequest.hasLabel(pr, labels.failed)),
  };
  return [unread.length === 0 ? view : { ...view, unread }, settled, counts];
};

/**
 * GitHub as the steps read it: every PR as the queue decided it (`shown`), each read counting
 * where the PR's label history stands (`reads`, kept by the store too).
 *
 * Every read of a PR's label history goes through `fresh`, against the count the queue stored for
 * the PR. One that is not fresh counts nothing and settles nothing, and is no read: in a snapshot,
 * its PR is named in `unread`; read on its own, it fails, naming the PR. Either way nothing is
 * decided of the PR this time (`Loop.withheld`).
 *
 * What a read settles, and the counts it saw, commit in a transaction of their own: what GitHub
 * shows is true whatever the step then does. A store that fails the view fails the read, as
 * GitHub failing it would: its step runs again. A read of one PR names that PR in whatever fails
 * it (`GitHubFailed.of`), the store's part too; what says nothing was sent, or to stop for now (a
 * spent request budget, GitHub's rate limit), and GitHub's answer that a PR is not there, pass as
 * they are.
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
    const stored = (prs: ReadonlyArray<number>) =>
      Effect.mapError(
        q.labelReads(prs),
        (e) => new GitHubFailed({ reason: `the label view's read: ${e.message}` }),
      );
    /** Commits what reads settled, and the counts of the fresh ones. */
    const record = (counts: ReadonlyMap<number, Baseline>, settled: ReadonlyArray<Settled>) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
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
    /**
     * `op`, all of it, about PR `n`: a failure of it names `n`. What says nothing was sent (a spent
     * budget) or to stop for now (GitHub's rate limit), and GitHub's answer that something is not
     * there, pass as they are: each keeps its own class.
     */
    const ofPr = <A, R>(n: number, op: Effect.Effect<A, GitHubError, R>) =>
      Effect.mapError(op, (e) =>
        e._tag === "GitHubFailed" && e.of === undefined && !isBudgetExceeded(e)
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
      labelHistory: (repo, n, last) => ofPr(n, gh.labelHistory(repo, n, last)),
      snapshot: (repo, labels) =>
        Effect.gen(function* () {
          const snap = yield* gh.snapshot(repo, labels);
          const all = yield* effects;
          const listed = [...snap.labeled, ...snap.failed].map((pr) => pr.number);
          const kept = yield* stored([...new Set(listed)]);
          for (const [pr, count] of kept) reads.saw(pr, count);
          const [view, settled, counts] = shownSnapshot(snap, labels, all, kept, show);
          // A label the repo no longer has is on no PR: the writes of it are settled.
          const gone = all
            .filter((e) => Option.isNone(e.settled) && snap.missingLabels.includes(opOf(e).label))
            .map((e) => e.seq);
          yield* record(counts, [...settled, { seqs: gone, claimed: new Map() }]);
          return view;
        }),
      pullRequest: (repo, number) =>
        ofPr(
          number,
          Effect.gen(function* () {
            const pr = yield* gh.pullRequest(repo, number);
            const all = yield* effects;
            const kept = (yield* stored([number])).get(number);
            if (kept !== undefined) reads.saw(number, kept);
            const read = fresh(pr, kept ?? 0);
            // A read the queue cannot use is no read: it fails, naming the PR (`ofPr`), so a
            // step decides nothing of the PR on it.
            if (read === undefined) {
              return yield* new GitHubFailed({
                reason: `#${number}'s label history is behind what the queue read of it, or does not add up`,
              });
            }
            const [view, settled] = show(pr, all, read);
            yield* record(new Map([[number, read.count]]), [settled]);
            return view;
          }),
        ),
    });
  });
