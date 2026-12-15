// The label view (`Labels.ts`) on its own: which of a PR's label events oppose a write of the
// queue's, which settle it, and what a read shows of the writes not settled. No time decides any
// of it: an event's place is its index in the PR's whole history, which GitHub's count of the PR's
// label events gives every event a read shows, and its actor says whose it is.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import type { PullRequest } from "@mergeloop/github";
import type { Baseline, LabelEffect } from "@mergeloop/store";
import * as Option from "effect/Option";
import { baselineOf, fresh, type History, opposed, Reads, settles, shown } from "../src/Labels.ts";
import { ruleOfLater } from "./support/ruleOfLater.ts";

const TRIGGER = "mergeloop";
const FAILED = "mergeloop:failed";
const effect = (
  seq: number,
  change: "add" | "remove",
  label: string,
  after: Baseline,
  more: Partial<LabelEffect> = {},
): LabelEffect => ({
  seq,
  pr: 1,
  op: { op: "label", pr: 1, change, label },
  decided: 0,
  after,
  delivered: Option.none(),
  refused: false,
  settled: Option.none(),
  claimed: Option.none(),
  ...more,
});

const delivered = { delivered: Option.some(0) };

/** An event with node id `id`, made by this App when `app`, else by someone else. */
const ev = (
  id: string,
  kind: "labeled" | "unlabeled",
  label: string,
  app = false,
): PullRequest.LabelEvent => ({ kind, label, at: 0, id, ...(app ? { byApp: true as const } : {}) });

/** A read showing `events`, the last of the PR's `count` label events (all of them by default). */
const read = (
  events: ReadonlyArray<PullRequest.LabelEvent>,
  count = events.length,
  labels: ReadonlyArray<string> = [],
): History & { readonly labels: ReadonlyArray<string> } => ({
  labelEvents: events,
  labelEventCount: count,
  labels,
});

const pr = (
  labels: ReadonlyArray<string>,
  labelEvents: ReadonlyArray<PullRequest.LabelEvent>,
  number = 1,
) =>
  ({
    number: number as PrNumber,
    state: "OPEN",
    labels,
    labelEvents,
    labelEventCount: labelEvents.length,
  }) as unknown as PullRequest.PullRequest;

/** `opposed` on `history` as `fresh` takes it, behind nothing: `undefined` when it cannot. */
const oppose = (effect: LabelEffect, history: History, page?: number) => {
  const read = fresh(history, 0, page);
  return read === undefined ? undefined : opposed(effect, read);
};

/** `settles` on `read` as `fresh` takes it: nothing when it cannot. */
const settle = (
  effects: ReadonlyArray<LabelEffect>,
  read: History & { readonly labels: ReadonlyArray<string> },
) => {
  const f = fresh(read, 0);
  return f === undefined ? { seqs: [], claimed: new Map() } : settles(effects, f, read.labels);
};

/** `shown` on `pr`'s read as `fresh` takes it. */
const showRead = (pr: PullRequest.PullRequest, effects: ReadonlyArray<LabelEffect>) =>
  shown(pr, effects, fresh(pr, 0));

/** A person's labeling, before any decision: where each decision below stands (one event). */
const start = ev("E0", "labeled", TRIGGER);

describe("a write is opposed by another actor's change against it after its baseline", () => {
  const take = effect(1, "remove", TRIGGER, 1);

  it("isOpposedByAPersonPuttingTheLabelBackAfterIt", () => {
    expect(oppose(take, read([start, ev("P", "labeled", TRIGGER)]))).toBe(true);
  });

  it("isNotOpposedByTheQueuesOwnEventHoweverLateItLanded", () => {
    // The queue's own earlier write landing late, after an eviction or with GitHub's clock off by
    // any amount: its actor says it is the queue's.
    expect(oppose(take, read([start, ev("Q", "labeled", TRIGGER, true)]))).toBe(false);
  });

  it("isNotOpposedByWhatItsDecidingReadShowedAlready", () => {
    // A person's change the deciding read showed, however close in time to the decision.
    const seen = effect(1, "remove", TRIGGER, 2);
    expect(oppose(seen, read([start, ev("P", "labeled", TRIGGER)]))).toBe(false);
  });

  it("isOpposedByAPersonsChangeTheDecidingReadDidNotShowEvenInTheSameSecond", () => {
    // GitHub dates events to the second: the change and the decision share one. Only the place
    // in the history counts.
    expect(oppose(take, read([start, ev("P", "labeled", TRIGGER)]))).toBe(true);
  });

  it("isNotOpposedByAChangeOfAnotherLabelOrInItsOwnDirection", () => {
    expect(oppose(take, read([start, ev("P", "labeled", "bug")]))).toBe(false);
    expect(oppose(take, read([start, ev("P", "unlabeled", TRIGGER)]))).toBe(false);
    const put = effect(1, "add", TRIGGER, 1);
    expect(oppose(put, read([start, ev("P", "unlabeled", TRIGGER)]))).toBe(true);
    expect(oppose(put, read([start, ev("P", "labeled", TRIGGER)]))).toBe(false);
  });

  it("placesAWindowThatMovedOnByItsCount", () => {
    // 30 events in all, the read showing the last 20: the person's is the 30th, after the 1st.
    const window = [
      ...Array.from({ length: 19 }, (_, i) => ev(`X${i}`, "labeled", "bug")),
      ev("P", "labeled", TRIGGER),
    ];
    expect(oppose(take, read(window, 30))).toBe(true);
    // Decided at 30, the same person's event is not later.
    expect(oppose(effect(1, "remove", TRIGGER, 30), read(window, 30))).toBe(false);
  });

  it("cannotSayOnAReadThatLags", () => {
    // Decided at 2: a read that ends at 1, or at 0, cannot show what came after the decision.
    const decided = effect(1, "remove", TRIGGER, 2);
    expect(oppose(decided, read([start]))).toBeUndefined();
    expect(oppose(decided, read([]))).toBeUndefined();
    // One that ends at the baseline shows that nothing came after.
    expect(oppose(decided, read([start, ev("Q", "labeled", "bug")]))).toBe(false);
  });

  it("cannotSayWhenTheReadIsUnplaced", () => {
    const uncounted = { labelEvents: [start, ev("P", "labeled", TRIGGER)] };
    expect(oppose(take, uncounted)).toBeUndefined();
    // A count less than the events shown is no count.
    expect(oppose(take, read([start, ev("P", "labeled", TRIGGER)], 1))).toBeUndefined();
    // Fewer events than a page, and a count that is not theirs: GitHub counted at another moment
    // than it listed, so the events cannot be placed.
    expect(oppose(take, read([start], 2))).toBeUndefined();
  });

  it("cannotSayWhenTheWindowStartsPastTheBaselineAndShowsNoOpposition", () => {
    // 30 events, the read showing 11 to 30, the write decided at 3: events 3 to 10 are unseen.
    const window = Array.from({ length: 20 }, (_, i) => ev(`X${i}`, "labeled", "bug"));
    expect(oppose(effect(1, "remove", TRIGGER, 3), read(window, 30))).toBeUndefined();
    // Read back far enough, as the delivery does, it can say.
    const longer = [
      ...Array.from({ length: 10 }, (_, i) => ev(`Y${i}`, "labeled", "bug")),
      ...window,
    ];
    expect(oppose(effect(1, "remove", TRIGGER, 3), read(longer, 30), 100)).toBe(false);
    expect(oppose(effect(1, "remove", TRIGGER, 10), read(window, 30))).toBe(false);
  });

  it("skipsAnItemTheReadCouldNotTakeAndKeepsItsPlace", () => {
    const gone: PullRequest.LabelEvent = { kind: "unreadable", id: "X" };
    expect(oppose(take, read([start, gone, ev("P", "labeled", TRIGGER)]))).toBe(true);
    expect(oppose(take, read([start, gone]))).toBe(false);
    // The unreadable item takes index 1: a write decided after it is opposed only by what follows.
    expect(
      oppose(effect(1, "remove", TRIGGER, 3), read([start, gone, ev("P", "labeled", TRIGGER)])),
    ).toBe(false);
  });
});

describe("a write is settled by its own event, or by anyone else's later change of its label", () => {
  it("isSettledByItsOwnEventAfterItsBaselineAndClaimsIt", () => {
    const take = effect(1, "remove", TRIGGER, 1, delivered);
    expect(settle([take], read([start, ev("Q", "unlabeled", TRIGGER, true)]))).toEqual({
      seqs: [1],
      claimed: new Map([[1, "Q"]]),
    });
  });

  it("isNotSettledBeforeGitHubTookIt", () => {
    // An earlier ending's removal, long settled, left its event: a new removal not yet made is no
    // more settled by it than by its own baseline.
    const old = effect(1, "remove", TRIGGER, 1, {
      ...delivered,
      settled: Option.some(0),
      claimed: Option.some("Q"),
    });
    const fresh = effect(2, "remove", TRIGGER, 3);
    const history = [start, ev("Q", "unlabeled", TRIGGER, true), ev("P", "labeled", TRIGGER)];
    expect(settle([old, fresh], read(history, 3, [TRIGGER])).seqs).toEqual([]);
  });

  it("isNotSettledByItsOwnKindOfEventBeforeGitHubTookIt", () => {
    // A removal like it, made by the queue after the baseline: not this write's, not yet made.
    const take = effect(1, "remove", TRIGGER, 1);
    expect(settle([take], read([start, ev("Q", "unlabeled", TRIGGER, true)])).seqs).toEqual([]);
  });

  it("isSettledByNothingWhenUnplaced", () => {
    const placed = effect(1, "remove", TRIGGER, 0, delivered);
    expect(
      settle([placed], { labelEvents: [ev("P", "unlabeled", TRIGGER)], labels: [] }).seqs,
    ).toEqual([]);
  });

  it("letsOneEventSettleOneWriteOfItsOwn", () => {
    // Two removals the same, both made, one event GitHub shows: it is the first's.
    const first = effect(1, "remove", TRIGGER, 1, delivered);
    const second = effect(2, "remove", TRIGGER, 1, delivered);
    expect(settle([first, second], read([start, ev("Q", "unlabeled", TRIGGER, true)]))).toEqual({
      seqs: [1],
      claimed: new Map([[1, "Q"]]),
    });
  });

  it("neverTakesAnEventAnEarlierWriteClaimed", () => {
    const old = effect(1, "remove", TRIGGER, 1, {
      ...delivered,
      settled: Option.some(0),
      claimed: Option.some("Q"),
    });
    const again = effect(2, "remove", TRIGGER, 1, delivered);
    const history = [start, ev("Q", "unlabeled", TRIGGER, true)];
    expect(settle([old, again], read(history)).seqs).toEqual([]);
    const own = [
      ...history,
      ev("L", "labeled", TRIGGER, true),
      ev("R", "unlabeled", TRIGGER, true),
    ];
    expect(settle([old, again], read(own)).claimed).toEqual(new Map([[2, "R"]]));
  });

  it("isNotSettledByAnEventOfTheQueuesInTheOtherDirection", () => {
    const take = effect(1, "remove", TRIGGER, 1, delivered);
    expect(
      settle([take], read([start, ev("Q", "labeled", TRIGGER, true)], 2, [TRIGGER])).seqs,
    ).toEqual([]);
  });

  it("isSettledByAnotherActorsLaterChangeOfItsLabelWhetherMadeOrRefused", () => {
    const refused = effect(1, "remove", TRIGGER, 1, { refused: true });
    expect(settle([refused], read([start, ev("P", "unlabeled", TRIGGER)])).seqs).toEqual([1]);
    expect(settle([refused], read([start, ev("P", "labeled", "bug")], 2, [TRIGGER])).seqs).toEqual(
      [],
    );
    expect(settle([refused], read([start], 1, [TRIGGER])).seqs).toEqual([]);
  });

  it("isSettledWhenALaterWriteOfTheQueuesForItsLabelShowsAndNoOtherLabels", () => {
    // The first write made no change GitHub shows (the label was off already); the later one
    // landed. GitHub shows the later: the first applies no more. A write of another label stays.
    const first = effect(1, "remove", TRIGGER, 1, delivered);
    const later = effect(2, "add", TRIGGER, 1, delivered);
    const other = effect(3, "add", FAILED, 1, delivered);
    const { seqs } = settle(
      [first, later, other],
      read([start, ev("Q", "labeled", TRIGGER, true)], 2, [TRIGGER]),
    );
    expect(seqs).toEqual([1, 2]);
    // An earlier write of another label is not settled by a later one of this.
    const failedFirst = effect(1, "add", FAILED, 1);
    const removal = effect(2, "remove", TRIGGER, 1, delivered);
    const history = read([start, ev("Q", "unlabeled", TRIGGER, true)], 2, []);
    expect(settle([failedFirst, removal], history).seqs).toEqual([2]);
  });

  it("settlesNothingByAReadOlderThanItsWrite", () => {
    // GraphQL lagging a REST write: the read shows nothing after the baseline.
    const take = effect(1, "remove", TRIGGER, 1, delivered);
    expect(settle([take], read([start], 1, [TRIGGER])).seqs).toEqual([]);
  });

  it("settlesNothingByAReadThatLagsBehindItsBaseline", () => {
    // Decided at 2; the read ends at 1: the person's old labeling in it is no later change.
    const take = effect(1, "remove", TRIGGER, 2);
    expect(settle([take], read([start], 1, [TRIGGER])).seqs).toEqual([]);
  });

  it("settlesNothingByAReadWhoseLabelsLagItsHistory", () => {
    // The history shows the removal; the labels, read with it, still the trigger.
    const take = effect(1, "remove", TRIGGER, 1, delivered);
    const history = [start, ev("Q", "unlabeled", TRIGGER, true)];
    expect(settle([take], read(history, 2, [TRIGGER])).seqs).toEqual([]);
    expect(settle([take], read(history, 2, [])).seqs).toEqual([1]);
  });
});

describe("a read shows the writes not settled", () => {
  it("isShownUntilSettledAndNotAfterEvenIfTheHistoryNoLongerShowsIt", () => {
    const take = effect(1, "remove", TRIGGER, 1, delivered);
    const [view] = showRead(pr([TRIGGER], []), [take]);
    expect(view.labels).toEqual([]);
    const settled = { ...take, settled: Option.some(1) };
    const [shownAfter] = showRead(pr([TRIGGER], []), [settled]);
    expect(shownAfter.labels).toEqual([TRIGGER]);
  });

  it("showsGitHubAsItIsOnTheReadThatSettlesIt", () => {
    const take = effect(1, "remove", TRIGGER, 1, delivered);
    const [view, settled] = showRead(pr([TRIGGER], [start, ev("P", "labeled", TRIGGER)]), [take]);
    expect(view.labels).toEqual([TRIGGER]);
    expect(settled.seqs).toEqual([1]);
  });

  it("takesOffWhatItRemovesAndNeverShowsOnWhatItAdds", () => {
    const writes = [effect(1, "add", FAILED, 1), effect(2, "remove", TRIGGER, 1)];
    const [view] = showRead(pr([TRIGGER, "bug"], [start]), writes);
    expect(view.labels).toEqual(["bug"]);
    expect(view.adding).toEqual([FAILED]);
  });

  it("namesAnAddGitHubDoesNotShowInAddingOnly", () => {
    const put = effect(1, "add", TRIGGER, 1, delivered);
    const [off] = showRead(pr([], [start]), [put]);
    expect(off.labels).toEqual([]);
    expect(off.adding).toEqual([TRIGGER]);
    // GitHub shows it: as GitHub shows it, nothing more.
    const [on] = showRead(pr([TRIGGER], [start]), [put]);
    expect(on.labels).toEqual([TRIGGER]);
    expect(on.adding).toBeUndefined();
  });

  it("goesByTheLastWriteOfEachLabel", () => {
    const addThenRemove = [effect(1, "add", TRIGGER, 1), effect(2, "remove", TRIGGER, 1)];
    const [taken] = showRead(pr([], [start]), addThenRemove);
    expect([taken.labels, taken.adding]).toEqual([[], undefined]);
    const removeThenAdd = [effect(1, "remove", TRIGGER, 1), effect(2, "add", TRIGGER, 1)];
    const [put] = showRead(pr([TRIGGER], [start]), removeThenAdd);
    expect([put.labels, put.adding]).toEqual([[TRIGGER], undefined]);
  });

  it("appliesOnlyThePrsOwnWrites", () => {
    const another = { ...effect(1, "remove", TRIGGER, 1), pr: 2 };
    const [view] = showRead(pr([TRIGGER], [start]), [another]);
    expect(view.labels).toEqual([TRIGGER]);
  });
});

describe("a read's baseline", () => {
  it("isItsCountOfThePrsLabelEvents", () => {
    expect(baselineOf(read([]))).toBe(0);
    expect(baselineOf(read([start, { kind: "unreadable" }]))).toBe(2);
    const page = Array.from({ length: 20 }, (_, i) => ev(`X${i}`, "labeled", "bug"));
    expect(baselineOf(read(page, 37))).toBe(37);
    // A window shorter than a page is the whole history: its count is its length, or it is none.
    expect(baselineOf(read([start], 37))).toBeUndefined();
    expect(baselineOf(read([start], 2))).toBeUndefined();
    // A longer read asked for its last 100.
    expect(baselineOf(read([...page, ...page], 40), 100)).toBe(40);
    expect(baselineOf(read([...page, ...page], 41), 100)).toBeUndefined();
    expect(baselineOf({ labelEvents: [start] })).toBeUndefined();
    expect(baselineOf(read([start, start], 1))).toBeUndefined();
  });

  it("isKeptPerPrAndMovesOnlyForward", () => {
    const reads = new Reads();
    expect(reads.baseline(1 as PrNumber)).toBeUndefined();
    reads.saw(1, 5);
    reads.saw(1, 3);
    expect(reads.baseline(1 as PrNumber)).toBe(5);
    reads.saw(1, 7);
    expect(reads.baseline(1 as PrNumber)).toBe(7);
    expect(reads.baseline(2 as PrNumber)).toBeUndefined();
  });
});

// Generated: a PR's history of 0 to 60 label events; a read whose window (its last 20 at most)
// ends at every point at or before the true end; a baseline at every position, before the window,
// in it and past its end; events by the queue or by someone else, of the trigger or another label,
// in either direction. Which events are later is exactly those of the window whose index in the
// whole history is at or past the baseline; opposition and settlement follow from them alone.
// A sample of the generated rule of later; every history from 0 to 60 runs in the sweeps.
ruleOfLater([0, 1, 2, 19, 20, 21, 40, 60]);
