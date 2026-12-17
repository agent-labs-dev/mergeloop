// What billing counts of a PR's jobs, on every path a job takes, against the Rust's rule
// (`counted`): a job counts from the moment the sandbox is asked to run it, on a public repo; it
// is taken back only when the model provider would not run its agent; a job that failed, timed out
// or was dropped still counts; the plan unread at either point fails the job, on the PR's clock of
// failures. The calls the seam receives are fed to a plan that keeps a job by its id, as the
// deployment's adapter does: a start or an end told twice, or out of order, is told once.
import { describe, expect, it } from "@effect/vitest";
import { BillingUnavailable, Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const MIN = 60_000;

/** Behind a trunk that wants it up to date: its merge takes a rebase job. */
const behind = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.strict = true;
  s.behind.push("pr-1-v0");
};

/** A plan that keeps each job by its id; down at a call while `down` says so. */
const plan = (run: Run) => {
  const started = new Set<string>();
  const ended = new Set<string>();
  const down = { jobStarted: false, jobEnded: false };
  const unavailable = () => new BillingUnavailable({ reason: "the plan's store is down" });
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (isPrivate, id) =>
      down.jobStarted
        ? Effect.fail(unavailable())
        : Effect.sync(() => void (isPrivate || started.add(id))),
    jobEnded: (isPrivate, id) =>
      down.jobEnded
        ? Effect.fail(unavailable())
        : Effect.sync(() => void (isPrivate || ended.add(id))),
  };
  return { down, counted: () => [...started].filter((id) => !ended.has(id)).sort() };
};

/** What the Rust's rule counts of the run: each job asked of the sandbox, less those not run. */
const theRustsCount = (run: Run, isPrivate: boolean) =>
  Effect.gen(function* () {
    if (isPrivate) return [];
    const asked = new Set(
      run.gh.log.filter(([name]) => name === "sandbox.start").map((e) => String(e[2])),
    );
    const notRun = new Set(
      (yield* (yield* SqlClient.SqlClient)<{ id: string; result: string | null }>`
        SELECT id, result FROM jobs`)
        .filter((j) => j.result !== null && JSON.parse(j.result).agentUnavailable != null)
        .map((j) => j.id),
    );
    return [...asked].filter((id) => !notRun.has(id)).sort();
  });

interface Path {
  readonly name: string;
  /** Sets the run up; returns what to check of it besides its count. */
  readonly make: (run: Run, p: ReturnType<typeof plan>) => void;
  readonly minutes: number;
  readonly holds: (run: Run) => Effect.Effect<void, unknown, Env>;
  /** Jobs the Rust's count keeps though they were not run: their take-back failed. */
  readonly kept?: () => ReadonlyArray<string>;
}

const merged = (run: Run) => Effect.sync(() => expect(run.merged()).toEqual([1]));
const askedIds = (run: Run) =>
  run.gh.log.filter(([name]) => name === "sandbox.start").map((e) => String(e[2]));
const asked = (run: Run) => askedIds(run).length;
const keptWhileDown: Array<string> = [];

const PATHS: ReadonlyArray<Path> = [
  { name: "runsToAResult", make: () => {}, minutes: 20, holds: merged },
  {
    name: "isCancelledBeforeTheSandbox",
    make: (run) => {
      let left = false;
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (left || name !== "behind") return;
          left = true;
          run.gh.state.pr(1).labels = [];
        });
    },
    minutes: 20,
    holds: (run) => Effect.sync(() => expect(asked(run)).toBe(0)),
  },
  {
    name: "isRefusedByTheSandbox",
    make: (run) => {
      run.rebase.refuse = "transient";
    },
    minutes: 10,
    holds: (run) => Effect.sync(() => expect(asked(run)).toBeGreaterThan(0)),
  },
  {
    name: "passesItsDeadline",
    make: (run) => {
      run.rebase.delay = Duration.hours(2);
    },
    minutes: 90,
    holds: (run) => Effect.sync(() => expect(asked(run)).toBeGreaterThan(1)),
  },
  {
    name: "hasItsAgentNotRun",
    make: (run) => {
      run.rebase.unavailable = "the provider is out of credit";
    },
    minutes: 3,
    holds: (run) => Effect.sync(() => expect(asked(run)).toBeGreaterThan(0)),
  },
  {
    name: "findsThePlanDownAtItsStartForAWhile",
    make: (run, p) => {
      p.down.jobStarted = true;
      run.at(10 * MIN, () => {
        p.down.jobStarted = false;
      });
    },
    minutes: 30,
    holds: merged,
  },
  {
    name: "findsThePlanDownAtItsStartPastThePrsClockOfFailures",
    make: (_, p) => {
      p.down.jobStarted = true;
    },
    minutes: 45,
    holds: (run) =>
      Effect.gen(function* () {
        expect(asked(run)).toBe(0);
        expect(yield* run.kinds(1)).toContain("ejected");
      }),
  },
  {
    name: "findsThePlanDownAtItsEndForAWhile",
    // Its take-back fails, which fails the job (`job_not_run(..)?`): that job's count stands, and
    // the next job's, once the plan is back, is taken back.
    make: (run, p) => {
      run.rebase.unavailable = "the provider is out of credit";
      p.down.jobEnded = true;
      run.at(2 * MIN, () => {
        p.down.jobEnded = false;
        keptWhileDown.push(...askedIds(run));
      });
    },
    minutes: 4,
    holds: (run) => Effect.sync(() => expect(asked(run)).toBeGreaterThan(keptWhileDown.length)),
    kept: () => keptWhileDown,
  },
];

describe("what billing counts of a PR's jobs", () => {
  for (const path of PATHS) {
    for (const isPrivate of [false, true]) {
      it.effect(
        `aJobThat${path.name[0]?.toUpperCase()}${path.name.slice(1)}On${isPrivate ? "APrivate" : "APublic"}RepoCountsAsTheRusts`,
        () => {
          const run = Run.new(
            new Fake((s) => {
              behind(s);
              s.private = isPrivate;
            }),
          );
          const p = plan(run);
          path.make(run, p);
          return Effect.provide(
            Effect.gen(function* () {
              yield* Effect.flatMap(Queue, (q) => q.wake);
              yield* run.alarms(
                Effect.map(Clock.currentTimeMillis, (t) => t >= path.minutes * MIN),
                5_000,
              );
              yield* path.holds(run);
              const kept = isPrivate ? [] : (path.kept?.() ?? []);
              const rust = [
                ...new Set([...(yield* theRustsCount(run, isPrivate)), ...kept]),
              ].sort();
              expect(p.counted()).toEqual(rust);
              keptWhileDown.length = 0;
            }),
            run.layer,
          );
        },
      );
    }
  }
});
