// A job's start the sandbox has yet to take, and a job the sandbox runs again. A start answered
// "not yet" (`SandboxNotYet`) is asked again by the same id at the next poll, and the run goes on:
// nothing ends, nothing is asked to stop, no second job is started under a new id. A job the
// sandbox runs a second time is given more time from then (`Queue.jobExtended`), never less.
import { describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const MIN = 60_000;

/** Behind a trunk that wants it up to date: its merge takes a rebase job. */
const behind = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.strict = true;
  s.behind.push("pr-1-v0");
};

const asked = (run: Run) =>
  run.gh.log.filter(([name]) => name === "sandbox.start").map((e) => String(e[2]));

const until = (run: Run, done: (t: number) => boolean) =>
  Effect.gen(function* () {
    yield* Effect.flatMap(Queue, (q) => q.wake);
    yield* run.alarms(Effect.map(Clock.currentTimeMillis, done), 5_000);
  });

describe("a start the sandbox has yet to take", () => {
  it.effect("is asked again by the same id at the next poll, and its run goes on", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.notYet = 2;
    run.rebase.delay = Duration.minutes(10);
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, (t) => t >= 20 * MIN);
        const ids = asked(run);
        expect(ids).toHaveLength(3);
        expect(new Set(ids).size).toBe(1);
        expect(run.rebase.started).toEqual([ids[0]]);
        expect(run.rebase.cancelled).toEqual([]);
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
        // Within two polls, then its own run: never the job's deadline.
        expect(run.gh.state.pr(1).state).toBe("MERGED");
      }),
      run.layer,
    );
  });

  it.effect("never taken by its deadline fails as a job that could not start", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.notYet = Number.POSITIVE_INFINITY;
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, (t) => t >= 41 * MIN);
        const ids = asked(run);
        const first = ids[0] ?? "";
        // One job asked again until its deadline, 40 minutes; then the PR is ejected.
        expect(ids.filter((id) => id === first).length).toBeGreaterThanOrEqual(39);
        const job = Option.getOrThrow(yield* (yield* QueueStore).job(first));
        expect(Option.getOrThrow(job.result)).toMatchObject({
          kind: "error",
          reason: "the job could not start before its deadline",
        });
      }),
      run.layer,
    );
  });
});

describe("a start not yet taken at its deadline", () => {
  it.effect("ejects its PR there, never asking a second job for another deadline", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.notYet = Number.POSITIVE_INFINITY;
    return Effect.provide(
      Effect.gen(function* () {
        // Its deadline is 40 minutes; well past it, and past the clock of failures.
        yield* until(run, (t) => t >= 75 * MIN);
        // One job, asked again until its deadline, and no other after it.
        expect(new Set(asked(run)).size).toBe(1);
        const kinds = yield* run.kinds(1);
        expect(kinds.filter((k) => k === "rebasing")).toHaveLength(1);
        expect(kinds.at(-1)).toBe("ejected");
      }),
      run.layer,
    );
  });
});

describe("a job the sandbox runs again", () => {
  it.effect("is given more time from then, and finishes past its first deadline", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.delay = Duration.minutes(60);
    run.at(30 * MIN, () =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.flatMap(Queue, (q) => q.jobExtended(run.rebase.started[0] ?? "", now + 40 * MIN)),
      ),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, (t) => t >= 75 * MIN);
        expect(run.rebase.cancelled).toEqual([]);
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
      }),
      run.layer,
    );
  });

  it.effect("is never given less: a shorter extension keeps its deadline", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.delay = Duration.minutes(30);
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, (t) => t >= 5 * MIN);
        const id = run.rebase.started[0] ?? "";
        const store = yield* QueueStore;
        const before = Option.getOrThrow(yield* store.job(id)).deadline;
        const now = yield* Clock.currentTimeMillis;
        yield* (yield* Queue).jobExtended(id, now + 1 * MIN);
        expect(Option.getOrThrow(yield* store.job(id)).deadline).toBe(before);
        yield* (yield* Queue).jobExtended(id, now + 60 * MIN);
        expect(Option.getOrThrow(yield* store.job(id)).deadline).toBe(
          (yield* Clock.currentTimeMillis) + 60 * MIN,
        );
      }),
      run.layer,
    );
  });

  it.effect("finished, or never recorded, is no matter", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.delay = Duration.minutes(5);
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, (t) => t >= 10 * MIN);
        const id = run.rebase.started[0] ?? "";
        const store = yield* QueueStore;
        const before = Option.getOrThrow(yield* store.job(id));
        const now = yield* Clock.currentTimeMillis;
        yield* (yield* Queue).jobExtended(id, now + 500 * MIN);
        yield* (yield* Queue).jobExtended("never", now + 500 * MIN);
        expect(Option.getOrThrow(yield* store.job(id)).deadline).toBe(before.deadline);
        expect(yield* store.job("never")).toEqual(Option.none());
      }),
      run.layer,
    );
  });
});
