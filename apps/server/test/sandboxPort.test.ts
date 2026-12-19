// The queue's sandbox over the job runners, as a repository's object builds it where the switch
// lets it (`SandboxPort.ts`): the requester's own adapter, over a real runner in memory behind the
// object binding's shape, GitHub and the stores of the test's own.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import type { GitData, GitHub } from "@mergeloop/github";
import { FIRST, memoryJobLock, RunnerUnavailable, rebaseRequest } from "@mergeloop/requester";
import { JobRunner } from "@mergeloop/sandbox";
import { harness } from "@mergeloop/sandbox/testing";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { fixJob, PLACE, rebaseJob, TRUNK_SHA } from "../../../packages/requester/test/support.ts";
import {
  frontOver,
  historyOf,
  jobNamed,
  portOf,
  type RunnerNamespace,
} from "../src/SandboxPort.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));

/** Real runners in memory, one per key, each behind the object binding's shape. */
const runnersInMemory = () => {
  const made = new Map<string, ReturnType<RunnerNamespace["getByName"]>>();
  const keys: Array<string> = [];
  const namespace: RunnerNamespace = {
    getByName: (key) => {
      keys.push(key);
      const had = made.get(key);
      if (had !== undefined) return had;
      const h = harness();
      const runner = Effect.runSync(JobRunner.make(h.storage, h.alarm, h.ports));
      const shape = {
        start: runner.start,
        status: () => runner.status,
        cancel: runner.cancel,
        ack: runner.ack,
        result: runner.result,
      } as unknown as ReturnType<RunnerNamespace["getByName"]>;
      made.set(key, shape);
      return shape;
    },
  };
  return { namespace, keys };
};

/** GitHub as one PR's job reads it: its head as the job named it, merges allowed. */
const githubOf = (behind: boolean) =>
  ({
    branchSha: (_repo: unknown, branch: string) =>
      Effect.succeed(branch === "main" ? TRUNK_SHA : "a".repeat(40)),
    behind: () => Effect.succeed(behind),
    branchRules: () => Effect.succeed({ mergeMethods: ["squash", "merge", "rebase"] }),
  }) as unknown as GitHub["Service"];

const portWith = (o: { hasKey?: boolean; behind?: boolean; runners?: RunnerNamespace } = {}) => {
  const counted: Array<string> = [];
  const r = runnersInMemory();
  const port = portOf({
    place: PLACE,
    repo: REPO,
    runners: o.runners ?? r.namespace,
    github: githubOf(o.behind ?? true),
    gitData: {} as GitData["Service"],
    repoNodeId: Effect.succeed("R"),
    events: () => Effect.die("not asked here"),
    queueStore: { runs: Effect.succeed([]), jobsUnder: () => Effect.succeed([]) } as never,
    projection: {} as never,
    hasKey: () => Effect.succeed(o.hasKey ?? true),
    onPlan: () => Effect.succeed(false),
    runs: {
      counted: (run) => Effect.sync(() => void counted.push(run)),
      takenBack: (run, _p, why) => Effect.sync(() => void counted.push(`back ${run} ${why}`)),
    },
    finished: () => Effect.die("not asked here"),
    extended: () => Effect.die("not asked here"),
    lock: memoryJobLock(),
  });
  return { port, counted, keys: r.keys };
};

describe("the runners' sandbox", () => {
  it.effect("asks the runner for one PR's rebase, counted once, by the queue's front", () =>
    Effect.gen(function* () {
      const t = portWith();
      const job = rebaseJob();
      expect(yield* t.port.sandbox.start(job)).toBeUndefined();
      expect(t.counted).toHaveLength(1);
      // Asked again by the same id, the runner holds it: nothing is asked or counted again.
      expect(yield* t.port.sandbox.start(job)).toBeUndefined();
      expect(t.counted).toHaveLength(1);
      expect(t.keys.length).toBeGreaterThan(0);
    }),
  );

  it.effect("answers a stacked job not ported, asking nothing", () =>
    Effect.gen(function* () {
      const t = portWith();
      const e = yield* Effect.flip(t.port.sandbox.start({ ...rebaseJob(), stacked: true }));
      expect(e._tag).toBe("NotPorted");
      expect([t.counted, t.keys]).toEqual([[], []]);
    }),
  );

  it.effect("answers a fix with no key for its model as the queue shows one, asking nothing", () =>
    Effect.gen(function* () {
      // On its trunk already: the fix itself is next, which needs the key.
      const t = portWith({ hasKey: false, behind: false });
      const result = yield* t.port.sandbox.start(fixJob());
      expect(result).toMatchObject({ kind: "event", event: { kind: "FixFailed" } });
      // Nothing asked of the runner: no run counted.
      expect(t.counted).toEqual([]);
    }),
  );
});

describe("the queue's front over the runners' namespace", () => {
  const stubOf = (fail: unknown) =>
    ({
      getByName: () => ({
        start: () => Effect.fail(fail),
        status: () => Effect.fail(fail),
        cancel: () => Effect.fail(fail),
        ack: () => Effect.fail(fail),
        result: () => Effect.fail(fail),
      }),
    }) as unknown as RunnerNamespace;
  const job = { installationId: 7, repoId: 70, requesterId: "q/1/1/0" };

  it.effect("keeps the runner's own refusals, and takes any other failure as not reached", () =>
    Effect.gen(function* () {
      const invalid = new JobRunner.InvalidRequest({ reason: "bad" });
      const unreadable = new JobRunner.DeliveryUnreadable({ reason: "torn" } as never);
      // A result keeps the runner's word that it cannot read the delivery whole; not a refusal.
      expect(yield* Effect.flip(frontOver(stubOf(unreadable)).result(job, 1))).toBe(unreadable);
      expect(yield* Effect.flip(frontOver(stubOf(invalid)).result(job, 1))).toBeInstanceOf(
        RunnerUnavailable,
      );
      // A start keeps its refusal of the request; not a delivery's.
      const request = rebaseRequest(PLACE, rebaseJob(), FIRST, false, TRUNK_SHA, false);
      expect(yield* Effect.flip(frontOver(stubOf(invalid)).start(request))).toBe(invalid);
      expect(yield* Effect.flip(frontOver(stubOf(unreadable)).start(request))).toBeInstanceOf(
        RunnerUnavailable,
      );
      const lost = yield* Effect.flip(frontOver(stubOf(new Error("reset"))).status(job));
      expect(lost).toBeInstanceOf(RunnerUnavailable);
      const missing = frontOver({
        getByName: () => {
          throw new Error("no binding");
        },
      });
      expect(yield* Effect.flip(missing.status(job))).toBeInstanceOf(RunnerUnavailable);
    }),
  );
});

describe("the PR's history, as the adapter writes it", () => {
  it.effect("hands a job's events to the queue, and writes its spend where billing reads it", () =>
    Effect.gen(function* () {
      const told: Array<string> = [];
      const rows: Array<unknown> = [];
      let refuse = false;
      const projection = {
        apply: (r: ReadonlyArray<unknown>) =>
          Effect.sync(() => {
            rows.push(...r);
            return {
              written: refuse ? 0 : r.length,
              refused: refuse ? [{ index: 0, reason: "unknown repository", retry: true }] : [],
            };
          }),
      } as never;
      const history = historyOf({
        installationId: 7,
        repoId: 70,
        events: (pr, events, key) =>
          Effect.sync(() => void told.push(`${pr} ${key} ${events.map((e) => e.kind).join(",")}`)),
        projection,
      });
      yield* history.record(
        3,
        [
          { kind: "a", message: "one" },
          { kind: "b", message: "two" },
        ],
        "k",
      );
      // Handed to the queue's door as they are: it keeps them once for their key.
      expect(told).toEqual(["3 k a,b"]);
      const spent = {
        jobKey: "job k",
        attempt: 2,
        pr: 3,
        task: "fix" as const,
        effort: "high",
        metered: { requests: 0 } as never,
        events: [],
      };
      yield* history.spent(spent);
      expect(rows[0]).toMatchObject({
        _tag: "Run",
        installationId: 7,
        repoId: 70,
        jobKey: "job k",
        attempt: 2,
        pr: 3,
        task: "fix",
      });
      refuse = true;
      yield* Effect.flip(history.spent(spent));
    }),
  );
});

describe("a queue job by what its request names", () => {
  const row = (id: string, startedAt: number, result: Option.Option<unknown> = Option.none()) => ({
    id,
    trunk: "main",
    pr: 1,
    spec: { id },
    startedAt,
    deadline: 0,
    started: true,
    result,
    finishedAt: Option.none(),
  });

  it.effect("is the job of its PR, run and job, the latest where trunks share them", () =>
    Effect.gen(function* () {
      const store = {
        runs: Effect.succeed(["main", "next"]),
        jobsUnder: (trunk: string) =>
          Effect.succeed(
            trunk === "main"
              ? [
                  row("R/main/1/1/0", 10, Option.some({})),
                  row("R/main/1/2/0", 11),
                  row("R/main/1/3/0", 12, Option.some({})),
                ]
              : [row("R/next/1/1/0", 20)],
          ),
      } as never;
      const found = yield* jobNamed(store)({ pr: 1, run: 1, job: 0, variant: {} as never });
      expect(Option.map(found, (j) => [j.id, j.open])).toEqual(Option.some(["R/next/1/1/0", true]));
      // One that reported is no longer open.
      const ended = yield* jobNamed(store)({ pr: 1, run: 3, job: 0, variant: {} as never });
      expect(Option.map(ended, (j) => [j.id, j.open])).toEqual(
        Option.some(["R/main/1/3/0", false]),
      );
      const none = yield* jobNamed(store)({ pr: 2, run: 1, job: 0, variant: {} as never });
      expect(Option.isNone(none)).toBe(true);
    }),
  );
});
