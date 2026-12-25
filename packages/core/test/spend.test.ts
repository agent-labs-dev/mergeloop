import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Spend from "../src/spend.ts";

const parsed = (kind: string, message: string): Spend.Spend =>
  Option.getOrThrow(Spend.parse(kind, message));

/** A fix with `costUsd`, to read its message. */
const costing = (costUsd: number): string =>
  Spend.message({
    task: "fix",
    done: true,
    files: "",
    turns: 1,
    costUsd: Option.some(costUsd),
    model: Option.none(),
    effort: Option.none(),
  });

describe("spend", () => {
  it("aMessageReadsBack", () => {
    const spend: Spend.Spend = {
      task: "rebase",
      done: true,
      files: "src/a.rs, src/in b.rs",
      turns: 46,
      costUsd: Option.some(0.456),
      model: Option.some("claude-opus-5-5"),
      effort: Option.some("high"),
    };
    const message = Spend.message(spend);
    expect(message).toBe(
      "src/a.rs, src/in b.rs in 46 turns, $0.46, by claude-opus-5-5 at high effort",
    );
    const back = parsed(Spend.kind(spend), message);
    expect(back.done).toBe(true);
    expect(back.files).toBe(spend.files);
    expect(back.costUsd).toEqual(Option.some(0.46));
    expect(back.model).toEqual(Option.some("claude-opus-5-5"));
    expect(back.effort).toEqual(Option.some("high"));
  });

  it("olderMessagesHaveNoModel", () => {
    const fix = parsed("fix", "5 turns");
    expect([fix.task, fix.turns, fix.costUsd]).toEqual(["fix", 5, Option.none()]);
    expect(fix.model).toEqual(Option.none());
    const resolved = parsed("resolved", "a.rs in 3 turns, $0.10");
    expect([resolved.files, resolved.costUsd]).toEqual(["a.rs", Option.some(0.1)]);
    expect(resolved.effort).toEqual(Option.none());
  });

  it("aRunThatDidNotDoItsTaskStillSpent", () => {
    const fix = parsed("unfixed", "7 turns, $0.12, by m at high effort");
    expect([fix.task, fix.done, fix.turns, fix.costUsd]).toEqual([
      "fix",
      false,
      7,
      Option.some(0.12),
    ]);
    const rebase = parsed("unresolved", "a.rs in 50 turns, by m at high effort");
    expect([rebase.task, rebase.done, rebase.costUsd]).toEqual(["rebase", false, Option.none()]);
  });

  it("otherEventsAreNoRun", () => {
    expect(Spend.parse("fixing", "5 turns")).toEqual(Option.none());
    expect(Spend.parse("fix", "gave up")).toEqual(Option.none());
  });

  // Not in the Rust suite. Each expected value below was produced by the Rust on the same input.

  it("aSpendTaskIsSerializedLowercase", () => {
    for (const task of Spend.ALL_TASKS) {
      expect(JSON.stringify(Schema.encodeSync(Spend.SpendTask)(task))).toBe(`"${task}"`);
      expect(Schema.decodeUnknownSync(Spend.SpendTask)(task)).toBe(task);
    }
    expect(() => Schema.decodeUnknownSync(Spend.SpendTask)("Rebase")).toThrow();
    expect(Spend.eventKinds()).toEqual([
      "resolved",
      "unresolved",
      "fix",
      "unfixed",
      "reviewed",
      "unreviewed",
    ]);
  });

  // Rust's `{:.2}` rounds the exact double half to even; `toFixed` rounds half up and switches to
  // exponent notation at 1e21.
  it("writesTheCostAsRustFormatsIt", () => {
    const cases: ReadonlyArray<[number, string]> = [
      [0.125, "0.12"],
      [0.375, "0.38"],
      [0.005, "0.01"],
      [0.015, "0.01"],
      [0.025, "0.03"],
      [2.675, "2.67"],
      [1.005, "1.00"],
      [0.456, "0.46"],
      [1e21, "1000000000000000000000.00"],
      [-0.001, "-0.00"],
      [-0, "-0.00"],
      [Number.NaN, "NaN"],
      [Number.POSITIVE_INFINITY, "inf"],
    ];
    for (const [cost, text] of cases) {
      expect(costing(cost), String(cost)).toBe(`1 turns, $${text}`);
    }
  });

  // Rust's `u32` and `f64` grammars: a `+`, leading zeros, `.5`, `inf` and `NaN` read; a space,
  // a `-` turn count and a count past `u32::MAX` do not.
  it("readsNumbersAsRustParsesThem", () => {
    const cases: ReadonlyArray<[string, string | undefined]> = [
      ["+5 turns", "5 turns"],
      ["1 turn", "1 turns"],
      ["05 turns, $.5", "5 turns, $0.50"],
      ["5 turns, $inf", "5 turns, $inf"],
      ["5 turns, $NaN, by a at b effort", "5 turns, $NaN, by a at b effort"],
      ["5 turns, $ 1", undefined],
      ["5 turns, $0x1", undefined],
      ["5 turns, $Infinity", "5 turns, $inf"],
      ["-0 turns", undefined],
      ["4294967295 turns", "4294967295 turns"],
      ["4294967296 turns", undefined],
      [" in 5 turns", "5 turns"],
      ["a in b in 5 turns, $0.1, $0.2", undefined],
      [
        "x, by y in 2 turns, $1, by m at e at high effort",
        "x, by y in 2 turns, $1.00, by m at e at high effort",
      ],
    ];
    for (const [message, back] of cases) {
      const spend = Spend.parse("fix", message);
      expect(Option.getOrUndefined(Option.map(spend, Spend.message)), message).toBe(back);
    }
    const split = parsed("resolved", "x, by y in 2 turns, $1, by m at e at high effort");
    expect([split.files, split.model, split.effort]).toEqual([
      "x, by y",
      Option.some("m at e"),
      Option.some("high"),
    ]);
  });
});
