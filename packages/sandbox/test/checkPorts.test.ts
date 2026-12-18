// The runner's done check and the delivery's reading of what was handed back, by the job program's
// own check over the run's stored parts: each file whole, in its parts' order; what the check
// accepts or refuses, told as the result; a part that cannot be read decides nothing; the object's
// own check taken whole where its ports give none; and the check bundled for a Worker imports
// nothing, Node's modules least of all.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { rolldown } from "rolldown";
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
const jobOf = (task: J.Task, attempt = 1): R.Job =>
  ({
    request: requestOf(task),
    attempt,
    phase: { _tag: "Running", run: 2 },
  }) as unknown as R.Job;

/**
 * Parts listed for run 2 of `attempt`, each a name, its seq and its text; the transaction
 * recorded. A bundle is listed but its row never stored, so a check that reads it dies.
 */
const stored = (parts: ReadonlyArray<readonly [M.OutputFile, number, string]>, attempt = 1) => {
  const rows = new Map<string, Uint8Array>();
  for (const [name, seq, text] of parts)
    if (name !== "result.bundle")
      rows.set(Mailbox.partKey({ attempt, run: 2, name, seq }), bytes(text));
  let transactions = 0;
  const read = (key: Mailbox.PartKey) => Effect.succeed(rows.get(Mailbox.partKey(key)));
  const ports = CP.make({
    transaction: (e) =>
      Effect.suspend(() => {
        transactions++;
        return e;
      }),
    read,
  });
  const list = parts.map(
    ([name, seq, text]) =>
      ({ name, seq, length: bytes(text).length, sha256: `${name}-${seq}` }) as M.Part,
  );
  return { ports, list, read, transactions: () => transactions };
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
        // A later attempt's parts are its own.
        const second = stored([["result.json", 0, DONE]], 2);
        expect(
          yield* second.ports.check(jobOf("rebase", 2), [
            ...second.list,
            { name: "result.bundle", seq: 1, length: 1, sha256: "b" } as M.Part,
          ]),
        ).toMatchObject({ _tag: "Output" });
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

  it.effect("decides nothing on a part list the mailbox never stores: a seq twice, or none", () =>
    Effect.gen(function* () {
      const s = stored([["result.json", 0, DONE]]);
      for (const [seq, why] of [
        [0, "has the seq of another part"],
        [-1, "has no seq of a part"],
        [0.5, "has no seq of a part"],
      ] as const) {
        const list = [...s.list, { name: "review.json", seq, length: 1, sha256: "x" } as M.Part];
        const exit = yield* Effect.exit(s.ports.check(jobOf("review"), list));
        expect(String(exit), `${seq}`).toContain(why);
      }
    }),
  );

  it.effect("keeps every name a file of its own: one named for a prototype is refused", () =>
    Effect.gen(function* () {
      const s = stored([
        ["result.json", 0, DONE],
        ["result.bundle", 1, "not read"],
        ["__proto__" as M.OutputFile, 2, "{}"],
      ]);
      expect(yield* s.ports.check(jobOf("rebase"), s.list)).toEqual({
        _tag: "Failure",
        failure: "Invalid",
        reason: "__proto__ is not a rebase's",
      });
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
    expect(
      ports.handed(jobOf("answer"), { "result.json": bytes(DONE), "answer.md": bytes("Yes.") }),
    ).toEqual({ result: JSON.parse(DONE), answer: "Yes." });
    // An outcome other than done hands back its result alone.
    const failed = { outcome: { type: "failed", reason: "it broke" }, events: [] };
    expect(ports.handed(jobOf("review"), { "result.json": bytes(JSON.stringify(failed)) })).toEqual(
      { result: failed },
    );
  });
});

describe("the object's ports", () => {
  it.effect("take its own check over its rows, whole, only where they give none", () =>
    Effect.gen(function* () {
      const h = harness();
      const s = stored([
        ["result.json", 0, DONE],
        ["review.json", 1, REVIEW],
      ]);
      const rows = { storage: h.storage, parts: { read: s.read } };
      const { check: _c, handed: _h, parts: _p, ...given } = h.ports;
      const own = JO.withOwnCheck(given, rows);
      expect(yield* own.check(jobOf("review"), s.list)).toEqual({
        _tag: "Output",
        output: "result.json-0,review.json-1",
      });
      const files = { "result.json": bytes(DONE), "review.json": bytes(REVIEW) };
      expect(own.handed(jobOf("review"), files)).toEqual({
        result: JSON.parse(DONE),
        review: JSON.parse(REVIEW),
      });
      const kept = JO.withOwnCheck(
        { ...given, check: h.ports.check, handed: h.ports.handed },
        rows,
      );
      expect([kept.check, kept.handed]).toEqual([h.ports.check, h.ports.handed]);
      // @ts-expect-error: one half of the check given beside the other's own.
      JO.withOwnCheck({ ...given, check: h.ports.check }, rows);
      // @ts-expect-error: the other half alone.
      JO.withOwnCheck({ ...given, handed: h.ports.handed }, rows);
    }),
  );
});

/**
 * What the bundle of `entry` for a neutral platform imports, statically and dynamically, and every
 * module it loaded to build it, whatever tree-shaking then left out.
 */
const bundled = async (entry: string) => {
  const loaded: Array<string> = [];
  const build = await rolldown({
    input: entry,
    platform: "neutral",
    logLevel: "silent",
    onwarn: (w) => {
      throw new Error(`${w.code}: ${w.message}`);
    },
    plugins: [
      {
        name: "loaded",
        load: (id) => {
          loaded.push(id);
          return null;
        },
      },
    ],
  });
  const { output } = await build.generate({ format: "esm", codeSplitting: false });
  await build.close();
  const imports = output.flatMap((c) =>
    c.type === "chunk" ? [...c.imports, ...c.dynamicImports] : [],
  );
  return { imports, loaded };
};

describe("the check, as a Worker bundles it", () => {
  it("imports nothing, and loads the job program's check alone, never its root entry", async () => {
    const require = createRequire(import.meta.url);
    const root = require.resolve("@mergeloop/job");
    for (const entry of [
      fileURLToPath(new URL("../src/checkPorts.ts", import.meta.url)),
      require.resolve("@mergeloop/job/handed"),
    ]) {
      const { imports, loaded } = await bundled(entry);
      expect(imports, entry).toEqual([]);
      expect(loaded.length, entry).toBeGreaterThan(1);
      expect(loaded, entry).not.toContain(root);
    }
  }, 60_000);
});
