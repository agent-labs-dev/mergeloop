// A push while the lane's job runs, beyond the Rust's own tests: a stack's layer, a push told twice
// or of the head the job runs on, a push as the job ends, a PR behind in the lane, a fork's PR, a
// stop the sandbox refuses then takes, an object restarting between the push and the stop, and what a
// stopped run counts.
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { ofPr1, slow, startsOf, stopsOf, until } from "./support/pushed.ts";
import { Run } from "./support/Run.ts";

const MIN = 60_000;

describe("a push while the lane's job runs", () => {
  it.effect("to one layer of a stack stops the stack's run, which starts over at once", () => {
    const run = slow((s: State) => {
      s.required = ["ci"];
      s.strict = true;
      s.addStack(10 as never, [1 as never, 2 as never], [1 as never, 2 as never]);
      s.behind.push("pr-1-v0", "pr-2-v0", "pr-2-v1");
    });
    const stops = stopsOf(run);
    const starts = startsOf(run);
    run.at(5 * MIN, (s) => {
      s.push(2, "pr-2-v1");
      return run.webhook();
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 80);
        const [first, second] = run.rebase.started;
        expect(run.rebase.cancelled).toEqual([first]);
        expect(stops[0]).toBeLessThan(6 * MIN);
        // Started over at the stop, within its run: a stack's run, stopped, tells nothing to wait for.
        expect([first, second]).toEqual(["R/main/10/1/0", "R/main/10/1/1"]);
        expect(starts.get(second ?? "")).toBe(stops[0]);
        expect(run.rebase.publishedFrom.get("pr-2-r2")).toBe("pr-2-v1");
        expect(run.merged()).toEqual([1, 2]);
      }),
      run.layer,
    );
  });

  it.effect("told twice stops it once", () => {
    const run = slow();
    run.at(5 * MIN, (s) => {
      s.push(1, "pr-1-v1");
      return run.webhook();
    });
    run.at(5 * MIN + 20_000, () => run.webhook());
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 70);
        expect(run.rebase.cancelled).toEqual([ofPr1(run)[0]]);
        expect(ofPr1(run)).toHaveLength(2);
        expect(run.merged()).toContain(1);
      }),
      run.layer,
    );
  });

  it.effect("told of the head it runs on leaves it running", () => {
    const run = slow();
    // A push of the head the PR has: GitHub shows nothing new.
    run.at(5 * MIN, (s) => {
      s.push(1, "pr-1-v0");
      return run.webhook();
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 40);
        expect(run.rebase.cancelled).toEqual([]);
        expect(ofPr1(run)).toHaveLength(1);
        expect(run.merged()).toContain(1);
      }),
      run.layer,
    );
  });

  it.effect(
    "as it ends: its result first, its publish refused, the unit starts over unstopped",
    () => {
      const run = slow();
      return Effect.provide(
        Effect.gen(function* () {
          yield* until(run, 1);
          const end = run.rebase.completions[0]?.at;
          if (end === undefined) throw new Error("the job is not running");
          // The push lands just before the job's end is delivered.
          run.at(end, (s) => s.push(1, "pr-1-v1"));
          yield* until(run, 70);
          expect(run.rebase.cancelled).toEqual([]);
          expect(ofPr1(run)).toHaveLength(2);
          expect(run.rebase.publishedFrom.get("pr-1-r2")).toBe("pr-1-v1");
          expect(run.merged()).toContain(1);
        }),
        run.layer,
      );
    },
  );

  it.effect("told of a push its branch no longer shows, pushed back, leaves it running", () => {
    const run = slow();
    let back = false;
    run.at(5 * MIN, (s) => {
      s.push(1, "pr-1-v1");
      return run.webhook();
    });
    // The author pushes the old head back after the tick read the push, before the job's branch
    // is read.
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (
          !back &&
          name === "branchSha" &&
          args[1] === "pr-1" &&
          run.gh.state.head(1) === "pr-1-v1"
        ) {
          back = true;
          run.gh.state.push(1, "pr-1-v0");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 40);
        expect(back).toBe(true);
        expect(run.rebase.cancelled).toEqual([]);
        expect(ofPr1(run)).toHaveLength(1);
        expect(run.merged()).toContain(1);
      }),
      run.layer,
    );
  });

  it.effect("to a PR behind it in the lane stops nothing", () => {
    const run = slow();
    run.at(5 * MIN, (s) => {
      s.push(2, "pr-2-v1");
      return run.webhook();
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 70);
        expect(run.rebase.cancelled).toEqual([]);
        expect(ofPr1(run)).toHaveLength(1);
        expect(run.merged()).toEqual([1, 2]);
      }),
      run.layer,
    );
  });

  it.effect("to a fork's PR stops its job, and the fork leaves as pushed, once", () => {
    const run = slow((s: State) => {
      s.required = ["ci"];
      s.strict = true;
      s.addForkPr(1 as never);
      s.behind.push("pr-1-v0");
    });
    run.config = { ...run.config, webhooks: true };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.labeled(1 as never, "pr-1-v0");
        run.at(5 * MIN, (s) => {
          s.push(1, "pr-1-pushed");
          return run.webhook();
        });
        yield* until(run, 70);
        expect(run.rebase.cancelled).toEqual([run.rebase.started[0]]);
        // Its own rule then: a fork pushed to after it was queued leaves, and nothing more runs.
        expect(run.rebase.started).toHaveLength(1);
        expect((yield* run.kinds(1 as never)).filter((k) => k === "pushed")).toHaveLength(1);
        expect(run.merged()).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("whose stop the sandbox refuses is asked again each poll until it takes it", () => {
    const run = slow();
    run.rebase.stopsRefused = 2;
    const stops = stopsOf(run);
    run.at(5 * MIN, (s) => {
      s.push(1, "pr-1-v1");
      return run.webhook();
    });
    // Told again while its stop is refused: the stop is still asked a poll apart.
    run.at(5 * MIN + 20_000, () => run.webhook());
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 70);
        const [first] = ofPr1(run);
        expect(run.rebase.cancelled).toEqual([first, first, first]);
        // A poll apart, then taken: the unit starts over once.
        expect((stops[2] ?? 0) - (stops[0] ?? 0)).toBe(2 * Duration.toMillis(Duration.seconds(15)));
        expect(ofPr1(run)).toHaveLength(2);
        expect(run.merged()).toContain(1);
      }),
      run.layer,
    );
  });

  it.effect(
    "the object restarting between the push and its stop: decided again, stopped once",
    () => {
      const run = slow();
      const stoppable = run.rebase.stoppable.bind(run.rebase);
      let cut = false;
      run.rebase.stoppable = (id) => {
        // The step that decides to stop the job dies at its commit, before the stop is asked.
        if (!cut) {
          cut = true;
          run.commitFault = run.commits + 1;
        }
        return stoppable(id);
      };
      run.at(5 * MIN, (s) => {
        s.push(1, "pr-1-v1");
        return run.webhook();
      });
      return Effect.provide(
        Effect.gen(function* () {
          yield* until(run, 70);
          expect(run.evictions).toBe(1);
          expect(run.rebase.cancelled).toEqual([ofPr1(run)[0]]);
          expect(ofPr1(run)).toHaveLength(2);
          expect(run.merged()).toContain(1);
        }),
        run.layer,
      );
    },
  );

  it.effect("whose stopped job's end never comes starts over at its deadline, not failed", () => {
    const run = slow();
    // The runner loses the job: its stop is taken, and no end of it ever comes.
    run.rebase.lost = true;
    run.rebase.stopEnds = false;
    const stops = stopsOf(run);
    const starts = startsOf(run);
    const stop = run.rebase.stop.bind(run.rebase);
    // Once asked to stop, the next job runs as any.
    run.rebase.stop = (id) =>
      Effect.tap(stop(id), () =>
        Effect.sync(() => {
          run.rebase.lost = false;
        }),
      );
    run.at(5 * MIN, (s) => {
      s.push(1, "pr-1-v1");
      return run.webhook();
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 150);
        const [first, second] = ofPr1(run);
        expect(stops).toHaveLength(1);
        expect([first, second]).toEqual(["R/main/1/1/0", "R/main/1/1/1"]);
        // Not before its deadline, and the unit never failed for it.
        expect(starts.get(second ?? "") ?? 0).toBeGreaterThan(30 * MIN);
        expect(yield* run.kinds(1)).not.toContain("ejected");
        expect(run.merged()).toContain(1);
      }),
      run.layer,
    );
  });

  it.effect("keeps the stopped run's count, as the Rust's: nothing taken back", () => {
    const run = slow();
    const counted: Array<string> = [];
    run.billing = {
      gate: () => Effect.succeedNone,
      queued: () => Effect.void,
      jobStarted: (_, key) => Effect.sync(() => void counted.push(`${key}`)),
      jobRefused: (_, key) => Effect.sync(() => void counted.push(`back ${key}`)),
      jobEnded: (_, key) => Effect.sync(() => void counted.push(`not run ${key}`)),
    };
    run.at(5 * MIN, (s) => {
      s.push(1, "pr-1-v1");
      return run.webhook();
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 70);
        expect(counted.filter((c) => c.includes("/1/"))).toHaveLength(2);
        expect(counted.filter((c) => c.startsWith("back") || c.startsWith("not run"))).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect(
    "is not taken for a push where the job published, differing from the Rust on purpose",
    () => {
      // The Rust's job publishes after its watch ends; this sandbox's runner publishes as its job
      // ends. A branch the job moved itself, read before its result comes, stops nothing.
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.strict = true;
          s.behind.push("pr-1-v0");
        }),
      );
      run.rebase.delay = Duration.minutes(30);
      run.rebase.stopEnds = true;
      return Effect.provide(
        Effect.gen(function* () {
          yield* until(run, 45);
          expect(run.rebase.cancelled).toEqual([]);
          expect(run.rebase.started).toHaveLength(1);
          expect(run.merged()).toEqual([1]);
        }),
        run.layer,
      );
    },
  );
});
