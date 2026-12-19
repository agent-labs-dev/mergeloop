// A fork PR, beyond the Rust's own tests: it merges only at a head a maintainer queued, whatever
// order the labeled webhook and the polls come in, and its labels follow a same-repo PR's rules.
// Each sequence says what the Rust does with it.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { Loop, Queue, type SandboxJob, type StepFailed, WAKE } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const MIN = 60_000;
const PRIORITY = "mergeloop:priority";
const PIN_WAIT = Duration.toMillis(Loop.PIN_WAIT);
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
const wake = Effect.flatMap(Queue, (q) => q.wake);
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
const until = (run: Run, at: number) =>
  run.alarms(
    Effect.map(now, (t) => t >= at),
    10_000,
  );

function fork(s: State) {
  s.required = ["ci"];
  s.addForkPr(1);
}

/** Its head behind the trunk, with a failed check: only a rebase gets it merged. */
function behindAndFailing(s: State) {
  s.behind.push("pr-1-v0");
  s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
}

/** GitHub delivers webhooks to this MergeLoop. */
function webhooks(run: Run): Run {
  run.config = { ...run.config, webhooks: true };
  return run;
}

/**
 * The heads a maintainer queued that PR `n`'s merges came from: each merged head traced back
 * through the queue's own publishes.
 */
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

/** The author pushes `head` to the fork. */
const push = (run: Run, head: string) => run.gh.state.push(1, head);

describe("a fork PR merges only at a head a maintainer queued", () => {
  // Rust: the webhook's head is the pin; the poll finds the head at it and queues it.
  it.effect("theWebhookBeforeThePollPinsTheHead", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
      }),
    );
  });

  // Rust: the poll waits for the webhook; it joins once the webhook comes.
  it.effect("aPollBeforeTheWebhookWaitsForIt", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.lane()).toEqual([]);
        yield* TestClock.adjust(MIN);
        yield* run.labeled(1, "pr-1-v0");
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
      }),
    );
  });

  // Rust: the same; and a webhook delivered twice records the same head twice.
  it.effect("aWebhookDeliveredTwicePinsTheSameHead", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.labeled(1, "pr-1-v0");
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
      }),
    );
  });

  // Rust: without the webhook it waits `PIN_WAIT`, then drops the PR as unpinned.
  it.effect("aLostWebhookLeavesThePrUnqueued", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT - 1);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual([]);
        yield* TestClock.adjust(1);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.labels(1)).toEqual([]);
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // Rust: the pin is the trigger label's; another label's webhook pins nothing.
  it.effect("aWebhookForAnotherLabelPinsNothing", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0", "bug");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([]);
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // Rust's `set_label_head` webhook wakes the queue: the tick runs soon, without a poll's wait.
  it.effect("theLabeledWebhookWakesTheQueue", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        const wakeups = (yield* (yield* QueueStore).wakeups).map((w) => w.key);
        expect(wakeups).toContain(WAKE);
      }),
    );
  });

  // Rust's `drop_fork`: the priority label comes off with the trigger.
  it.effect("aDropTakesThePriorityLabelOffToo", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.pr(1).labels = [TRIGGER, PRIORITY];
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.labels(1)).toEqual([]);
      }),
    );
  });

  // A fork's entry shows no fix budget: no agent fixes it.
  it.effect("aQueuedForksEntryHasNoFixBudget", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
        s.awaitingApproval.push("pr-1-v0");
      }),
    ).withForksLabeled();
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        const lanes = yield* (yield* RepoStore).lanes;
        const entry = lanes[0]?.lane.entries[0];
        expect(entry?.number).toBe(1);
        expect(entry?.summary.fixBudget).toBe(0);
      }),
    );
  });

  // Differs from the Rust on purpose: a label named as a retry mark is no pin, and the mark
  // stays: neither is ever read or written as the other.
  it.effect("aLabelNamedAsARetryMarkIsNoPinAndLeavesTheMark", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const mark = `retry-checks:${FAILED}`;
        yield* store.transaction(store.setLabelHead(1, mark, "judged"));
        yield* run.labeled(1, "pr-1-v0", mark);
        expect(yield* store.labelHead(1, mark)).toEqual(Option.some("judged"));
      }),
    );
  });

  // Rust: the pin is the head at the label; a push before the first read leaves the pull ref past
  // it, and after `PIN_WAIT` the PR is dropped as pushed.
  it.effect("aPushBetweenTheLabelAndTheFirstReadIsNeverQueued", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        push(run, "pr-1-pushed");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["pushed"]);
        expect(run.lastComment()).toContain("after its label went on");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // Rust: the pull ref lagging the push shows the pinned head: the PR joins at it, and the job
  // finds the push on its first read of the pull ref.
  it.effect("aPushThePullRefLagsIsFoundBeforeTheMerge", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.pullRefLagReads = 1;
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        push(run, "pr-1-pushed");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toContain("pushed");
        expect(run.labels(1)).toEqual([]);
      }),
    );
  });

  // Rust: a force-push back to the pin before the first read: the head is the one queued.
  it.effect("aForcePushBackToThePinBeforeTheFirstReadMergesThePin", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        push(run, "pr-1-pushed");
        push(run, "pr-1-v0");
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
      }),
    );
  });

  // Rust: a push once queued drops it, at the next read; a force-push back after is too late.
  it.effect("aForcePushBackAfterTheDropDoesNotQueueItAgain", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.checks.set("ci", "Pending");
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        run.gh.andThen((s) => s.push(1, "pr-1-pushed"));
        yield* run.drain();
        expect(yield* run.kinds(1)).toContain("pushed");
        push(run, "pr-1-v0");
        run.gh.state.checks.set("ci", "Passed");
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(run.labels(1)).toEqual([]);
      }),
    );
  });

  // Rust: dropped, then labeled again at the new head: the new webhook pins it, and it merges.
  it.effect("aPrLabeledAgainAfterItsDropMergesAtTheNewHead", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        push(run, "pr-1-v1");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["pushed"]);
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v1");
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v1"]);
      }),
    );
  });

  // Differs from the Rust on purpose: a late delivery of an earlier labelling is older than the
  // pin recorded, and changes nothing: the newer pin keeps working.
  it.effect("anEarlierLabellingsLateWebhookLeavesTheNewerPin", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const first = yield* run.labelTime(1, "labeled");
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
        yield* TestClock.adjust(MIN);
        push(run, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v1");
        // The first labelling's delivery, late.
        yield* run.labeled(1, "pr-1-v0", TRIGGER, first);
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v1"]);
      }),
    );
  });

  // Differs from the Rust on purpose: a pin stands only while the PR's timeline shows its
  // labelling last. Taken out at v0, the `unlabeled` delivery lost; v1 pushed and queued, its
  // webhook late; v0 pushed back: the timeline shows the label taken off and put on again since
  // that pin's labelling.
  it.effect("aStalePinKeptAfterTheLabelCameOffQueuesTheHeadTakenOut", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        // The maintainer takes it out at v0, before any read.
        run.gh.state.pr(1).labels = [];
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(yield* run.lane()).toEqual([]);
        // The author pushes v1, which the maintainer queues; its webhook is late.
        push(run, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        // The author puts v0 back before the poll.
        push(run, "pr-1-v0");
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        yield* run.labeled(1, "pr-1-v1");
        yield* run.drain();
        expect(mergedFrom(run, 1)).not.toContain("pr-1-v0");
      }),
    );
  });

  // Differs from the Rust on purpose: a drop for a push clears the pin, so the head queued
  // before the drop is not accepted after it by a re-label whose webhook never came.
  it.effect("aHeadQueuedBeforeADropIsStillAcceptedAfterIt", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        push(run, "pr-1-v1");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["pushed"]);
        // Labeled again at v1, its webhook lost; the author puts v0 back.
        run.gh.state.pr(1).labels = [TRIGGER];
        push(run, "pr-1-v0");
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("a fork PR queued before forks were pinned", () => {
  // Differs from the Rust on purpose: an entry with no head of its own was queued for none: it
  // leaves, unpinned.
  it.effect("anEntryWithNoHeadLeavesAndMergesNothing", () => {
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
        push(run, "pr-1-pushed-since");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toContain("unpinned");
        expect(run.commentsOn(1).join("\n")).toContain("GitHub sent no webhook for its label");
      }),
    );
  });
});

describe("without webhooks", () => {
  // Differs from the Rust on purpose: no fork is queued without webhooks, and the PR is told why.
  it.effect("aForkPrIsNeverQueuedWithoutWebhooks", () => {
    const run = Run.new(new Fake(fork));
    return against(
      run,
      Effect.gen(function* () {
        push(run, "pr-1-pushed-before-the-poll");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.labels(1)).toEqual([]);
        expect(run.lastComment()).toContain("only when GitHub sends it webhooks");
      }),
    );
  });

  // Not even with a pin recorded, as one a deployment kept from when it had webhooks.
  it.effect("aRecordedPinQueuesNoForkWithoutWebhooks", () => {
    const run = Run.new(new Fake(fork));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
      }),
    );
  });

  // A same-repo PR is queued without webhooks as ever.
  it.effect("aSameRepoPrIsQueuedWithoutWebhooksAsEver", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
    );
  });
});

describe("the wait for a pin", () => {
  // The Rust kept it in memory, so a restart started it again; here it is stored.
  it.effect("startsAtTheFirstReadThatWaitsAndEndsWhenThePrJoins", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const q = yield* QueueStore;
        yield* run.tick();
        expect(yield* q.forkWait(1)).toEqual(Option.some(0));
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* q.forkWait(1)).toEqual(Option.some(0));
        yield* run.labeled(1, "pr-1-v0");
        yield* run.tick();
        expect(yield* q.forkWait(1)).toEqual(Option.none());
      }),
    );
  });

  it.effect("endsWhenAReadFindsThePrNoLongerLabeled", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const q = yield* QueueStore;
        yield* run.tick();
        run.gh.state.pr(1).labels = [];
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* q.forkWait(1)).toEqual(Option.none());
      }),
    );
  });

  it.effect("endsWhenThePrIsDropped", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const q = yield* QueueStore;
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(yield* q.forkWait(1)).toEqual(Option.none());
      }),
    );
  });

  // An eviction between two reads keeps the wait's start: it runs out `PIN_WAIT` after the first.
  it.effect("survivesAnEviction", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT / 2);
        // The next read is cut at its commit, and replayed.
        run.commitFault = run.commits + 1;
        yield* run.tick();
        expect(run.evictions).toBeGreaterThan(0);
        yield* TestClock.adjust(PIN_WAIT / 2);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
      }),
    );
  });
});

describe("a fork PR's rules", () => {
  // Rust: a failed fork PR is never queued again by a push: `requeue` skips it.
  it.effect("aPushToAnEjectedForkPrNeverQueuesItAgain", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
        behindAndFailing(s);
        s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
      }),
    ).withForksLabeled();
    return against(
      run,
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.labels(1)).toEqual([FAILED]);
        push(run, "pr-1-v1");
        run.gh.state.checksOn.set("pr-1-v1", new Map([["ci", "Passed"]]));
        for (let i = 0; i < 3; i++) {
          yield* TestClock.adjust(10 * MIN);
          yield* run.tick();
        }
        expect(run.labels(1)).toEqual([FAILED]);
        expect(yield* run.kinds(1)).not.toContain("requeued");
      }),
    );
  });

  // Rust: a fork's ejection for its checks is a same-repo PR's, fixes off: the same label writes,
  // in the same order, the same retry mark and the same words.
  it.effect("aForkEjectedForItsChecksWritesAsASameRepoPrDoes", () => {
    const ejected = (forked: boolean) =>
      Effect.gen(function* () {
        const run = Run.new(
          new Fake((s) => {
            s.required = ["ci"];
            if (forked) s.addForkPr(1);
            else s.addPr(1);
            behindAndFailing(s);
            s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
          }),
        ).withForksLabeled();
        run.settings = { ...run.settings, fix_ci: { ...run.settings.fix_ci, enabled: false } };
        return yield* against(
          run,
          Effect.gen(function* () {
            yield* run.drain();
            const store = yield* RepoStore;
            const labels = run.gh.log
              .filter(([name]) => name === "addLabel" || name === "removeLabel")
              .map(([name, , label]) => [name, label]);
            return {
              labels,
              mark: yield* store.labelHead(1, `retry-checks:${FAILED}`),
              said: run.lastComment(),
              kinds: yield* run.kinds(1),
            };
          }),
        );
      });
    return Effect.gen(function* () {
      const same = yield* ejected(false);
      expect(same.kinds).toContain("ejected");
      // But its comment's last words: a fork labeled again within `LABEL_QUIET` cannot join.
      const forked = yield* ejected(true);
      expect({ ...forked, said: "" }).toEqual({ ...same, said: "" });
      expect(forked.said).toContain("Ejected: required checks failed: ci.");
      expect(forked.said).toContain("Wait 30 seconds after its label came off");
    });
  });

  // Rust: a fork PR's job runs no agent, and is asked to fix nothing.
  it.effect("aForkPrsJobKnowsItIsAForkAndHasNoFixBudget", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
        behindAndFailing(s);
      }),
    ).withForksLabeled();
    run.rebase.conflictsOn = [1];
    return against(
      run,
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.rebase.fixes).toEqual([]);
        expect(run.lastComment()).toContain("MergeLoop runs no agent on a PR from a fork");
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  // The fork ejection in a sync: a refusal sets the fork aside for the tick, and the trunk goes
  // on; the next tick ejects it. The Rust failed the tick.
  it.effect("aForkEjectionGitHubRefusesSetsTheForkAsideAndTheTrunkGoesOn", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
        s.pr(1).headRepository = Option.some({
          nameWithOwner: "org/r",
          owner: { kind: "Organization" },
        });
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
        s.addPr(2);
        s.failNext = ["addLabel"];
      }),
    ).withForksLabeled();
    return against(
      run,
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("job");
        expect(run.labels(1)).toEqual([TRIGGER]);
        yield* run.drain();
        expect(run.merged()).toEqual([2]);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain("a fork that an organization owns");
      }),
    );
  });

  // The same for a drop: GitHub refusing its label sets the fork aside, the trunk goes on.
  it.effect("aDropGitHubRefusesSetsTheForkAsideAndTheTrunkGoesOn", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.addPr(2);
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        run.gh.state.failingLabelRemovals = 1;
        yield* run.tick();
        expect(run.labels(1)).toEqual([TRIGGER]);
        yield* run.drain();
        expect(run.merged()).toEqual([2]);
        expect(yield* run.kinds(1)).toContain("unpinned");
        expect(run.labels(1)).toEqual([]);
      }),
    );
  });

  // The tick syncs a running trunk's other entries: it drops a fork pushed to, and the job goes on.
  it.effect("aForkPushedWhileAnotherRunsIsDroppedByATickAndTheJobGoesOn", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addPr(1);
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
        s.addForkPr(3);
      }),
    ).withForksLabeled();
    run.at(MIN, (s) => s.push(3, "pr-3-unpinned"));
    run.at(10 * MIN, (s) => {
      s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.alarms(() => run.merged().length > 0, 2_000);
        expect(run.merged()).toEqual([1]);
        const removed = run.gh.log.findIndex(([name, n]) => name === "removeLabel" && n === 3);
        const merged = run.gh.log.findIndex(([name]) => name === "merge");
        expect(removed).toBeGreaterThanOrEqual(0);
        expect(removed).toBeLessThan(merged);
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(yield* run.kinds(3)).toContain("pushed");
        expect(run.labels(3)).toEqual([]);
      }),
    );
  });

  // A drop is never written by the read a job makes while it waits, whose writes a later failure
  // would discard unsaid: the tick drops the fork and says why.
  it.effect("aForkDroppedWhileAnotherRunsIsAlwaysSaid", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addPr(1);
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
        s.addForkPr(3);
      }),
    ).withForksLabeled();
    run.at(MIN, (s) => {
      s.push(3, "pr-3-unpinned");
      // The sync's read after the drop fails once.
      s.failNext.push("pullRequest");
    });
    run.at(10 * MIN, (s) => {
      s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.alarms(() => run.merged().length > 0, 2_000);
        yield* run.drain();
        expect(run.labels(3)).toEqual([]);
        // Queued, then dropped for the push: not refused at first sight.
        expect((yield* run.kinds(3)).slice(0, 2)).toEqual(["enqueued", "pushed"]);
        expect(run.gh.state.comments.filter(([n]) => n === 3).at(-1)?.[1]).toMatch(
          /^Dequeued: new commits were pushed/,
        );
      }),
    );
  });

  // The read a job makes while it waits writes no fork's label: only the tick's sync does.
  it.effect("theReadAJobMakesWhileItWaitsDropsNoFork", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addPr(1);
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
        s.addForkPr(3);
      }),
    ).withForksLabeled();
    return against(
      run,
      Effect.gen(function* () {
        const queue = yield* Queue;
        yield* wake;
        // The tick starts #1's job; then only the job's own steps run, polls apart.
        for (let i = 0; i < 5; i++) {
          yield* TestClock.adjust(10_000);
          yield* queue.step();
        }
        run.gh.state.push(3, "pr-3-unpinned");
        for (let i = 0; i < 20; i++) {
          for (const c of run.rebase.completions.splice(0))
            yield* queue.jobFinished(c.id, c.result);
          yield* TestClock.adjust(MIN);
          yield* queue.step([Loop.TICK, WAKE]);
        }
        expect(run.gh.log.some(([name, n]) => name === "removeLabel" && n === 3)).toBe(false);
        expect(run.labels(3)).toEqual([TRIGGER]);
      }),
    );
  });

  // Edits by maintainers turned off between the hold and the push: the publish is refused. It
  // counts on the fork's own bound (`ForkRefused`); the job runs again, and the next pass holds it.
  it.effect("aRebaseTheQueueMayNotPushToTheForkHoldsItAtTheNextPass", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
      }),
    ).withForksLabeled();
    return against(
      run,
      Effect.gen(function* () {
        // Edits go off once the job has decided to rebase, before its push.
        run.rebase.custom = (job, gh) => {
          gh.state.pr(1).maintainerCanModify = false;
          run.rebase.custom = undefined;
          return { result: run.rebase.rebase(job, "leave") };
        };
        const failed = yield* run.tryTick();
        const error = Result.isFailure(failed) ? (failed.failure as StepFailed).failure : undefined;
        expect(error?._tag).toBe("ForkRefused");
        expect(yield* run.lane()).toEqual([[1, "Active"]]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, 'Held(ForkEditsOff { trunk: "main" })']]);
        expect(run.merged()).toEqual([]);
        run.gh.state.pr(1).maintainerCanModify = true;
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
      }),
    );
  });
});

describe("a pin counts only while the labelling that made it stands", () => {
  // The `unlabeled` delivery clears the pin at once.
  it.effect("theUnlabeledDeliveryClearsThePin", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* run.labeled(1, "pr-1-v0");
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
        expect(yield* store.labelHead(1, TRIGGER)).toEqual(Option.none());
        // Labeled again at v1, its webhook lost; the author puts v0 back.
        push(run, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        push(run, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // Taken out, labeled again at v1 and v0 put back, both deliveries late: the timeline shows the
  // label off and on again since the pin, so v0 never joins, and nothing merges.
  it.effect("lateDeliveriesStopTheJobBeforeItMergesAStalePin", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    run.gh.state.checks.set("ci", "Pending");
    run.at(10_000, (s) => {
      s.pr(1).labels = [];
    });
    run.at(40_000, (s) => {
      s.push(1, "pr-1-v1");
      s.pr(1).labels = [TRIGGER];
      s.push(1, "pr-1-v0");
    });
    run.at(100_000, () => run.unlabeled(1));
    run.at(101_000, () => run.labeled(1, "pr-1-v1"));
    run.at(160_000, (s) => {
      s.checks.set("ci", "Passed");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 10 * MIN);
        expect(run.merged()).toEqual([]);
        expect(run.labels(1)).toEqual([]);
      }),
    );
  });

  // Taken out and labeled again between two reads, both
  // deliveries lost. The timeline shows the label taken off and put on again since the pin.
  it.effect("bothDeliveriesLostBetweenTwoReadsQueueNoStalePin", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    run.gh.state.checks.set("ci", "Pending");
    run.at(10_000, (s) => {
      s.pr(1).labels = [];
    });
    run.at(40_000, (s) => {
      s.push(1, "pr-1-v1");
      s.pr(1).labels = [TRIGGER];
      s.push(1, "pr-1-v0");
    });
    run.at(160_000, (s) => {
      s.checks.set("ci", "Passed");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 10 * MIN);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // A read that lags the label does not wipe the pin its delivery just recorded.
  it.effect("aFreshPinSurvivesAReadThatLagsTheLabel", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.pr(1).labels = [];
          // The next reads show the PR as it is now: unlabeled.
          s.freeze(1, 3, "labeled");
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        // Well into the run: a pin recorded without its time would read as old.
        yield* TestClock.adjust(2 * PIN_WAIT);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v0");
        for (let i = 0; i < 3; i++) {
          yield* run.tick();
          expect(yield* store.labelHead(1, TRIGGER)).toEqual(Option.some("pr-1-v0"));
          yield* TestClock.adjust(MIN / 4);
        }
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
        expect(yield* run.kinds(1)).not.toContain("unpinned");
      }),
    );
  });

  // A pin whose label the timeline shows off and on again does not stand, though no
  // delivery said so and the row is still there.
  it.effect("aStalePinDoesNotStandOnceTheTimelineShowsTheLabelOff", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* run.labeled(1, "pr-1-v0");
        run.gh.state.pr(1).labels = [];
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.tick();
        expect(yield* store.labelHead(1, TRIGGER)).toEqual(Option.some("pr-1-v0"));
        expect(yield* run.lane()).toEqual([]);
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // An old `labeled` delivery after the label came off cannot make its head mergeable.
  it.effect("anOldLabeledDeliveryAfterTheLabelCameOffResurrectsNoPin", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const first = yield* run.labelTime(1, "labeled");
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
        yield* TestClock.adjust(MIN);
        // The labelling before it, delivered late.
        yield* run.labeled(1, "pr-1-v0", TRIGGER, first);
        yield* run.tick();
        yield* TestClock.adjust(MIN);
        // Labeled again at v1, its webhook lost; the author puts v0 back.
        push(run, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        push(run, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // The pin must still stand when the merge is asked. An `unlabeled` delivery while the
  // job waits on checks, GitHub's reads still showing the label, stops it.
  it.effect("aPinClearedWhileTheJobRunsStopsItsMerge", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    run.gh.state.checks.set("ci", "Pending");
    run.at(30_000, () => run.unlabeled(1));
    run.at(60_000, (s) => {
      s.checks.set("ci", "Passed");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 10 * MIN);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toContain("unpinned");
      }),
    );
  });

  // A merge resumed after a restart is not asked for once the pin is gone.
  it.effect("aResumedMergeOfAForkWhosePinIsGoneIsNotAsked", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const [synced] = Lane.sync(Lane.emptyLane, [
          {
            number: 1,
            priority: false,
            hold: Option.none(),
            summary: Lane.emptyPrSummary,
            layers: [],
            pin: Option.some("pr-1-v0"),
            labeled: [],
          },
        ]);
        yield* store.transaction(
          store.saveLane("main", {
            ...Lane.activate(synced, 1),
            merging: Option.some({ number: 1, prs: [1], top: 1, head: "pr-1-v0" }),
          }),
        );
        yield* run.tick();
        expect(run.gh.writes("merge")).toEqual([]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // The `unlabeled` delivery of a label named as a retry mark clears no mark.
  it.effect("anUnlabeledRetryMarkNameClearsNoMark", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const mark = `retry-checks:${FAILED}`;
        yield* store.transaction(store.setLabelHead(1, mark, "judged"));
        yield* run.unlabeled(1, mark);
        expect(yield* store.labelHead(1, mark)).toEqual(Option.some("judged"));
      }),
    );
  });

  // A merge clears the merged fork's pin, as every removal of the trigger by the queue does.
  it.effect("aMergeClearsThePin", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(yield* (yield* RepoStore).labelHead(1, TRIGGER)).toEqual(Option.none());
      }),
    );
  });

  // A fork waiting in the lane whose pin is cleared leaves at the next tick, before its own job:
  // the trunk's job ahead of it goes on.
  it.effect("aWaitingForkWhosePinIsClearedLeavesAtTheNextTick", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
          s.addForkPr(3);
        }),
      ),
    );
    run.at(30_000, () => run.unlabeled(3));
    run.at(10 * MIN, (s) => {
      s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(3, "pr-3-v0");
        yield* until(run, 5 * MIN);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(3)).toContain("unpinned");
      }),
    );
  });
});

const pr1 = 1 as PrNumber;

describe("a fork pushed to between its screen and its job's record", () => {
  // The job keeps the head the queue pinned, never the branch's new one; the next screen, before
  // the start, finds the push and lets the fork go, with no rebase started.
  it.effect("records the pinned head, and starts nothing", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addForkPr(pr1);
        s.required = ["ci"];
        s.strict = true;
        s.behind.push("pr-1-v0");
      }),
    );
    run.config = { ...run.config, webhooks: true };
    let pushed = false;
    return against(
      run,
      Effect.gen(function* () {
        const q = yield* QueueStore;
        // The rebasing step's read of the trunk comes after the screen, before the job's record.
        run.onCall = (_, name, args) =>
          Effect.gen(function* () {
            if (pushed || name !== "branchSha" || args[1] !== "main") return;
            if (Option.isNone(yield* q.run("main"))) return;
            pushed = true;
            run.gh.state.push(pr1, "pr-1-evil");
          });
        yield* run.labeled(pr1, "pr-1-v0");
        yield* run.drain();
        expect(pushed).toBe(true);
        const jobs = yield* q.jobsUnder("main");
        expect(jobs.map((j) => (j.spec as SandboxJob).layers[0]?.headRefOid)).toEqual(["pr-1-v0"]);
        expect(run.rebase.started).toEqual([]);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(pr1)).toContain("pushed");
      }),
    );
  });
});
