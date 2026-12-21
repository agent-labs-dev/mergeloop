// What a repository's object does with its queue (`Hosted.ts`): a delivery's facts handed over as
// GitHub said them, the switch, and the alarm.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { Loop, type Queue, StepFailed } from "@mergeloop/queue";
import type { DoorMessage } from "@mergeloop/webhooks";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { devRoutesAtRuntime } from "../src/DevRoutes.ts";
import {
  ALARM_FLOOR_MS,
  ALARM_WALL_MS,
  alarmAfter,
  alarmFor,
  FAILING_AFTER,
  FAILURES,
  type Failing,
  handOver,
  keepEarlier,
  lanesSaying,
  queueSwitchAtRuntime,
  RETRY_FIRST_MS,
  RETRY_MAX_MS,
  ranAlarm,
} from "../src/Hosted.ts";

/** A queue that records what it is asked, `fail` naming the calls that fail. */
const recording = (fail: ReadonlyArray<string> = [], next = Option.some(5_000)) => {
  const calls: Array<ReadonlyArray<unknown>> = [];
  const record =
    (name: string) =>
    (...args: ReadonlyArray<unknown>) =>
      Effect.suspend(() => {
        calls.push([name, ...args]);
        if (fail.includes(`${name}Hangs`)) return Effect.never;
        // A step the queue recorded fails with its wakeup's key; one before any wakeup, with none.
        if (fail.includes(`${name}Keyed`))
          return Effect.fail(new StepFailed({ key: "tick:release", error: "502", recorded: true }));
        if (fail.includes(`${name}Unkeyed`))
          return Effect.fail(new StepFailed({ key: "", error: "store", recorded: false }));
        return fail.includes(name) ? Effect.die(new Error(name)) : Effect.void;
      });
  const queue = {
    labeled: record("labeled"),
    unlabeled: record("unlabeled"),
    labelChanged: record("labelChanged"),
    wake: record("wake")(),
    runDue: Effect.map(record("runDue")(), () => []),
    nextAlarm: fail.includes("nextAlarm") ? Effect.die(new Error("store")) : Effect.succeed(next),
  } as unknown as Queue["Service"];
  return { calls, queue };
};

const message = (over: Partial<DoorMessage>): DoorMessage => ({
  delivery: "d",
  repoId: 42,
  repo: Option.getOrThrow(RepoName.parse("o/r")),
  installationId: 7,
  changes: [],
  pushed: Option.none(),
  labeled: Option.none(),
  forkLabeled: Option.none(),
  unlabeled: Option.none(),
  labelChanged: [],
  replied: Option.none(),
  ...over,
});

describe("a delivery handed to the queue", () => {
  it.effect("carriesEachFactAsGitHubSaidItThenWakes", () =>
    Effect.gen(function* () {
      const { calls, queue } = recording();
      yield* handOver(
        queue,
        message({
          forkLabeled: Option.some({ number: 3, label: "mp", head: "h", at: Option.some(10) }),
          unlabeled: Option.some({ number: 4, label: "mp", at: Option.some(20) }),
          labelChanged: ["old", "mp"],
        } as Partial<DoorMessage>),
      );
      expect(calls).toEqual([
        ["labeled", 3, "mp", "h", 10],
        ["unlabeled", 4, "mp", 20],
        ["labelChanged", ["old", "mp"]],
        ["wake"],
      ]);
    }),
  );

  it.effect("handsOverNoFactWithoutItsTime", () =>
    Effect.gen(function* () {
      const { calls, queue } = recording();
      yield* handOver(
        queue,
        message({
          forkLabeled: Option.some({ number: 3, label: "mp", head: "h", at: Option.none() }),
          unlabeled: Option.some({ number: 4, label: "mp", at: Option.none() }),
        } as Partial<DoorMessage>),
      );
      expect(calls).toEqual([["wake"]]);
    }),
  );
});

describe("the switch", () => {
  const read = (env: Record<string, string>) =>
    Effect.all([queueSwitchAtRuntime, devRoutesAtRuntime]).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    );

  // As the plan binds it: exactly `true`, or off. Never a crash on what an operator typed.
  it.effect("isOnForExactlyTrueAndOffForAnythingElse", () =>
    Effect.gen(function* () {
      expect(yield* read({ MERGELOOP_QUEUE: "true", MERGELOOP_DEV_ROUTES: "true" })).toEqual([
        true,
        true,
      ]);
      expect(yield* read({})).toEqual([false, false]);
      for (const v of ["1", "yes", "on", "y", "TRUE", "True", " true ", "garbage", ""]) {
        expect(yield* read({ MERGELOOP_QUEUE: v, MERGELOOP_DEV_ROUTES: v }), v).toEqual([
          false,
          false,
        ]);
      }
    }),
  );
});

describe("the alarm after one ran", () => {
  const NOW = 1_000_000;
  const failing = (count: number, since = NOW - 5) =>
    Option.some({ since, count, failure: "no-app" as const });
  const ran = (next: Option.Option<number>) => ({ kind: "ran" as const, steps: [], next });

  it("isTheQueuesNextWakeupNoSoonerThanTheFloor", () => {
    expect(alarmAfter(NOW, ran(Option.some(NOW + 30_000)), Option.none())).toEqual({
      at: NOW + 30_000,
      failing: Option.none(),
    });
    // A wakeup due already, a budget spent with more to do: the next alarm, but never at once.
    for (const next of [NOW - 50_000, NOW, NOW + 1]) {
      expect(alarmAfter(NOW, ran(Option.some(next)), Option.none()).at).toBe(NOW + ALARM_FLOOR_MS);
    }
    expect(alarmAfter(NOW, ran(Option.none()), Option.none()).at).toBe(null);
  });

  it("backsOffOnEachFailureInARowUpToItsBoundAndSaysSo", () => {
    let state = Option.none<Failing>();
    const ats: Array<number | null> = [];
    for (let i = 0; i < 8; i++) {
      const failure = i === 7 ? "app-key" : "no-app";
      const next = alarmAfter(NOW, { kind: "failed", failure, detail: `d${i}` }, state);
      ats.push(next.at === null ? null : next.at - NOW);
      state = next.failing;
    }
    expect(ats).toEqual([
      RETRY_FIRST_MS,
      RETRY_FIRST_MS * 2,
      RETRY_FIRST_MS * 4,
      RETRY_FIRST_MS * 8,
      RETRY_FIRST_MS * 16,
      RETRY_MAX_MS,
      RETRY_MAX_MS,
      RETRY_MAX_MS,
    ]);
    expect(state).toEqual(Option.some({ since: NOW, count: 8, failure: "app-key" }));
  });

  it("forgetsTheFailuresOnceOneRuns", () => {
    expect(alarmAfter(NOW, ran(Option.none()), failing(4)).failing).toEqual(Option.none());
  });

  // The switch off, the repo off: its queue does not run, so nothing of it is failing.
  it("setsNoneWhenThereIsNothingToRunAndForgetsTheFailures", () => {
    expect(alarmAfter(NOW, { kind: "idle", why: "off" }, failing(4))).toEqual({
      at: null,
      failing: Option.none(),
    });
  });

  it("keepsAnEarlierAlarmADeliverySetMeanwhile", () => {
    expect(keepEarlier(NOW + 60_000, NOW + 2_000)).toBe(NOW + 2_000);
    expect(keepEarlier(NOW + 60_000, null)).toBe(NOW + 60_000);
    expect(keepEarlier(NOW + 60_000, NOW + 90_000)).toBe(NOW + 60_000);
    expect(keepEarlier(null, NOW + 2_000)).toBe(NOW + 2_000);
    expect(keepEarlier(null, null)).toBe(null);
  });

  it("holdsNoAlarmForADeliveryWithTheSwitchOff", () => {
    expect(alarmFor(false, Option.some(5_000), null)).toBe(null);
    expect(alarmFor(true, Option.some(5_000), null)).toBe(5_000);
    expect(alarmFor(true, Option.some(5_000), 3_000)).toBe(3_000);
    expect(alarmFor(true, Option.none(), null)).toBe(null);
  });
});

describe("what an alarm ran", () => {
  const at = (ms: number) => TestClock.setTime(ms);

  it.effect("runsWhatIsDueThenAsksWhenNext", () =>
    Effect.gen(function* () {
      const { calls, queue } = recording();
      expect(yield* ranAlarm(queue)).toEqual({ kind: "ran", steps: [], next: Option.some(5_000) });
      expect(calls).toEqual([["runDue"]]);
    }),
  );

  // Only what the queue did not handle fails: a defect, a failure before any wakeup was taken.
  it.effect("isAFailureWhenAStepDiesOrFailsBeforeAnyWakeup", () =>
    Effect.gen(function* () {
      yield* at(10_000);
      const died = recording(["runDue"], Option.some(60_000));
      expect(yield* ranAlarm(died.queue)).toMatchObject({ kind: "failed", failure: "unrecorded" });
      const unkeyed = recording(["runDueUnkeyed"], Option.some(70_000));
      expect(yield* ranAlarm(unkeyed.queue)).toMatchObject({
        kind: "failed",
        failure: "unrecorded",
      });
    }),
  );

  // The reviewer's: a rate limit of one second, and one trunk failing beside a healthy wakeup
  // due now, are the queue's own: recorded, the wakeup set again. Never a backoff.
  it.effect("isNoFailureWhenTheQueueRecordedTheStepsFailure", () =>
    Effect.gen(function* () {
      yield* at(10_000);
      for (const next of [10_000 + 1_000, 10_000, 70_000]) {
        const keyed = recording(["runDueKeyed"], Option.some(next));
        // A part of a tick, which failed otherwise: the tick ran.
        expect(yield* ranAlarm(keyed.queue)).toEqual({
          kind: "ran",
          steps: [],
          next: Option.some(next),
          tickFailedOtherwise: true,
        });
      }
    }),
  );

  // The queue's own defect is the repo's when the tick met it, its trunks' parts too; a lane's own
  // step's is its job's, and says nothing of the tick, as any other failure of a lane's.
  it.effect("countsTheQueuesOwnDefectOnlyWhenTheTickMetIt", () =>
    Effect.gen(function* () {
      yield* at(10_000);
      const failing = (key: string, error: unknown) =>
        ({
          runDue: Effect.fail(new StepFailed({ key, error, recorded: true })),
          nextAlarm: Effect.succeed(Option.some(70_000)),
        }) as unknown as Queue["Service"];
      const defect = new Loop.QueueFailed({ reason: "what it holds is of two kinds" });
      const next = Option.some(70_000);
      for (const key of ["tick", "tick:release"])
        expect(yield* ranAlarm(failing(key, defect))).toMatchObject({
          kind: "ran",
          steps: [],
          next,
          failing: { failure: "holds" },
        });
      for (const error of [defect, "502"])
        expect(yield* ranAlarm(failing("lane:main", error))).toEqual({
          kind: "ran",
          steps: [],
          next,
        });
      // One tick is one read of the repo, then each trunk's part, under the tick's key and the
      // trunk's: a trunk's part failing otherwise is the tick having run, and clears a count of the
      // defect another trunk's part met, the next tick to meet it counting again from one.
      const otherwise = yield* ranAlarm(failing("tick:main", "502"));
      expect(otherwise).toEqual({ kind: "ran", steps: [], next, tickFailedOtherwise: true });
      const counted = Option.some({ since: 0, count: 2, failure: "holds" as const });
      expect(alarmAfter(10_000, otherwise, counted).failing).toEqual(Option.none());
    }),
  );

  it.effect("isAFailureWhenTheQueueCannotSayWhenNext", () =>
    Effect.gen(function* () {
      const { queue } = recording(["nextAlarm"]);
      expect(yield* ranAlarm(queue)).toMatchObject({ kind: "failed", failure: "unreadable" });
    }),
  );

  it.effect("stopsAtItsWallClockBound", () =>
    Effect.gen(function* () {
      const { queue } = recording(["runDueHangs"], Option.some(0));
      const fiber = yield* Effect.forkChild(ranAlarm(queue));
      yield* TestClock.adjust(ALARM_WALL_MS + 1);
      const ran = yield* Fiber.join(fiber);
      expect(ran).toMatchObject({ kind: "failed", failure: "slow" });
    }),
  );
});

describe("a repo whose queue keeps failing", () => {
  const lane = (trunk: string) => ({ repo: "o/r", trunk, entries: [], batch: null });
  const failing = (count: number) => Option.some({ since: 0, count, failure: "no-app" as const });
  const said =
    "its queue keeps failing, 3 times since 1970-01-01T00:00:00.000Z: this deployment has no GitHub App yet";

  // Only our own sentences: what failed in detail is the log's, never a reader's of the lanes.
  it("saysOnlyOneOfItsOwnSentences", () => {
    for (const failure of Object.keys(FAILURES) as Array<keyof typeof FAILURES>) {
      const [view] = lanesSaying("o/r", [], Option.some({ since: 0, count: 3, failure }));
      expect(view?.unavailable).toBe(
        `its queue keeps failing, 3 times since 1970-01-01T00:00:00.000Z: ${FAILURES[failure]}`,
      );
    }
    for (const sentence of Object.values(FAILURES)) {
      expect(sentence).not.toMatch(/[\n/]|Error|at /);
    }
  });

  it("saysSoOnEachOfItsLanes", () => {
    expect(lanesSaying("o/r", [lane("main"), lane("dev")], failing(3))).toEqual([
      { ...lane("main"), unavailable: said },
      { ...lane("dev"), unavailable: said },
    ]);
  });

  it("saysSoOnAnEntryOfItsOwnWithNoLanes", () => {
    expect(lanesSaying("o/r", [], failing(3))).toEqual([{ ...lane(""), unavailable: said }]);
  });

  // A build from before reads the failure as none, and its next alarm writes its own row.
  it("aRowOfWhatItHoldsReadsAsNoFailingToABuildFromBefore", () => {
    const readBefore = Schema.decodeUnknownOption(
      Schema.fromJsonString(
        Schema.Struct({
          since: Schema.Number,
          count: Schema.Number,
          failure: Schema.Literals(Object.keys(FAILURES).filter((k) => k !== "holds")),
        }),
      ),
    );
    const now = { since: 1_000, count: 3, failure: "holds" as const };
    expect(readBefore(JSON.stringify(now))).toEqual(Option.none());
    expect(readBefore(JSON.stringify({ ...now, failure: "slow" }))).toEqual(
      Option.some({ ...now, failure: "slow" }),
    );
  });

  it("countsTheTicksDefectOnItsOwnTimeAndClearsOnlyOnceTheTickRanWithout", () => {
    const failing = { failure: "holds" as const, detail: "d" };
    const ran = { kind: "ran" as const, steps: [], next: Option.some(70_000), failing };
    const first = alarmAfter(10_000, ran, Option.none());
    const row = (count: number) => Option.some({ since: 10_000, count, failure: "holds" as const });
    expect(first).toEqual({ at: 70_000, failing: row(1) });
    const third = alarmAfter(130_000, { ...ran, next: Option.some(190_000) }, row(2));
    expect(third).toEqual({ at: 190_000, failing: row(3) });
    const { failing: _, ...clean } = ran;
    // An alarm in which the tick did not run: the row as it was.
    for (const other of [
      { ...clean, steps: [] },
      { ...clean, steps: ["wake", "lane:main"] },
    ])
      expect(alarmAfter(150_000, { ...other, next: Option.some(160_000) }, row(3))).toEqual({
        at: 160_000,
        failing: row(3),
      });
    // The tick ran, cleanly or failing otherwise: cleared.
    for (const again of [
      { ...clean, steps: ["tick"] },
      { ...clean, steps: [], tickFailedOtherwise: true as const },
    ])
      expect(alarmAfter(190_000, { ...again, next: Option.some(250_000) }, row(3))).toEqual({
        at: 250_000,
        failing: Option.none(),
      });
  });

  // Any other failure, as before: an alarm the queue ran clears it, whatever steps it ran.
  it("forgetsAnyOtherFailureOnAnAlarmTheQueueRan", () => {
    const row = Option.some({ since: 0, count: 2, failure: "unrecorded" as const });
    const ran = { kind: "ran" as const, steps: [], next: Option.some(70_000) };
    expect(alarmAfter(10_000, ran, row).failing).toEqual(Option.none());
    expect(alarmAfter(10_000, { ...ran, steps: ["lane:main"] }, row).failing).toEqual(
      Option.none(),
    );
  });

  it("namesTheQueuesOwnDefectInItsOwnWords", () => {
    expect(FAILURES.holds).toBe("it holds something it cannot act on, which the log names");
  });

  it("saysNothingBeforeItsFailuresInARowReachTheBound", () => {
    expect(lanesSaying("o/r", [lane("main")], failing(FAILING_AFTER - 1))).toEqual([lane("main")]);
    expect(lanesSaying("o/r", [], Option.none())).toEqual([]);
  });
});
