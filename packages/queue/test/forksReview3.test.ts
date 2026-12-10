// The forks re-check of 58fc6e06: each finding, as what must hold. Every finding's test here
// failed on 58fc6e06.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const SEC = 1_000;
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

function fork(s: State) {
  s.required = ["ci"];
  s.addForkPr(1);
}

function webhooks(run: Run): Run {
  run.config = { ...run.config, webhooks: true };
  return run;
}

function mergedFrom(run: Run, n: number): Array<string> {
  return run.gh.state.mergedHeads
    .filter(([m]) => m === n)
    .map(([, head]) => {
      let h = head;
      for (;;) {
        const from = run.rebase.publishedFrom.get(h);
        if (from === undefined) return h;
        h = from;
      }
    });
}

/** A lane entry for `number`, running, its merge's intent recorded at `pin`, or none. */
const mergingAt = (number: number, pin: string, entry = true) =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const [synced] = Lane.sync(Lane.emptyLane, [
      {
        number,
        priority: false,
        hold: Option.none(),
        summary: Lane.emptyPrSummary,
        layers: [],
        pin: Option.some(pin),
        labeled: [],
      },
    ]);
    const active = Lane.activate(synced, number);
    yield* seed(
      store.transaction(
        store.saveLane("main", {
          ...active,
          entries: entry ? active.entries : [],
          merging: Option.some({ number, prs: [number], top: number, head: pin }),
        }),
      ),
    );
  });

/**
 * A resumed merge of #`number` pending at GitHub, whose method the repo refuses once `change` is
 * made to GitHub at the first poll of it: the ask again goes through `mayMerge`.
 */
const pendingThen = (run: Run, change: (s: State) => void) => {
  let changed = false;
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (changed || name !== "mergeStatus") return;
      changed = true;
      run.gh.state.repoMergeMethods = Option.some(["squash"]);
      change(run.gh.state);
    });
  return () => changed;
};

describe("point 1: a merge goes into the trunk it was queued for, past the Rust's checks", () => {
  // F1: retargeted while its merge is pending, the method switched: never merged into the other
  // branch, nothing lost and nothing lagging. Not only a fork's.
  for (const forked of [true, false]) {
    it.effect(
      `F1_aRetargetedPrIsNeverMergedIntoTheBranchItWasNotQueuedFor_${forked ? "fork" : "same"}`,
      () => {
        const run = webhooks(
          Run.new(
            new Fake((s) => {
              s.required = ["ci"];
              s.addBranch("dev");
              if (forked) s.addForkPr(1);
              else s.addPr(1);
              s.mergePending = 2;
            }),
          ),
        );
        const changed = pendingThen(run, (s) => s.retarget(1, "dev"));
        return against(
          run,
          Effect.gen(function* () {
            if (forked) yield* run.labeled(1, "pr-1-v0");
            yield* mergingAt(1, "pr-1-v0");
            yield* run.tryTick();
            yield* run.quiet(500);
            expect(changed()).toBe(true);
            expect(run.gh.state.mergeAsks).toBe(1);
            expect(run.gh.state.branches.get("dev")).not.toBe("merge-1");
          }),
        );
      },
    );
  }

  // The review gate holds a merge asked again, as the Rust's asks it before every merge.
  it.effect("aMergeAskedAgainIsHeldByTheReviewGate", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.mergePending = 2;
        }),
      ),
    );
    let held = false;
    run.review = {
      hold: () =>
        Effect.succeed(held ? Option.some({ kind: "review_required" as const }) : Option.none()),
    };
    const changed = pendingThen(run, () => {
      held = true;
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* mergingAt(1, "pr-1-v0");
        yield* run.tryTick();
        yield* run.quiet(500);
        expect(changed()).toBe(true);
        expect(run.gh.state.mergeAsks).toBe(1);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // A fork reaching a merge with no entry in its lane is a defect: the step fails, nothing asked.
  it.effect("aForkMergeWithNoEntryIsADefect", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* mergingAt(1, "pr-1-v0", false);
        const result = yield* run.tryTick();
        expect(Result.isFailure(result)).toBe(true);
        expect(run.gh.state.mergeAsks).toBe(0);
      }),
    );
  });
});

describe("point 2: no fork is queued without webhooks", () => {
  // F9 (V7): the author watches for the label and pushes before the first read: nothing merges.
  it.effect("F9_anAuthorPushingBeforeTheFirstReadMergesNothingWithoutWebhooks", () => {
    const run = Run.new(new Fake(fork));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(2 * SEC);
        run.gh.state.push(1, "pr-1-v-evil");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(mergedFrom(run, 1)).toEqual([]);
        expect(run.labels(1)).not.toContain(TRIGGER);
      }),
    );
  });

  // V8: an entry with no recorded head, from before forks were pinned, never merges.
  it.effect("V8_anEntryWithNoRecordedHeadNeverMerges", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const [lane] = Lane.sync(Lane.emptyLane, [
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
        yield* store.transaction(store.saveLane("main", lane));
        run.gh.state.push(1, "pr-1-v-evil");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});
