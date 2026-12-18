// A run's props name the runner object by the key the platform names it by: what the front reaches
// a job's runner by, `J.keyOf` of who asked, is what the record's request gives, so the gate,
// handed a container's props, reaches the object that holds its run.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as C from "../src/custody.ts";
import * as F from "../src/front.ts";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import type * as R from "../src/runner.ts";
import { harness, memoryRunners, requestOf } from "../src/testing.ts";

describe("a run's props", () => {
  it.effect("name the runner object the front reached for the run's job", () =>
    Effect.gen(function* () {
      const made: Array<{ key: string; job: () => R.Job | undefined }> = [];
      const w = memoryRunners((key) =>
        Effect.suspend(() => {
          const h = harness();
          made.push({ key, job: () => h.s.job });
          return JR.make(h.storage, h.alarm, h.ports);
        }),
      );
      const front = F.make("queue", w.runners);
      for (const requesterId of ["main/1/1/0", "main/1/2/0"]) {
        const { requesterTag: _, ...asked } = requestOf("review", { requesterId });
        yield* front.start(asked);
      }
      expect(made).toHaveLength(2);
      for (const { key, job } of made) {
        const record = job();
        if (record === undefined) throw new Error("no record");
        expect(record.request.requesterTag).toBe("queue");
        const start = {
          _tag: "StartContainer",
          attempt: record.attempt,
          run: 1,
          container: "jobbox",
          inactivityTimeoutMs: 1,
        } as const;
        const props = C.propsOf(record, start, yield* J.keyOf(record.request));
        expect(props.key).toBe(key);
        expect(props.key).not.toBe(record.digest);
      }
    }),
  );

  it("carry the role of the container started, and a Publisher's phase as the record is in it", () => {
    const record = (phase: string) =>
      ({
        derived: { repo: "o/r", agent: true },
        phase: { _tag: phase },
      }) as unknown as R.Job;
    const start = (container: "jobbox" | "publisher") =>
      ({ _tag: "StartContainer", attempt: 1, run: 1, container, inactivityTimeoutMs: 1 }) as const;
    const of = (phase: string, container: "jobbox" | "publisher") => {
      const p = C.propsOf(record(phase), start(container), "fake-runner-key");
      return [p.role, p.phase];
    };
    expect(of("Running", "jobbox")).toEqual(["job", undefined]);
    expect(of("Preparing", "publisher")).toEqual(["publisher", "preparing"]);
    expect(of("Publishing", "publisher")).toEqual(["publisher", "publishing"]);
  });

  it("are refused for a container the record's phase does not run, and before the PR is read", () => {
    const start = (container: "jobbox" | "publisher") =>
      ({ _tag: "StartContainer", attempt: 1, run: 1, container, inactivityTimeoutMs: 1 }) as const;
    const record = (phase: string, derived = true) =>
      ({
        ...(derived ? { derived: { repo: "o/r", agent: true } } : {}),
        phase: { _tag: phase },
      }) as unknown as R.Job;
    for (const [phase, container] of [
      ["Running", "publisher"],
      ["Preparing", "jobbox"],
      ["Publishing", "jobbox"],
      ["Stopping", "publisher"],
      ["Stopping", "jobbox"],
      ["Moving", "publisher"],
    ] as const) {
      expect(() => C.runOf(record(phase), start(container)), `${phase} ${container}`).toThrow();
      expect(
        () => C.propsOf(record(phase), start(container), "fake-runner-key"),
        `${phase} ${container}`,
      ).toThrow();
    }
    expect(() => C.needs(record("Running", false), start("jobbox"))).toThrow(/PR is read/);
    expect(C.needs(record("Running"), start("jobbox"))).toEqual(["read"]);
  });
});
