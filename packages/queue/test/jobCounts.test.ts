// What billing counts of a PR's jobs, on every path a job takes, against the Rust's rule
// (`counted`): a run counts as the sandbox asks for it, on a public repo; it is taken back only
// when the model provider would not run its agent; a run that failed, timed out or was dropped
// still counts; the plan unread at a count fails the job, on the PR's clock of failures. The calls
// the sandbox reports are fed to a plan that keeps a run by its key, as the deployment's adapter
// does: a count or a take-back told twice, or out of order, is told once.
import { describe, expect, it } from "@effect/vitest";
import { BillingUnavailable, Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";
import { jobOfRun } from "./support/Scripted.ts";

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
  const refused = new Set<string>();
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
    // A refused run's take-back, on the runner's answer.
    jobRefused: (isPrivate, id) => Effect.sync(() => void (isPrivate || refused.add(id))),
  };
  // Each run's count, by the job it is of.
  return {
    down,
    counted: () =>
      [
        ...new Set([...started].filter((id) => !ended.has(id) && !refused.has(id)).map(jobOfRun)),
      ].sort(),
    /** The runs taken back as not run, and as refused: each told as such. */
    notRun: () => [...ended],
    refused: () => [...refused],
  };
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
  /** What it counts, where it differs from the Rust's rule on purpose. */
  readonly counted?: () => ReadonlyArray<string>;
  readonly holds: (run: Run) => Effect.Effect<void, unknown, Env>;
}

const merged = (run: Run) => Effect.sync(() => expect(run.merged()).toEqual([1]));
const askedIds = (run: Run) =>
  run.gh.log.filter(([name]) => name === "sandbox.start").map((e) => String(e[2]));
const asked = (run: Run) => askedIds(run).length;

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
    // Unlike the Rust, which kept the count of a job its executor did not start: a run the
    // runner refused for now never began, and its count is taken back.
    name: "isRefusedByTheSandboxForNowDifferingFromTheRustOnPurpose",
    make: (run) => {
      run.rebase.refuse = "transient";
    },
    minutes: 10,
    holds: (run) => Effect.sync(() => expect(asked(run)).toBeGreaterThan(0)),
    counted: () => [],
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
    // Unlike the Rust, on purpose: its take-back failing failed the job, whose count then stood.
    // Here a run is taken back as its result is delivered, and a delivery that cannot take it
    // back is delivered again: once the plan is back, its count is taken back, and the job ends.
    name: "findsThePlanDownAtItsEndForAWhileDifferingFromTheRustOnPurpose",
    make: (run, p) => {
      run.rebase.unavailable = "the provider is out of credit";
      p.down.jobEnded = true;
      run.at(2 * MIN, () => {
        p.down.jobEnded = false;
      });
    },
    minutes: 4,
    holds: (run) => Effect.sync(() => expect(asked(run)).toBeGreaterThan(0)),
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
              // A refusal is taken back as a refusal, never as a run that did no work.
              const refusing = path.name.startsWith("isRefusedByTheSandbox");
              expect(p.refused().length > 0, "taken back as refused").toBe(refusing && !isPrivate);
              if (refusing) expect(p.notRun(), "not as a run not run").toEqual([]);
              expect(p.counted()).toEqual(
                path.counted?.() ?? (yield* theRustsCount(run, isPrivate)),
              );
            }),
            run.layer,
          );
        },
      );
    }
  }
});
