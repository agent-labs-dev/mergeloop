// Conformance tests for `@mergeloop/protocol` against Rust `crates/executor/src/protocol.rs`.
//
// How the fixtures in `test/fixtures/` were produced (so they can be regenerated):
// A small throwaway Rust binary outside this repo depended on `crates/core` (`mergepatrol-core`),
// `serde = "1.0.229"` (derive), and `serde_json = "1.0.154"`, and included
// `crates/executor/src/protocol.rs` directly via `#[path = "..."] mod protocol;`. It ran:
//   1. `serde_json::to_string(&val)` over 45 values spanning every enum variant and every optional
//      field both present and absent → `test/fixtures/encoded.jsonl` (`{label, type, json}`).
//   2. `serde_json::from_str::<T>(input)` (and `serde_json::to_string` on `Ok`) over 110 valid,
//      aliased/legacy, and malformed JSON inputs → `test/fixtures/decode-cases.jsonl`
//      (`{label, type, input, ok, reencoded}`).
// Run with `RUSTC_WRAPPER="" cargo run` to regenerate against any Rust protocol change.
import { describe, expect, it } from "@effect/vitest";
import type { Review } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Protocol from "../src/index.ts";
import decodeCasesRaw from "./fixtures/decode-cases.jsonl?raw";
import encodedRaw from "./fixtures/encoded.jsonl?raw";

type ProtocolTypeName =
  | "Update"
  | "Task"
  | "ReviewOutput"
  | "ResolverSpec"
  | "ApiAccess"
  | "JobResult"
  | "JobOutcome"
  | "JobEvent"
  | "JobSpec";

interface EncodedFixture {
  readonly label: string;
  readonly type: ProtocolTypeName;
  readonly json: string;
}

interface DecodeCaseFixture {
  readonly label: string;
  readonly type: ProtocolTypeName;
  readonly input: string;
  readonly ok: boolean;
  readonly reencoded: string | null;
}

const SCHEMAS: { readonly [K in ProtocolTypeName]: Schema.Codec<unknown, unknown> } = {
  Update: Protocol.Update as unknown as Schema.Codec<unknown, unknown>,
  Task: Protocol.Task as unknown as Schema.Codec<unknown, unknown>,
  ReviewOutput: Protocol.ReviewOutput as unknown as Schema.Codec<unknown, unknown>,
  ResolverSpec: Protocol.ResolverSpec as unknown as Schema.Codec<unknown, unknown>,
  ApiAccess: Protocol.ApiAccess as unknown as Schema.Codec<unknown, unknown>,
  JobResult: Protocol.JobResult as unknown as Schema.Codec<unknown, unknown>,
  JobOutcome: Protocol.JobOutcome as unknown as Schema.Codec<unknown, unknown>,
  JobEvent: Protocol.JobEvent as unknown as Schema.Codec<unknown, unknown>,
  JobSpec: Protocol.JobSpec as unknown as Schema.Codec<unknown, unknown>,
};

const parseJsonl = <T>(raw: string): Array<T> =>
  raw
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);

const encodedFixtures = parseJsonl<EncodedFixture>(encodedRaw);
const decodeCaseFixtures = parseJsonl<DecodeCaseFixture>(decodeCasesRaw);

const roundTrip = (type: ProtocolTypeName, json: string): string => {
  const schema = SCHEMAS[type];
  const decoded = Schema.decodeUnknownSync(schema)(JSON.parse(json));
  return JSON.stringify(Schema.encodeSync(schema)(decoded));
};

const tryDecodeAndReencode = (
  type: ProtocolTypeName,
  json: string,
): { readonly ok: true; readonly reencoded: string } | { readonly ok: false } => {
  const schema = SCHEMAS[type];
  const exit = Schema.decodeUnknownExit(schema)(JSON.parse(json));
  if (exit._tag === "Failure") return { ok: false };
  return { ok: true, reencoded: JSON.stringify(Schema.encodeSync(schema)(exit.value)) };
};

const sampleFinding: Review.Finding = {
  id: "",
  kind: "other",
  title: "Example",
  file: Option.none(),
  line: Option.none(),
  confidence: 80,
  lean: "fine",
  finding: "Details",
  unsure: "",
  checked: [],
  would_clear: "",
  suggestion: "",
  evidence: Option.none(),
  needs_human: false,
  verified: Option.none(),
  settled: Option.none(),
  code: [],
  related: [],
  also_at: [],
};

describe("protocol", () => {
  it("exportsExactRustConstants", () => {
    expect(Protocol.RESULT_FILE).toBe("result.json");
    expect(Protocol.BUNDLE_FILE).toBe("result.bundle");
    expect(Protocol.REVIEW_FILE).toBe("review.json");
    expect(Protocol.ANSWER_FILE).toBe("answer.md");
    expect(Protocol.OUTPUT_FILES).toEqual([
      "result.bundle",
      "result.json",
      "review.json",
      "answer.md",
    ]);
    expect(Protocol.MAX_BUNDLE_BYTES).toBe(200 * 1024 * 1024);
    expect(Protocol.UPDATE_DEFAULT).toBe("rebase");
    expect(Protocol.TASK_DEFAULT).toEqual({ type: "rebase" });
  });

  it("taskMethodsMatchRust", () => {
    const rebase: Protocol.Task = { type: "rebase" };
    const fixChecks: Protocol.Task = { type: "fix_checks", failures: [] };
    const review: Protocol.Task = {
      type: "review",
      answered: [],
      sent_back: [],
      since: Option.none(),
      reviewed: Option.none(),
      depth: "standard",
      max_turns: Option.none(),
    };
    const question: Protocol.Task = {
      type: "question",
      finding: sampleFinding,
      question: "Why?",
      sent_back: false,
    };

    expect(Protocol.returnsCode(rebase)).toBe(true);
    expect(Protocol.returnsCode(fixChecks)).toBe(true);
    expect(Protocol.returnsCode(review)).toBe(false);
    expect(Protocol.returnsCode(question)).toBe(false);

    expect(Protocol.spendTask(rebase)).toBe("rebase");
    expect(Protocol.spendTask(fixChecks)).toBe("fix");
    expect(Protocol.spendTask(review)).toBe("review");
    expect(Protocol.spendTask(question)).toBe("review");
  });

  it("decodesAliasesIntoCanonicalValues", () => {
    const done = Schema.decodeUnknownSync(Protocol.JobOutcome)({ type: "rebased" });
    expect(done).toEqual({ type: "done" });
    expect(JSON.stringify(Schema.encodeSync(Protocol.JobOutcome)(done))).toBe('{"type":"done"}');

    const resolver = Schema.decodeUnknownSync(Protocol.ResolverSpec)({
      model: "claude-sonnet-5-5",
      effort: "medium",
      timeout_secs: 300,
      max_turns: 20,
      anthropic: { base_url: "https://proxy.example", token: "tok" },
    });
    expect(resolver.provider).toBe("anthropic");
    expect(resolver.api).toEqual(
      Option.some({ base_url: "https://proxy.example", token: "tok", on_plan: false }),
    );
    expect(resolver.settings_url).toEqual(Option.none());
  });

  it("rejectsJsUndefinedOnOptionalApiAlias", () => {
    const base = { model: "m", effort: "e", timeout_secs: 1, max_turns: 1 };
    expect(Schema.decodeUnknownExit(Protocol.ResolverSpec)({ ...base, api: undefined })._tag).toBe(
      "Failure",
    );
    expect(
      Schema.decodeUnknownExit(Protocol.ResolverSpec)({ ...base, anthropic: undefined })._tag,
    ).toBe("Failure");
  });

  describe(`encoded fixtures (${encodedFixtures.length} values)`, () => {
    for (const fixture of encodedFixtures) {
      it(`${fixture.type} :: ${fixture.label}`, () => {
        expect(roundTrip(fixture.type, fixture.json)).toBe(fixture.json);
      });
    }
  });

  describe(`decode cases (${decodeCaseFixtures.length} cases)`, () => {
    for (const fixture of decodeCaseFixtures) {
      it(`${fixture.type} :: ${fixture.label} (${fixture.ok ? "ok" : "err"})`, () => {
        const result = tryDecodeAndReencode(fixture.type, fixture.input);
        expect(result.ok).toBe(fixture.ok);
        if (fixture.ok && result.ok) {
          expect(result.reencoded).toBe(fixture.reencoded);
        }
      });
    }
  });
});
