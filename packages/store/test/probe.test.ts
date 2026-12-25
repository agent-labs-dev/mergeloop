import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Statement from "effect/sql/Statement";
import { probe } from "../src/Probe.ts";
import { Stores } from "./support.ts";

// The probe measures node:sqlite's own limits, not those `Stores` holds statements to.
const Unlimited = Layer.merge(Stores, Layer.succeed(Statement.CurrentTransformer, undefined));

describe("probe", () => {
  it.effect(
    "passesEveryCheckOnNodeSqlite",
    () =>
      Effect.gen(function* () {
        const report = yield* probe;
        console.log(JSON.stringify(report, null, 2));
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        // Twice on one database: the probe keeps its rows apart from an earlier run's.
        const again = yield* probe;
        expect(again.checks.filter((c) => !c.ok)).toEqual([]);
      }).pipe(Effect.provide(Unlimited)),
    120_000,
  );
});
