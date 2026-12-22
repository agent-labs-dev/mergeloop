// A lane whose job is pushed past as it runs: what the tests of a push stopping a job share.
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Fake, type State } from "./FakeGitHub.ts";
import { Run } from "./Run.ts";

const MIN = 60_000;

/** Behind a trunk that wants it up to date: its merge takes a rebase, which runs 30 minutes. */
export const behind = (s: State) => {
  s.addPr(1);
  s.addPr(2);
  s.required = ["ci"];
  s.strict = true;
  s.behind.push("pr-1-v0", "pr-1-v1");
};

/** A lane whose rebase runs half an hour, publishes as it ends, and ends at once when stopped. */
export const slow = (setup: (s: State) => void = behind) => {
  const run = Run.new(new Fake(setup));
  run.rebase.delay = Duration.minutes(30);
  run.rebase.publishesAtEnd = true;
  run.rebase.stopEnds = true;
  return run;
};

/** Runs the object's alarms until `minutes` in. */
export const until = (run: Run, minutes: number) =>
  Effect.gen(function* () {
    yield* Effect.flatMap(Queue, (q) => q.wake);
    yield* run.alarms(
      Effect.map(Clock.currentTimeMillis, (t) => t >= minutes * MIN),
      5_000,
    );
  });

/** The jobs started on PR 1, in order. */
export const ofPr1 = (run: Run) => run.rebase.started.filter((id) => id.split("/")[2] === "1");

/** When each stop was asked, in ms. */
export const stopsOf = (run: Run) => {
  const at: Array<number> = [];
  const stop = run.rebase.stop.bind(run.rebase);
  run.rebase.stop = (id) =>
    Effect.andThen(
      Effect.flatMap(Clock.currentTimeMillis, (t) => Effect.sync(() => void at.push(t))),
      stop(id),
    );
  return at;
};

/** When each job was asked of the sandbox, in ms, by its id. */
export const startsOf = (run: Run) => {
  const at = new Map<string, number>();
  const start = run.rebase.start.bind(run.rebase);
  run.rebase.start = (job, o) =>
    Effect.andThen(
      Effect.flatMap(Clock.currentTimeMillis, (t) =>
        Effect.sync(() => {
          if (!at.has(job.id)) at.set(job.id, t);
        }),
      ),
      start(job, o),
    );
  return at;
};
