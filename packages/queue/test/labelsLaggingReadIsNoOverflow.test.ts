import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F10-551-1: a lagging timeline shorter than 20 events is never window overflow", () => {
  it.effect("doesNotSettleOrDoubleBillOnOneEventLaggingSnapshot", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(pr(1));
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
      }),
    );
    let billed = 0;
    run.billing = {
      gate: () => Effect.succeedNone,
      queued: () =>
        Effect.sync(() => {
          billed += 1;
        }),
    };
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        run.gh.state.pr(pr(1)).labels = [TRIGGER, "bug"];
        let failedRemove = false;
        let lagged = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!failedRemove && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
              failedRemove = true;
              run.gh.state.failNext.push("removeLabel");
            }
            if (failedRemove && !lagged && name === "snapshot") {
              lagged = true;
              const evs = run.gh.state.pr(pr(1)).labelEvents;
              run.gh.state.laggingTimelines.set(pr(1), [[evs[0]!], 1]);
            }
          });
        yield* q.wake;
        yield* run.quiet(200);
        const exits = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ outcome: string }>`SELECT outcome FROM exits WHERE pr = 1 ORDER BY seq`,
        );
        expect(billed).toBe(1);
        expect(exits).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
