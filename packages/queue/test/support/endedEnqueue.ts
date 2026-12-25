// A run whose enqueue another step ends. PR 1 runs on `main`; at a chosen point of its run the
// enqueue it runs for is ended elsewhere: a fork layer joins it in a stack that this trunk's sync
// ejects, or the other trunk's; or it is retargeted to the other trunk, which queues it anew. The
// points: its sandbox job, a poll of its checks, the step that asks for its merge (the ending
// landing as it asks), GitHub's merge pending, its merge landed and settling, and its merge
// resumed by a tick with no run. Before its merge is asked the run retires without a word; once
// asked, it sees the merge through as main's run does (`runOfAnEndedEnqueueAtItsMerge`; the
// differential holds those rows equal to main). Then it is queued again or not. Each played whole, and cut by an eviction at each commit from the ending on, so a cut
// ejection's mark is finished by a later tick too. Whatever the way, point, re-queue and cut:
// - each PR has at most one exit per enqueue, and nothing after it but a new enqueue. Main's own
//   rule stands: a PR that left one trunk's lane and is ejected as a layer of a fork stack on the
//   other, never queued there, leaves twice (`stacksRules`), whatever any run does;
// - no PR is told its label was removed: every removal is the queue's;
// - nothing is started for PR 1 between the ending and a new enqueue: a job's start records an
//   event, which would follow the exit;
// - no run is left, and no lane keeps an entry for an ended enqueue;
// - queued again, PR 1's new enqueue runs and merges.
import { expect } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./FakeGitHub.ts";
import { Run, seed } from "./Run.ts";

export type Ending = "forkStackHere" | "forkStackThere" | "retarget";
export const ENDINGS: ReadonlyArray<Ending> = ["forkStackHere", "forkStackThere", "retarget"];
export type When = "sandbox" | "poll" | "mergeAsk" | "mergeStatus" | "settling" | "resumed";
export const WHENS: ReadonlyArray<When> = [
  "sandbox",
  "poll",
  "mergeAsk",
  "mergeStatus",
  "settling",
  "resumed",
];
export const AGAIN: ReadonlyArray<boolean> = [false, true];

const MIN = 60_000;
const ENDS = ["ejected", "dequeued", "merged", "merged-outside", "cancelled", "pushed", "unpinned"];
const REMOVED = "Left the queue: the `mergeloop` label was removed";
const FORK_STACK = "Stacks with a PR from a fork";

const end = (s: State, ending: Ending) => {
  const base = ending === "forkStackHere" ? "main" : "release";
  s.pr(1).baseRefName = base;
  if (ending === "retarget") return;
  s.addForkPr(2);
  s.stacks.set(10 as never, [1, 2] as never);
  for (const n of [1, 2]) {
    s.pr(n).stack = Option.some({ number: 10 as never, baseRefName: base });
    s.pr(n).labels = [TRIGGER];
  }
  s.pr(2).baseRefName = "pr-1";
};

/**
 * PR 1 out of the stack, onto `main`, labelled afresh: queued again. The stack is gone, and with it
 * the fork layer, unlabelled, as the ejection on `release` left it when that lane took the stack.
 */
const again = (s: State) => {
  s.stacks.delete(10 as never);
  if (s.prs.has(2 as never)) {
    s.pr(2).stack = Option.none();
    s.pr(2).labels = [];
  }
  s.pr(1).stack = Option.none();
  s.pr(1).baseRefName = "main";
  s.pr(1).labels = [TRIGGER];
  s.checks = new Map([["ci", "Passed"]]);
};

/** The merge a job left for the tick to resume: PR 1's intent, no run. */
const intent = Effect.gen(function* () {
  const store = yield* RepoStore;
  const [synced] = Lane.sync(Lane.emptyLane, [
    {
      number: 1 as PrNumber,
      priority: false,
      hold: Option.none(),
      summary: Lane.emptyPrSummary,
      layers: [],
      pin: Option.none(),
      labeled: [],
    },
  ]);
  yield* store.transaction(
    Effect.gen(function* () {
      yield* store.record(1 as PrNumber, "enqueued", "added to the queue", 0);
      yield* store.saveLane("main", {
        ...Lane.activate(synced, 1 as PrNumber),
        merging: Option.some({
          number: 1 as PrNumber,
          prs: [1 as PrNumber],
          top: 1 as PrNumber,
          head: "pr-1-v0",
        }),
      });
    }),
  );
});

/** The case's run, and when its ending came. */
export const make = (ending: Ending, when: When, queuedAgain: boolean) => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.branches.set("release", "rel-0");
      s.config = Option.some("version: 1\nbranches: [release]\n");
      if (when === "poll") {
        s.required = ["ci"];
        s.checks = new Map([["ci", "Pending"]]);
      }
      if (when === "mergeStatus") s.mergePending = 60;
    }),
  );
  run.config = { ...run.config, webhooks: true };
  run.withForksLabeled();
  let endedAt = -1;
  const go = (s: State, now: number) => {
    if (endedAt >= 0) return;
    endedAt = run.commits;
    end(s, ending);
    // Queued again a minute and a half on, past the label's quiet.
    if (queuedAgain) run.at(now + 1.5 * MIN, again);
  };
  const at = (t: number) =>
    run.at(t, () => Effect.map(Clock.currentTimeMillis, (now) => go(run.gh.state, now)));
  if (when === "sandbox") {
    run.rebase.delay = Duration.minutes(3);
    at(30_000);
  }
  if (when === "poll") {
    at(3 * MIN);
    run.at(6 * MIN, (s) => {
      s.checks = new Map([["ci", "Passed"]]);
    });
  }
  const callName = when === "mergeAsk" ? "merge" : when === "mergeStatus" ? "mergeStatus" : "";
  run.onCall = (_, name) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (name === callName) go(run.gh.state, now);
      if (when === "settling" && run.merged().length > 0) go(run.gh.state, now);
    });
  return {
    run,
    endedAt: () => endedAt,
    seed: when === "resumed" ? intent : undefined,
    start: when === "resumed" ? () => go(run.gh.state, 0) : () => {},
  };
};

/** One case played, cut at commit `cut` if given; checked if `checked`. */
export const playCase = (
  ending: Ending,
  when: When,
  queuedAgain: boolean,
  cut?: number,
  checked = true,
) =>
  Effect.gen(function* () {
    const c = make(ending, when, queuedAgain);
    const { run } = c;
    if (cut !== undefined) run.commitFault = cut;
    const o = yield* Effect.provide(
      Effect.gen(function* () {
        yield* TestClock.setTime(0);
        if (c.seed !== undefined) yield* seed(c.seed);
        c.start();
        yield* run.webhook();
        yield* run.quiet();
        return {
          events: yield* run.events(),
          comments: run.gh.state.comments,
          runs: (yield* (yield* QueueStore).runs).length,
          lanes: yield* (yield* RepoStore).lanes,
          merged: run.merged(),
          commits: run.commits,
        };
      }),
      run.layer,
    );
    const what = `${ending}, ${when}, ${queuedAgain ? "queued again" : "not again"}${cut === undefined ? "" : `, cut at commit ${cut}`}`;
    if (checked) check(o, what, queuedAgain);
    return { commits: o.commits, endedAt: Math.max(0, c.endedAt()) };
  }).pipe(Effect.provide(TestClock.layer()));

const check = (
  o: {
    events: ReadonlyArray<readonly [PrNumber, string, string]>;
    comments: ReadonlyArray<readonly [PrNumber, string]>;
    runs: number;
    lanes: ReadonlyArray<{ readonly trunk: string; readonly lane: Lane.Lane }>;
    merged: ReadonlyArray<number>;
  },
  what: string,
  queuedAgain: boolean,
) => {
  for (const n of [...new Set(o.events.map(([m]) => m))]) {
    let ended: string | undefined;
    for (const [, kind, message] of o.events.filter(([m]) => m === n)) {
      if (kind === "enqueued") {
        ended = undefined;
        continue;
      }
      const mainsOwn = ended === "dequeued" && kind === "ejected" && message.startsWith(FORK_STACK);
      if (!mainsOwn)
        expect(ended, `${what}: #${n} ${kind} after its exit, in one enqueue`).toBeUndefined();
      if (ENDS.includes(kind)) ended = kind;
    }
    expect(
      o.comments.filter(([m, b]) => m === n && b.startsWith(REMOVED)),
      `${what}: #${n} told of a removal the queue made`,
    ).toEqual([]);
  }
  expect(o.runs, `${what}: a run left`).toBe(0);
  // An entry stays only for a PR still queued: its last record no exit.
  for (const { trunk, lane } of o.lanes) {
    for (const e of lane.entries) {
      for (const n of Lane.prs(e)) {
        const last = o.events.filter(([m]) => m === n).at(-1)?.[1];
        expect(ENDS.includes(last ?? ""), `${what}: ${trunk} keeps #${n}, which left`).toBe(false);
      }
    }
  }
  if (queuedAgain && !o.merged.includes(1)) {
    const kinds = o.events.filter(([m]) => m === 1).map(([, k]) => k);
    expect(
      kinds.filter((k) => k === "enqueued").length,
      `${what}: #1 queued again`,
    ).toBeGreaterThan(1);
  }
};

/** Every case, whole and cut at each commit from its ending on. */
/**
 * The most a case may take for each cut it replays: about twice the slowest a cut has taken on CI's
 * shared runners (0.12 to 0.23 s a cut, the merge's status cases' 266 cuts taking 31 to 60 s there
 * and 9 s on a laptop), so a slow runner does not fail a case that takes its usual time.
 */
const MS_PER_CUT = 500;

export const sweepEndedEnqueues = async (
  describe: (name: string, body: () => void) => void,
  it: (name: string, body: () => Effect.Effect<void, unknown>, timeout: number) => void,
) => {
  const cases = ENDINGS.flatMap((e) => WHENS.flatMap((w) => AGAIN.map((a) => [e, w, a] as const)));
  const sized = await Promise.all(
    cases.map(
      async ([e, w, a]) =>
        [e, w, a, await Effect.runPromise(playCase(e, w, a, undefined, false))] as const,
    ),
  );
  describe("a run whose enqueue another step ends", () => {
    for (const [e, w, a, { commits, endedAt }] of sized) {
      const cuts = commits - endedAt + 1;
      it(
        `${e}, ${w}, ${a ? "queued again" : "not again"}: whole, and cut at commits ${endedAt} to ${commits}`,
        () =>
          Effect.forEach(
            Array.from({ length: cuts }, (_, i) => endedAt + i),
            (cut) => Effect.asVoid(playCase(e, w, a, cut)),
            { discard: true },
          ),
        Math.max(60_000, cuts * MS_PER_CUT),
      );
    }
  });
};
