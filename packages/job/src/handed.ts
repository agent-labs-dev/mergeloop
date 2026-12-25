// What a job hands back, checked on the runner's side before anything of it is believed. The job
// ran untrusted code, so its files are read by one reader, as the Rust's readers of them read
// them, held to bounds of this check's own, and matched against the task and the outcome. The
// answer is one value: accepted, with the files decoded, or invalid, with a reason. The bundle is
// opaque here; its checks are the publisher's.
import { Spend, Str } from "@mergeloop/core";
import {
  ANSWER_FILE,
  BUNDLE_FILE,
  JobResult,
  type Task as ProtocolTask,
  RESULT_FILE,
  REVIEW_FILE,
  ReviewOutput,
} from "@mergeloop/protocol";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ANY, read, type Shape } from "./json.ts";
import {
  CODE_MAX,
  DEPTH_MAX,
  FINDINGS_MAX,
  LIST_MAX,
  PLACES_MAX,
  STRING_MAX,
  VOTES_MAX,
} from "./reply.ts";

/** The review's bounds, the job program's own (`reply.ts`). */
export const Bounds = {
  FINDINGS_MAX,
  CODE_MAX,
  PLACES_MAX,
  LIST_MAX,
  VOTES_MAX,
  STRING_MAX,
} as const;

export const EVENTS_MAX = 500;
/** An event's message, in bytes of UTF-8. */
export const MESSAGE_MAX = 8_192;
/** An answer, in characters. */
export const ANSWER_MAX = 60_000;

/** Every kind of event the Rust job writes: its `event(...)` calls, and each task's spend. */
export const KINDS: ReadonlySet<string> = new Set([
  "verify",
  "base-merged",
  "merging-base",
  "conflict",
  "reviewing",
  "evidence",
  "verified",
  "rebased",
  "fixed",
  ...Spend.eventKinds(),
]);

export type Task = Pick<ProtocolTask, "type">;

/** The files committed before "done": the small ones' bytes, and the bundle's reference. */
export interface Files<B> {
  readonly [RESULT_FILE]?: Uint8Array;
  readonly [REVIEW_FILE]?: Uint8Array;
  readonly [ANSWER_FILE]?: Uint8Array;
  readonly [BUNDLE_FILE]?: B;
}

export type Checked<B> =
  | {
      readonly _tag: "Accepted";
      readonly result: JobResult;
      readonly review?: ReviewOutput;
      readonly answer?: string;
      readonly bundle?: B;
    }
  | { readonly _tag: "Invalid"; readonly reason: string };

/** The file a task hands back when it is done. */
const TASK_FILE: Record<Task["type"], keyof Files<unknown>> = {
  rebase: BUNDLE_FILE,
  fix_checks: BUNDLE_FILE,
  review: REVIEW_FILE,
  question: ANSWER_FILE,
};

class Refused {
  readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
}
const refuse = (reason: string): never => {
  throw new Refused(reason);
};

const utf8 = (name: string, b: Uint8Array): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    return refuse(`${name} is not UTF-8`);
  }
};

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * serde_json's limit on nesting where it reads a value. Inside a field it ignores it has none; a
 * reader that recurses keeps one everywhere.
 */
export const DEPTH = DEPTH_MAX;

const LINE: Shape = {
  _tag: "Struct",
  fields: { number: ANY, kind: ANY, text: ANY, hot: ANY },
};
const LINES: Shape = { _tag: "List", of: LINE };

/**
 * What the Rust's `ReviewOutput` reads, field by field. `settled` it buffers whole (an untagged
 * enum), so a number anywhere in it must be within a double's range.
 */
export const REVIEW_SHAPE: Shape = {
  _tag: "Struct",
  fields: {
    summary: ANY,
    findings: {
      _tag: "List",
      of: {
        _tag: "Struct",
        fields: {
          id: ANY,
          kind: ANY,
          title: ANY,
          file: ANY,
          line: ANY,
          confidence: ANY,
          lean: ANY,
          finding: ANY,
          unsure: ANY,
          checked: ANY,
          would_clear: ANY,
          suggestion: ANY,
          evidence: {
            _tag: "Struct",
            fields: {
              command: ANY,
              files: ANY,
              patch: ANY,
              output: ANY,
              failed: ANY,
              truncated: ANY,
            },
          },
          needs_human: ANY,
          verified: {
            _tag: "Struct",
            fields: {
              needed: ANY,
              votes: { _tag: "List", of: { _tag: "Struct", fields: { verdict: ANY, why: ANY } } },
            },
          },
          settled: { _tag: "Buffered" },
          code: LINES,
          related: {
            _tag: "List",
            of: { _tag: "Struct", fields: { file: ANY, line: ANY, why: ANY, code: LINES } },
          },
          also_at: {
            _tag: "List",
            of: { _tag: "Struct", fields: { file: ANY, line: ANY, code: LINES } },
          },
        },
      },
    },
  },
};

/**
 * What the Rust's `JobResult` reads, field by field. `outcome` is internally tagged, which serde
 * buffers whole: a number anywhere in it must be within a double's range.
 */
export const RESULT_SHAPE: Shape = {
  _tag: "Struct",
  fields: {
    outcome: {
      _tag: "Tagged",
      tag: "type",
      variants: {
        done: {},
        rebased: {},
        failed: { reason: ANY },
        timed_out: { reason: ANY },
        over_turns: { reason: ANY },
        unavailable: { reason: ANY },
      },
    },
    events: { _tag: "List", of: { _tag: "Struct", fields: { kind: ANY, message: ANY } } },
  },
};

/**
 * `name` decoded as `schema`, read by the one reader as the Rust reads it: every key and string
 * within `STRING_MAX` bytes and free of NUL, refused as each token is read, so a key given twice
 * hides nothing; a field the Rust's reader refuses twice is refused, and a number the Rust
 * buffers out of a double's range.
 */
const decodeJson = <A>(
  name: string,
  b: Uint8Array,
  schema: Schema.Decoder<A>,
  shape: Shape,
  what: string,
): A => {
  const text = utf8(name, b);
  const json = read(text, { depth: DEPTH, stringMax: STRING_MAX, noNul: true }, shape);
  if (Result.isFailure(json)) {
    const r = json.failure;
    return refuse(
      r._tag === "Nul"
        ? `${name} holds a NUL`
        : r._tag === "TooLong"
          ? `${name} has a string past ${STRING_MAX} bytes`
          : r._tag === "TooDeep"
            ? `${name} is nested past ${DEPTH} levels`
            : r._tag === "Twice"
              ? `${name} has a field twice: ${r.field.slice(1)}`
              : `${name} is not JSON`,
    );
  }
  const decoded = Schema.decodeUnknownResult(schema)(json.success);
  return Result.isSuccess(decoded) ? decoded.success : refuse(`${name} is not ${what}`);
};

const checkResult = (b: Uint8Array): JobResult => {
  const result = decodeJson(RESULT_FILE, b, JobResult, RESULT_SHAPE, "a result");
  if (result.events.length > EVENTS_MAX) refuse(`more than ${EVENTS_MAX} events`);
  for (const e of result.events) {
    if (!KINDS.has(e.kind)) refuse(`an event of kind ${e.kind}`);
    if (byteLength(e.message) > MESSAGE_MAX) refuse(`an event message past ${MESSAGE_MAX} bytes`);
  }
  return result;
};

const checkReview = (b: Uint8Array): ReviewOutput => {
  const review = decodeJson(REVIEW_FILE, b, ReviewOutput, REVIEW_SHAPE, "a review");
  if (review.findings.length > FINDINGS_MAX) refuse(`more than ${FINDINGS_MAX} findings`);
  const code = (lines: ReadonlyArray<unknown>, what: string) => {
    if (lines.length > CODE_MAX) refuse(`${what} past ${CODE_MAX} lines`);
  };
  for (const f of review.findings) {
    code(f.code, "a finding's code");
    if (f.related.length > PLACES_MAX) refuse(`a finding past ${PLACES_MAX} related places`);
    if (f.also_at.length > PLACES_MAX) refuse(`a finding past ${PLACES_MAX} other places`);
    for (const p of [...f.related, ...f.also_at]) code(p.code, "a place's code");
    if (f.checked.length > LIST_MAX) refuse(`a finding past ${LIST_MAX} checks`);
    if (f.evidence._tag === "Some" && f.evidence.value.files.length > LIST_MAX)
      refuse(`evidence past ${LIST_MAX} files`);
    if (f.verified._tag === "Some" && f.verified.value.votes.length > VOTES_MAX)
      refuse(`a panel past ${VOTES_MAX} votes`);
  }
  return review;
};

const checkAnswer = (b: Uint8Array): string => {
  const text = utf8(ANSWER_FILE, b);
  // The job writes its answer trimmed as the Rust trims, and none at all when nothing is left: its
  // whitespace is Unicode `White_Space`, which holds U+0085 and not U+FEFF. Differs from the Rust
  // on purpose: a BOM counts as nothing too, so an answer of BOMs and whitespace alone is empty.
  if (Str.trim(text.replaceAll("\ufeff", "")) === "") refuse(`${ANSWER_FILE} is empty`);
  if (text.includes("\u0000")) refuse(`${ANSWER_FILE} holds a NUL`);
  if ([...text].length > ANSWER_MAX) refuse(`${ANSWER_FILE} past ${ANSWER_MAX} characters`);
  return text;
};

/** The task's files, checked against it and the outcome the job reports. */
export const check = <B>(task: Task, files: Files<B>): Checked<B> => {
  try {
    const raw = files[RESULT_FILE];
    if (raw === undefined) return refuse(`no ${RESULT_FILE}`);
    const result = checkResult(raw);
    const mine = TASK_FILE[task.type];
    for (const name of Object.keys(files) as Array<keyof Files<B>>) {
      if (files[name] !== undefined && name !== RESULT_FILE && name !== mine)
        refuse(`${name} is not a ${task.type}'s`);
    }
    const done = result.outcome.type === "done";
    if (done && files[mine] === undefined) refuse(`a done ${task.type} has no ${mine}`);
    if (!done && files[mine] !== undefined) refuse(`${mine} with a ${result.outcome.type} outcome`);
    if (!done) return { _tag: "Accepted", result };
    const review = files[REVIEW_FILE];
    const answer = files[ANSWER_FILE];
    return {
      _tag: "Accepted",
      result,
      ...(mine === BUNDLE_FILE ? { bundle: files[BUNDLE_FILE] as B } : {}),
      ...(mine === REVIEW_FILE && review !== undefined ? { review: checkReview(review) } : {}),
      ...(mine === ANSWER_FILE && answer !== undefined ? { answer: checkAnswer(answer) } : {}),
    };
  } catch (e) {
    if (e instanceof Refused) return { _tag: "Invalid", reason: e.reason };
    throw e;
  }
};
