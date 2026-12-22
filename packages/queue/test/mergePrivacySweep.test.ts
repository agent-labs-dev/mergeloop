// Generated: every path that asks GitHub for a merge, with the repo turned private before each of
// the run's GitHub calls in turn, under a plan that refuses private repos. Whatever the path and
// wherever the turn falls, each merge ask follows its own screening by billing; a screening after
// a read that showed the repo private is told it is private; and once billing was asked of the
// private repo, nothing merges. Only a turn between the screening's read and the ask itself lets
// the ask go, as it would on GitHub for any check made before a call.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { NotPorted } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

/** A lane on `main` merging #1 at `pr-1-v0`, its intent left by a job. */
const mergingAtV0 = Effect.gen(function* () {
  const store = yield* RepoStore;
  const [synced] = Lane.sync(Lane.emptyLane, [
    {
      number: 1,
      priority: false,
      hold: Option.none(),
      summary: Lane.emptyPrSummary,
      layers: [],
      pin: Option.none(),
      labeled: [],
    },
  ]);
  yield* seed(
    store.transaction(
      Effect.gen(function* () {
        yield* store.record(1, "enqueued", "added to the queue", 0);
        yield* store.saveLane("main", {
          ...Lane.activate(synced, 1),
          merging: Option.some({ number: 1, prs: [1], top: 1, head: "pr-1-v0" }),
        });
      }),
    ),
  );
});

interface Path {
  readonly name: string;
  /** How many times it asks GitHub for the merge, run public. */
  readonly asks: 1 | 2;
  /** What the queue merges, run public: #1, but where #1 landed by an answer lost before. */
  readonly merges?: ReadonlyArray<number>;
  readonly fake: (s: State) => void;
  /** A merge left pending by a job, for the tick or its own run to resume. */
  readonly resumed?: boolean;
  readonly webhooks?: boolean;
  /** What GitHub does at the path's `n`-th call of `name`, besides the turn. */
  readonly hook?: (s: State, name: string, n: number) => void;
}

/** A required check, which a job waits for before it asks for the merge. */
const checked = (s: State) => {
  s.required = ["ci"];
};

/** The repo allows only squash from now: an ask by another method is refused, and asked again. */
const only = (s: State) => {
  s.repoMergeMethods = Option.some(["squash"]);
};

const PATHS: ReadonlyArray<Path> = [
  { name: "aJobsAsk", asks: 1, fake: checked },
  {
    name: "aJobsAskAgainForItsMethod",
    asks: 2,
    fake: checked,
    hook: (s, name, n) => name === "merge" && n === 1 && only(s),
  },
  {
    name: "aJobsAskAgainAfterItsPendingStatus",
    asks: 2,
    fake: (s) => {
      checked(s);
      s.mergePending = 2;
    },
    hook: (s, name, n) => name === "mergeStatus" && n === 1 && only(s),
  },
  {
    name: "aFailedStepsMergeAskedAgainByItsResumeRun",
    asks: 2,
    fake: (s) => {
      checked(s);
      s.mergePending = 3;
    },
    hook: (s, name, n) => {
      if (name !== "mergeStatus") return;
      if (n === 1) s.failNext.push("mergeStatus");
      if (n === 2) only(s);
    },
  },
  { name: "theTicksResumedAsk", asks: 1, fake: () => {}, resumed: true },
  {
    name: "theTicksResumedAskAgainForItsMethod",
    asks: 2,
    fake: () => {},
    resumed: true,
    hook: (s, name, n) => name === "merge" && n === 1 && only(s),
  },
  {
    // The lost answer's merge landed as the tick's resume screens it again, with #2 waiting.
    name: "theTicksResumedMergeFoundLanded",
    // #2's.
    asks: 1,
    merges: [2],
    fake: (s) => {
      s.addPr(2);
    },
    resumed: true,
    hook: (s, name, n) => {
      if (name !== "snapshot" || n !== 2) return;
      s.pr(1).state = "MERGED";
      s.mergeCommits.set(1 as never, "landed-1");
    },
  },
  {
    name: "aResumeRunsAskAgain",
    asks: 2,
    fake: (s) => {
      s.mergePending = 2;
    },
    resumed: true,
    webhooks: true,
    hook: (s, name, n) => name === "mergeStatus" && n === 1 && only(s),
  },
];

type Call = readonly ["call", string] | readonly ["gate", boolean] | readonly ["start", boolean];

/** The path's run, turned private before its `turn`-th GitHub call: what it called, in order. */
const play = (path: Path, turn: number) => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.private = false;
      path.fake(s);
    }),
  );
  if (path.webhooks) run.config = { ...run.config, webhooks: true };
  const calls: Array<Call> = [];
  run.billing = {
    gate: (isPrivate) =>
      Effect.suspend(() => {
        calls.push(["gate", isPrivate]);
        return isPrivate
          ? Effect.fail(new NotPorted({ feature: "billing", where: "a plan for public repos" }))
          : Effect.succeedNone;
      }),
    queued: () => Effect.void,
    jobStarted: (isPrivate) => Effect.sync(() => void calls.push(["start", isPrivate])),
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  const seen = new Map<string, number>();
  run.onCall = (n, name) =>
    Effect.sync(() => {
      if (n === turn) run.gh.state.private = true;
      const count = (seen.get(name) ?? 0) + 1;
      seen.set(name, count);
      path.hook?.(run.gh.state, name, count);
      calls.push(["call", name]);
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      if (path.resumed) yield* mergingAtV0;
      for (let i = 0; i < 10; i++) {
        yield* run.tryTick();
        yield* TestClock.adjust(Duration.minutes(1));
      }
      return { calls, run };
    }),
    run.layer,
  ) as Effect.Effect<{ calls: Array<Call>; run: Run }, never, never>;
};

/** What must hold of a run turned private at its `turn`-th call. */
const holds = (calls: ReadonlyArray<Call>, turn: number, what: string) => {
  let index = 0;
  let screened = false;
  let readPrivate = false;
  let refused = false;
  for (const call of calls) {
    if (call[0] === "start") {
      // A refusal learned anywhere ends the lane's tick: nothing starts after it.
      expect(refused, `${what}: a job started after billing refused the private repo`).toBe(false);
      continue;
    }
    if (call[0] === "gate") {
      // A screening after a read that showed the repo private is told so.
      if (readPrivate)
        expect(call[1], `${what}: billing told public after a private read`).toBe(true);
      if (call[1]) refused = true;
      screened = true;
      continue;
    }
    index += 1;
    if (call[1] === "snapshot" && index >= turn) readPrivate = true;
    if (call[1] === "merge") {
      expect(screened, `${what}: merge ask ${index} with no screening of its own`).toBe(true);
      expect(refused, `${what}: merge ask ${index} after billing refused the private repo`).toBe(
        false,
      );
      screened = false;
    }
  }
};

describe("a repo turned private on any merge path", () => {
  for (const path of PATHS) {
    it.effect(`${path.name}NeverMergesPastAPlanRefusingIt`, () =>
      Effect.gen(function* () {
        const whole = yield* play(path, Number.POSITIVE_INFINITY);
        // The path as it runs public: it merges, and asks GitHub at least once.
        expect(whole.run.merged(), "public, it merges").toEqual(path.merges ?? [1]);
        const asks = whole.calls.filter((c) => c[0] === "call" && c[1] === "merge").length;
        expect(asks, "the path asks for its merge as many times as it says").toBe(path.asks);
        holds(whole.calls, Number.POSITIVE_INFINITY, "public");
        const n = whole.calls.filter((c) => c[0] === "call").length;
        let refusedSome = 0;
        for (let turn = 1; turn <= n; turn++) {
          const cut = yield* play(path, turn);
          holds(cut.calls, turn, `turned at call ${turn}`);
          if (cut.run.merged().length === 0) refusedSome += 1;
        }
        // Most turns fall before the last screening: the plan refuses, and nothing merges.
        expect(refusedSome).toBeGreaterThan(0);
      }),
    );
  }
});

void ((_: Env) => _);
