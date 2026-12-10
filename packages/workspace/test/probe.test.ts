import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Statement from "effect/sql/Statement";
import { probe } from "../src/Probe.ts";
import { Services } from "./support.ts";

// The probe measures node:sqlite's own limits, not those `Services` holds statements to.
const Unlimited = Layer.merge(Services, Layer.succeed(Statement.CurrentTransformer, undefined));

describe("probe", () => {
  // Live: the probe reads the clock, and its rows need a real time.
  it.live(
    "passesEveryCheckOnNodeSqlite",
    () =>
      Effect.gen(function* () {
        const report = yield* probe;
        console.log(JSON.stringify(report, null, 2));
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        // Twice on one database: it leaves nothing that trips the next run.
        const again = yield* probe;
        expect(again.checks.filter((c) => !c.ok)).toEqual([]);
      }).pipe(Effect.provide(Unlimited)),
    120_000,
  );
});
