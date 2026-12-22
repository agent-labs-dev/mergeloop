// A stack layer's rebase names what it goes onto by a restack ref, `ontoRef`: set exactly when the
// layer below is (`base`), of one shape only, under `refs/mergeloop/restack/`, so a request cannot
// name any other ref as its onto; covered by the digest; and fetched through the gate's read row,
// which decides on the route alone, never on the refs a fetch names.
import { describe, expect, it } from "@effect/vitest";
import { Gate } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import * as C from "../src/custody.ts";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import * as P from "../src/publisherSpec.ts";
import type * as R from "../src/runner.ts";
import { harness, RESTACK, requestOf } from "../src/testing.ts";

const A = "a".repeat(40);
const layer = { base: "layer-1", upstream: A, baseSha: A };
const decoded = (more: Record<string, unknown>) =>
  J.decodeRequest({ ...requestOf("rebase"), ...more });

describe("a rebase's ontoRef", () => {
  it("is a restack ref exactly when the layer below is named, and null otherwise", () => {
    expect(decoded({ ...layer, ontoRef: RESTACK })).toMatchObject({
      _tag: "Request",
      request: { ontoRef: RESTACK },
    });
    expect(decoded({ ontoRef: null })._tag).toBe("Request");
    expect(decoded({ ...layer, ontoRef: null })).toEqual({ _tag: "Invalid", reason: "ontoRef" });
    expect(decoded({ ontoRef: RESTACK })).toEqual({ _tag: "Invalid", reason: "ontoRef" });
    const { ontoRef: _, ...without } = requestOf("rebase") as J.Request & { ontoRef: null };
    expect(J.decodeRequest(without)).toEqual({ _tag: "Invalid", reason: "fields" });
  });

  it("is a rebase's alone: no other task names one", () => {
    for (const task of ["fix", "review", "answer"] as const)
      expect(J.decodeRequest({ ...requestOf(task), ontoRef: null }), task).toEqual({
        _tag: "Invalid",
        reason: "fields",
      });
  });

  it("is under refs/mergeloop/restack/, a short hash and a PR's number, and nothing else", () => {
    const prefix = "refs/mergeloop/restack/";
    for (const ref of [
      `${prefix}0123abcd/1`,
      `${prefix}${"f".repeat(64)}/2147483647`,
      `${prefix}deadbeef00/905`,
    ])
      expect(decoded({ ...layer, ontoRef: ref })._tag, ref).toBe("Request");
    for (const ref of [
      "refs/heads/layer-1",
      "refs/mergepatrol/publish/4",
      "refs/mergeloop/restack",
      `${prefix}0123abcd`,
      `${prefix}0123abc/4`,
      `${prefix}${"f".repeat(65)}/4`,
      `${prefix}0123ABCD/4`,
      `${prefix}0123abcd/0`,
      `${prefix}0123abcd/04`,
      `${prefix}0123abcd/2147483648`,
      `${prefix}0123abcd/4/x`,
      `${prefix}0123abcd/-4`,
      `${prefix}../heads/main/4`,
      `refs/mergeloop/restackx/0123abcd/4`,
      ` ${prefix}0123abcd/4`,
      `${prefix}0123abcd/4\n`,
      "",
      1,
    ])
      expect(decoded({ ...layer, ontoRef: ref }), JSON.stringify(ref)).toEqual({
        _tag: "Invalid",
        reason: "ontoRef",
      });
  });

  it("is covered by the request's digest", async () => {
    const digest = (r: J.Request) => Effect.runPromise(JR.digestOf(r));
    const one = requestOf("rebase", { ...layer, ontoRef: RESTACK });
    const other = requestOf("rebase", { ...layer, ontoRef: "refs/mergeloop/restack/0123abce/4" });
    expect(await digest(one)).not.toBe(await digest(other));
  });
});

describe("the read row a layer's Publisher fetches through", () => {
  it.effect("takes git's routes for the job's repository, whatever refs the fetch names", () =>
    Effect.gen(function* () {
      const h = harness();
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("rebase", { ...layer, ontoRef: RESTACK }));
      yield* runner.settled;
      const job = h.s.job as R.Job;
      // The layer's spec is written, so its Publisher starts and holds the read token.
      expect(h.started).toEqual(["publisher 1/1"]);
      const props = {
        ...C.propsOf(
          job,
          {
            _tag: "StartContainer",
            attempt: 1,
            run: 1,
            container: "publisher",
            inactivityTimeoutMs: 1,
          },
          "fake-runner-key",
        ),
        host: "github.com",
      };
      // What the gate decides on: the method, the URL and the headers; no body, which is where
      // a fetch names its refs (`want`, `ref-prefix`), so a restack ref is fetched as a branch is.
      for (const [method, url] of [
        ["GET", "https://github.com/o/r.git/info/refs?service=git-upload-pack"],
        ["POST", "https://github.com/o/r.git/git-upload-pack"],
      ] as const)
        expect(Gate.decide(props, { method, url, headers: [] }), url).toMatchObject({
          _tag: "Allow",
          credential: "read",
        });
    }),
  );
});

describe("a rebase's baseSha", () => {
  const H = "c".repeat(40);
  const F = "f".repeat(40);
  const before = { base: "layer-1", upstream: H, baseSha: F, ontoRef: RESTACK };

  it("is the layer below's branch head, a commit, exactly when the layer below is named", () => {
    expect(decoded(before)).toMatchObject({
      _tag: "Request",
      request: { upstream: H, baseSha: F },
    });
    expect(decoded({ ...before, baseSha: H })._tag).toBe("Request");
    for (const [more, reason] of [
      [{ ...before, baseSha: null }, "baseSha"],
      [{ baseSha: F }, "baseSha"],
      [{ ...before, baseSha: "head0" }, "baseSha"],
      [{ ...before, baseSha: "0".repeat(40) }, "baseSha"],
    ] as const)
      expect(decoded(more), JSON.stringify(more)).toEqual({ _tag: "Invalid", reason });
    for (const task of ["fix", "review", "answer"] as const)
      expect(J.decodeRequest({ ...requestOf(task), baseSha: null }), task).toEqual({
        _tag: "Invalid",
        reason: "fields",
      });
  });

  it.effect(
    "for a restack above a fix, is taken by the runner beside the head before the fix",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const runner = yield* JR.make(h.storage, h.alarm, h.ports);
        // `upstream` the layer below's head before the fix, `baseSha` its fixed head.
        expect((yield* runner.start(requestOf("rebase", before)))._tag).toBe("Accepted");
        yield* runner.settled;
        // Its preparing Publisher started, so its spec was written: naming both.
        expect(h.started).toEqual(["publisher 1/1"]);
        const w = P.preparingSpecOf(h.s.job as R.Job);
        expect(w._tag === "Spec" && JSON.parse(w.text)).toMatchObject({ upstream: H, baseSha: F });
      }),
  );

  it("is covered by the request's digest", async () => {
    const digest = (r: J.Request) => Effect.runPromise(JR.digestOf(r));
    expect(await digest(requestOf("rebase", before))).not.toBe(
      await digest(requestOf("rebase", { ...before, baseSha: H })),
    );
  });
});

describe("the read row a layer's JobBox fetches through", () => {
  it.effect(
    "takes git's routes for the job's repository, with the read token, whatever refs it names",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const runner = yield* JR.make(h.storage, h.alarm, h.ports);
        yield* runner.start(requestOf("rebase", { ...layer, ontoRef: RESTACK }));
        yield* runner.settled;
        // The record as it is once its JobBox runs, after its Publisher prepared.
        const job = { ...(h.s.job as R.Job), phase: { _tag: "Running" } } as R.Job;
        const props = {
          ...C.propsOf(
            job,
            {
              _tag: "StartContainer",
              attempt: 1,
              run: 2,
              container: "jobbox",
              inactivityTimeoutMs: 1,
            },
            "fake-runner-key",
          ),
          host: "github.com",
        };
        // The restack ref, the layer below's branch and the head are all in the fetch's body, which
        // the gate does not read: the row is the job repository's upload-pack, as for any job.
        for (const [method, url] of [
          ["GET", "https://github.com/o/r.git/info/refs?service=git-upload-pack"],
          ["POST", "https://github.com/o/r.git/git-upload-pack"],
        ] as const)
          expect(Gate.decide(props, { method, url, headers: [] }), url).toMatchObject({
            _tag: "Allow",
            credential: "read",
          });
      }),
  );
});
