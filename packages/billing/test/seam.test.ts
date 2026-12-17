// The loop's seam over the gate, both adapters: what each asks of which workspace, what each does
// when the plan cannot be read, and that the keys the seam as it is makes are ones D1 takes.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { StoreError } from "@mergeloop/store/errors";
import { Batch, Billing, migrate, primaryServices } from "@mergeloop/workspace";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import {
  adapters,
  BillingUnavailable,
  ProviderVerdict,
  plansFromWorkspace,
  QueueBilling,
  type QueueBillingShape,
} from "../src/index.ts";

const REPO = { installationId: 7, account: "o", repo: "o/r" };

/** The real gate over the workspace's store, in-memory SQLite. */
const OverD1 = QueueBilling.layer({ publicUrl: "https://mergeloop.test" }).pipe(
  Layer.provide(plansFromWorkspace),
  Layer.provide(
    Layer.succeed(ProviderVerdict, ProviderVerdict.of({ notRun: () => Effect.succeed(false) })),
  ),
  Layer.provideMerge(primaryServices),
  Layer.provideMerge(
    Layer.effectDiscard(migrate).pipe(
      Layer.provideMerge(
        Batch.sqlite.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))),
      ),
    ),
  ),
);

/** A gate that records each call, or fails each with `BillingUnavailable`. */
const recording = (down = false) => {
  const calls: Array<ReadonlyArray<unknown>> = [];
  const call =
    <A>(name: string, value: A) =>
    (...a: ReadonlyArray<unknown>) =>
      Effect.suspend(() => {
        calls.push([name, ...a]);
        return down
          ? Effect.fail(new BillingUnavailable({ reason: "D1 is unreachable", cause: undefined }))
          : Effect.succeed(value);
      });
  const b: QueueBillingShape = {
    gate: call("gate", Option.none()),
    queued: call("queued", undefined),
    jobStarted: call("jobStarted", undefined),
    jobEnded: call("jobEnded", undefined),
  };
  return { calls, b };
};

/** The tag of an exit's typed failure; "defect" or "none" otherwise. */
const failure = (e: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(e)
    ? "none"
    : Option.match(Cause.findErrorOption(e.cause), {
        onNone: () => (Cause.hasDies(e.cause) ? "defect" : "none"),
        onSome: (x) => (x as { _tag?: string })._tag ?? "none",
      });

describe("the seam as it is (`today`)", () => {
  it.effect("asks for the repo's workspace", () =>
    Effect.gen(function* () {
      const { calls, b } = recording();
      const loop = adapters.today(b, REPO);
      yield* loop.gate(true);
      yield* loop.queued(false, ["ada"]);
      expect(calls.map((c) => c.slice(0, 4))).toEqual([
        ["gate", 7, "o", true],
        ["queued", 7, false, ["ada"]],
      ]);
    }),
  );

  it.effect("fails a step with the loop's StoreError, never a defect, never an answer", () =>
    Effect.gen(function* () {
      const loop = adapters.today(recording(true).b, REPO);
      for (const step of [
        loop.gate(true),
        loop.gate(false),
        loop.queued(false, ["ada"]),
        loop.queued(true, ["ada"]),
      ]) {
        const exit = yield* Effect.exit(step);
        expect(failure(exit)).toBe("StoreError");
        expect(
          Exit.isFailure(exit) &&
            (Cause.findErrorOption(exit.cause).pipe(Option.getOrThrow) as object) instanceof
              StoreError,
        ).toBe(true);
      }
    }),
  );

  it.effect("names each enqueue by the repo, never twice, and D1 takes each name", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const loop = adapters.today(yield* QueueBilling, REPO);
      yield* loop.queued(false, ["ada"]);
      yield* adapters.today(yield* QueueBilling, REPO).queued(false, ["ada"]);
      const b = yield* Billing;
      expect(yield* b.fairUseSince(7, "pr", 0)).toBe(2);
    }).pipe(Effect.provide(OverD1)),
  );

  it.effect("its names are the repo's", () =>
    Effect.gen(function* () {
      const { calls, b } = recording();
      yield* adapters.today(b, REPO).queued(false, ["ada"]);
      expect(String(calls[0]?.[4])).toMatch(/^pr:o\/r:unkeyed:[0-9a-f-]{36}$/);
    }),
  );
});

describe("the seam as it will be (`typed`)", () => {
  it.effect("passes the loop's keys, and each step to the repo's workspace", () =>
    Effect.gen(function* () {
      const { calls, b } = recording();
      const loop = adapters.typed(b, REPO);
      yield* loop.gate(false);
      yield* loop.queued(false, ["ada"], "pr:o/r:1:abc");
      yield* loop.jobStarted(false, "job:9");
      yield* loop.jobEnded(false, "job:9");
      expect(calls).toEqual([
        ["gate", 7, "o", false],
        ["queued", 7, false, ["ada"], "pr:o/r:1:abc"],
        ["jobStarted", 7, false, "job:9"],
        ["jobEnded", 7, false, "job:9"],
      ]);
    }),
  );

  it.effect("fails a step with BillingUnavailable, typed", () =>
    Effect.gen(function* () {
      const loop = adapters.typed(recording(true).b, REPO);
      for (const step of [
        loop.gate(true),
        loop.queued(false, ["ada"], "k"),
        loop.jobStarted(false, "j"),
        loop.jobEnded(false, "j"),
      ])
        expect(failure(yield* Effect.exit(step))).toBe("BillingUnavailable");
    }),
  );

  it.effect("a retried enqueue the loop names counts once, in D1", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const loop = adapters.typed(yield* QueueBilling, REPO);
      for (let i = 0; i < 3; i++) yield* loop.queued(false, ["ada"], "pr:o/r:1:abc");
      expect(yield* (yield* Billing).fairUseSince(7, "pr", 0)).toBe(1);
    }).pipe(Effect.provide(OverD1)),
  );
});
