// What a requester's tests start a real runner with (`@mergeloop/sandbox/testing`): real runners in
// memory, one per key, and a job brought to a told result of each kind: done with its output,
// failed as its program says, cancelled, and lost; and a fix or a rebase through its Publisher's
// phases, to its head moved, its output rejected, or the PR's head moved.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as D from "../src/delivered.ts";
import {
  CREATED,
  type DoneAs,
  PR,
  PUSHED,
  REJECTED,
  RESTACK,
  type Real,
  realRunners,
  requestOf,
  toCancelled,
  toDone,
  toLost,
} from "../src/testing.ts";

/** A review started on the runner of key `k`. */
const started = (w: ReturnType<typeof realRunners>, k: string, handed?: D.Handed) =>
  Effect.gen(function* () {
    const request = requestOf("review", { requesterId: k });
    if (handed !== undefined) w.programs.set(k, handed);
    const runner = yield* w.runners(k);
    expect((yield* runner.start(request))._tag).toBe("Accepted");
    return w.real.get(k) as Real;
  });

const delivered = (t: unknown) => (t as { delivered: D.Delivered }).delivered;

describe("a requester's real runners", () => {
  it.effect("are one for each key, kept", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const a = yield* w.runners("a");
      expect(yield* w.runners("a")).toBe(a);
      yield* w.runners("b");
      expect(w.keys()).toEqual(["a", "b"]);
      expect(w.last()).toBe(w.real.get("b"));
    }),
  );

  it.effect("bring a job to done, telling what its program handed back", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const output = { summary: "Nothing holds it.", findings: [] };
      const handed = {
        result: { outcome: { type: "done" as const }, events: [] },
        review: output,
      } as D.Handed;
      const real = yield* started(w, "done", handed);
      const t = yield* toDone(real);
      expect(t._tag).toBe("Delivered");
      expect(delivered(t)).toMatchObject({ ending: { _tag: "Output" }, review: output });
    }),
  );

  it.effect("bring a job to failed, as its program says", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const handed = {
        result: { outcome: { type: "failed" as const, reason: "it broke" }, events: [] },
      } as D.Handed;
      const real = yield* started(w, "failed", handed);
      expect(delivered(yield* toDone(real))).toMatchObject({
        ending: { _tag: "Failure", failure: "Unfinished", reason: "it broke" },
      });
    }),
  );

  it.effect("bring a job to cancelled", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const real = yield* started(w, "cancelled");
      expect(delivered(yield* toCancelled(real))).toMatchObject({
        ending: { _tag: "Failure", failure: "Cancelled" },
      });
    }),
  );

  it.effect("bring a job to lost: its container gone after it had its spec", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const real = yield* started(w, "lost");
      expect(delivered(yield* toLost(real))).toMatchObject({
        ending: { _tag: "Failure", failure: "Lost" },
      });
    }),
  );

  /** A job of `task` (with `more`) started, then brought to done as `as` says: what is told. */
  const ended = (task: "fix" | "rebase", as: DoneAs, more: Record<string, unknown> = {}) =>
    Effect.gen(function* () {
      const w = realRunners();
      const runner = yield* w.runners(task);
      expect((yield* runner.start(requestOf(task, more)))._tag).toBe("Accepted");
      const real = w.real.get(task) as Real;
      const told = delivered(yield* toDone(real, as));
      return {
        real,
        ending: told.ending,
        jobbox: real.h.started.some((c) => c.startsWith("jobbox")),
      };
    });

  for (const task of ["fix", "rebase"] as const) {
    it.effect(`bring a ${task} to its created head, the branch moved to it`, () =>
      Effect.gen(function* () {
        const e = yield* ended(task, {});
        expect(e.ending).toEqual({ _tag: "Output", output: CREATED });
        expect(e.real.github.head).toBe(CREATED);
        // A rebase's preparing Publisher answers a conflict by default: on to the JobBox.
        expect(e.jobbox).toBe(true);
      }),
    );

    it.effect(`bring a ${task} to its output rejected by the Publisher`, () =>
      Effect.gen(function* () {
        const e = yield* ended(task, { published: "rejected" });
        expect(e.ending).toEqual({ _tag: "Failure", failure: "Rejected", reason: REJECTED });
        expect(e.real.github.head).toBe(PR.headSha);
      }),
    );

    it.effect(`bring a ${task} to the PR's head moved before its branch could be`, () =>
      Effect.gen(function* () {
        const e = yield* ended(task, { published: "headMoved" });
        expect(e.ending).toMatchObject({ _tag: "Failure", failure: "HeadMoved" });
        expect(e.real.github.head).toBe(PUSHED);
      }),
    );
  }

  it.effect("bring a rebase that prepares clean to its created head with no JobBox", () =>
    Effect.gen(function* () {
      const e = yield* ended("rebase", { prepared: "clean" });
      expect(e.ending).toEqual({ _tag: "Output", output: CREATED });
      expect([e.jobbox, e.real.github.head]).toEqual([false, CREATED]);
      const moved = yield* ended("rebase", { prepared: "clean", published: "headMoved" });
      expect(moved.ending).toMatchObject({ _tag: "Failure", failure: "HeadMoved" });
    }),
  );

  it.effect("bring a stack layer that prepares clean to its created commit, moving nothing", () =>
    Effect.gen(function* () {
      const layer = {
        publishMode: "createOnly",
        base: "layer-1",
        upstream: "b".repeat(40),
        baseSha: "b".repeat(40),
        ontoRef: RESTACK,
      };
      const e = yield* ended("rebase", { prepared: "clean" }, layer);
      expect(e.ending).toEqual({ _tag: "Output", output: CREATED });
      expect([e.jobbox, e.real.github.head]).toEqual([false, PR.headSha]);
    }),
  );

  it.effect("bring a rebase to lost while it prepares", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const runner = yield* w.runners("lost");
      yield* runner.start(requestOf("rebase"));
      const real = w.real.get("lost") as Real;
      expect(delivered(yield* toLost(real))).toMatchObject({
        ending: { _tag: "Failure", failure: "Lost" },
      });
    }),
  );
});
