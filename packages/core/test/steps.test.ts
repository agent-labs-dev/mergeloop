import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Steps from "../src/steps.ts";

describe("steps", () => {
  it("eachStretchCountsForTheStepThatBeganIt", () => {
    const times = Steps.stepTimes([
      [0.0, "enqueued"],
      [10.0, "held"],
      [15.0, "released"],
      [20.0, "rebasing"],
      [21.0, "job"],
      [30.0, "published"],
      [90.0, "fixing"],
      [150.0, "published"],
      [200.0, "merged"],
    ]);
    const secs = Steps.ALL.map((s) => times[s]);
    // Waiting 10 + 5, held 5, rebasing 10, checks 60 + 50, fixing 60.
    expect(secs).toEqual([15.0, 5.0, 10.0, 110.0, 60.0]);
  });

  it("aFailedBatchSendsItsPrsBackToWait", () => {
    const times = Steps.stepTimes([
      [0.0, "enqueued"],
      [5.0, "batch"],
      [65.0, "batch-failed"],
      [70.0, "batch"],
      [100.0, "merged"],
    ]);
    expect(times.waiting).toBe(10.0);
    expect(times.checks).toBe(90.0);
  });

  it("theCurrentStepIsTheOneTheNewestEventBegan", () => {
    const newestFirst = ["review-resolved", "published", "rebasing", "enqueued"];
    expect(Steps.currentStep(newestFirst)).toEqual(Option.some("checks"));
    expect(Steps.currentStep(["job"])).toEqual(Option.none());
  });

  it("namesRoundTrip", () => {
    for (const s of Steps.ALL) {
      expect(Steps.parse(Steps.name(s))).toEqual(Option.some(s));
      expect(Schema.encodeSync(Steps.Step)(s)).toBe(Steps.name(s));
    }
  });

  // Not in the Rust suite: pins the serde contract of `Step` and `StepTimes` with JSON that serde
  // wrote and read, and the float sums against the Rust's.
  it("aStepIsSerializedLowercase", () => {
    expect(Schema.decodeUnknownSync(Steps.Step)(JSON.parse(`"waiting"`))).toBe("waiting");
    expect(() => Schema.decodeUnknownSync(Steps.Step)("Waiting")).toThrow();
    expect(Steps.parse("WAITING")).toEqual(Option.none());
  });

  it("stepTimesRoundTripAsSerdeWritesThem", () => {
    // `serde_json::to_string` of a `StepTimes`, byte for byte.
    const json = `{"waiting":15.0,"held":0.30000000000000004,"rebasing":-0.0,"checks":1.5e-7,"fixing":1e+16}`;
    const times = Schema.decodeUnknownSync(Steps.StepTimes)(JSON.parse(json));
    expect(times).toEqual({
      waiting: 15,
      held: 0.30000000000000004,
      rebasing: -0,
      checks: 1.5e-7,
      fixing: 1e16,
    });
    expect(Steps.toJson(times)).toBe(json);
    // Keys go out in `ALL` order whatever order they came in.
    const encoded = Schema.encodeSync(Steps.StepTimes)({ fixing: 1, waiting: 2 });
    expect(Object.keys(encoded)).toEqual(["waiting", "fixing"]);
    expect(Steps.toJson({ fixing: 1, waiting: 2 })).toBe(`{"waiting":2.0,"fixing":1.0}`);
    // serde_json's `f64` layout where it differs from `JSON.stringify`.
    expect(Steps.toJson({ waiting: 1e15, held: 1e-5, rebasing: 1e-6, checks: 1e21 })).toBe(
      `{"waiting":1000000000000000.0,"held":0.00001,"rebasing":1e-6,"checks":1e+21}`,
    );
    expect(Steps.toJson({ waiting: Number.NaN, held: Number.POSITIVE_INFINITY })).toBe(
      `{"waiting":null,"held":null}`,
    );
  });

  it("stepTimesDecodeWhatSerdeAccepts", () => {
    const decode = Schema.decodeUnknownSync(Steps.StepTimes);
    // Any subset of the steps, integers as seconds, and the last of a duplicate key.
    expect(decode(JSON.parse(`{"waiting":15}`))).toEqual({ waiting: 15 });
    expect(decode(JSON.parse(`{}`))).toEqual({});
    expect(decode(JSON.parse(`{"waiting":1,"waiting":2}`))).toEqual({ waiting: 2 });
    // serde refuses an unknown step, a null, a string and a number out of range.
    for (const json of [
      `{"Waiting":1}`,
      `{"held":1,"x":2}`,
      `{"waiting":null}`,
      `{"waiting":"1"}`,
      `{"waiting":1e400}`,
    ]) {
      expect(() => decode(JSON.parse(json)), json).toThrow();
    }
  });

  it("sumsSecondsAsTheRustDoes", () => {
    const times = Steps.stepTimes([
      [0.1, "enqueued"],
      [0.3, "held"],
      [1.7, "released"],
      [1e9 + 0.123, "merged"],
    ]);
    // `serde_json::to_string` of the Rust's `step_times` on the same events.
    expect(Steps.toJson(times)).toBe(
      `{"waiting":999999998.623,"held":1.4,"rebasing":0.0,"checks":0.0,"fixing":0.0}`,
    );
  });
});
