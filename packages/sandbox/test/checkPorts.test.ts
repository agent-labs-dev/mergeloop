// The runner's done check and the delivery's reading of what was handed back, by the job program's
// own check over the run's stored parts: each file whole, in its parts' order; what the check
// accepts or refuses, told as the result; a part not stored decides nothing; and the object's own
// check taken only where its ports give none.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as CP from "../src/checkPorts.ts";
import * as JO from "../src/JobRunnerObject.ts";
import type * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import * as Mailbox from "../src/mailbox.ts";
import type * as R from "../src/runner.ts";
import { harness, requestOf } from "../src/testing.ts";

const DONE = JSON.stringify({ outcome: { type: "done" }, events: [] });
const REVIEW = JSON.stringify({ summary: "Nothing holds it.", findings: [] });
const bytes = (text: string) => new TextEncoder().encode(text);

/** A job of `task` at done, its JobBox the attempt's run 2. */
const jobOf = (task: J.Task): R.Job =>
  ({
    request: requestOf(task),
    attempt: 1,
    phase: { _tag: "Running", run: 2 },
  }) as unknown as R.Job;

/** Parts listed for run 2, each a name, its seq and its text; the transaction recorded. A bundle is
 * listed but its row never stored, so a check that reads it dies. */
const stored = (parts: ReadonlyArray<readonly [M.OutputFile, number, string]>) => {
  const rows = new Map<string, Uint8Array>();
  for (const [name, seq, text] of parts)
    if (name !== "result.bundle")
      rows.set(Mailbox.partKey({ attempt: 1, run: 2, name, seq }), bytes(text));
  let transactions = 0;
  const ports = CP.make({
    transaction: (e) =>
      Effect.suspend(() => {
        transactions++;
        return e;
      }),
    read: (key) => Effect.succeed(rows.get(Mailbox.partKey(key))),
  });
  const list = parts.map(
    ([name, seq, text]) =>
      ({ name, seq, length: bytes(text).length, sha256: `${name}-${seq}` }) as M.Part,
  );
  return { ports, list, transactions: () => transactions };
};

describe("the runner's done check", () => {
  it.effect(
    "accepts what the job program would hand back, its file whole from parts in order",
    () =>
      Effect.gen(function* () {
        // The review in two parts, offered out of order.
        const s = stored([
          ["review.json", 2, REVIEW.slice(10)],
          ["result.json", 0, DONE],
          ["review.json", 1, REVIEW.slice(0, 10)],
        ]);
        expect(yield* s.ports.check(jobOf("review"), s.list)).toEqual({
          _tag: "Output",
          output: "result.json-0,review.json-1,review.json-2",
        });
        expect(s.transactions()).toBe(1);
      }),
  );

  it.effect("tells a refusal as invalid, and an outcome other than done as unfinished", () =>
    Effect.gen(function* () {
      const wrongFile = stored([
        ["result.json", 0, DONE],
        ["review.json", 1, REVIEW],
      ]);
      expect(yield* wrongFile.ports.check(jobOf("rebase"), wrongFile.list)).toEqual({
        _tag: "Failure",
        failure: "Invalid",
        reason: "review.json is not a rebase's",
      });
      const failed = stored([
        [
          "result.json",
          0,
          JSON.stringify({ outcome: { type: "failed", reason: "it broke" }, events: [] }),
        ],
      ]);
      expect(yield* failed.ports.check(jobOf("review"), failed.list)).toEqual({
        _tag: "Failure",
        failure: "Unfinished",
        reason: "it broke",
      });
    }),
  );

  it.effect("reads a bundle only as there: a done rebase or fix hands one back", () =>
    Effect.gen(function* () {
      for (const task of ["rebase", "fix"] as const) {
        const s = stored([
          ["result.json", 0, DONE],
          ["result.bundle", 1, "not read"],
        ]);
        expect(yield* s.ports.check(jobOf(task), s.list), task).toMatchObject({ _tag: "Output" });
      }
      const noBundle = stored([["result.json", 0, DONE]]);
      expect(yield* noBundle.ports.check(jobOf("fix"), noBundle.list)).toEqual({
        _tag: "Failure",
        failure: "Invalid",
        reason: "a done fix_checks has no result.bundle",
      });
    }),
  );

  it.effect("decides nothing on a part the done names that is not stored", () =>
    Effect.gen(function* () {
      const s = stored([["result.json", 0, DONE]]);
      const missing = [
        ...s.list,
        { name: "review.json", seq: 1, length: 1, sha256: "x" } as M.Part,
      ];
      const exit = yield* Effect.exit(s.ports.check(jobOf("review"), missing));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("the part 1/2/review.json/1 is not stored");
    }),
  );

  it("holds each task to its own files: a fix to a bundle, an answer to its answer", () => {
    expect(
      ["rebase", "fix", "review", "answer"].map((t) => CP.taskOf(requestOf(t as J.Task)).type),
    ).toEqual(["rebase", "fix_checks", "review", "question"]);
  });
});

describe("the delivery's reading of what was handed back", () => {
  it("is the program's result and review where its files are accepted, and none where not", () => {
    const { ports } = stored([]);
    const files = { "result.json": bytes(DONE), "review.json": bytes(REVIEW) };
    expect(ports.handed(jobOf("review"), files)).toEqual({
      result: JSON.parse(DONE),
      review: JSON.parse(REVIEW),
    });
    expect(ports.handed(jobOf("rebase"), files)).toBeNull();
  });
});

describe("the object's ports", () => {
  it("take its own check over its rows only where they give none", () => {
    const h = harness();
    const rows = {
      storage: h.storage,
      parts: { read: () => Effect.succeed(undefined) },
    };
    const { check: _c, handed: _h, parts: _p, ...given } = h.ports;
    const own = JO.withOwnCheck(given, rows);
    expect(own.check).not.toBe(h.ports.check);
    expect(own.handed(jobOf("rebase"), {})).toBeNull();
    const kept = JO.withOwnCheck({ ...given, check: h.ports.check, handed: h.ports.handed }, rows);
    expect([kept.check, kept.handed]).toEqual([h.ports.check, h.ports.handed]);
  });
});
