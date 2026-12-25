// What a job goes onto, as its request names it: the trunk and its commit, the layer below and its
// head for a stack layer, and how it brings the PR up to date. One source for the JobBox's spec and
// the Publisher's; a record stored before requests named these is refused before any container.
import { describe, expect, it } from "@effect/vitest";
import { isBranch } from "@mergeloop/core";
import { Publisher } from "@mergeloop/protocol";
import * as Effect from "effect/Effect";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import * as R from "../src/runner.ts";
import { RESTACK, requestOf } from "../src/testing.ts";

const A = "a".repeat(40);
const B = "b".repeat(64);
const decoded = (more: Record<string, unknown>) =>
  J.decodeRequest({ ...requestOf("rebase"), ...more });

describe("what a job goes onto", () => {
  it("is taken for a PR, and for a stack layer with the layer below and its head", () => {
    expect(decoded({ trunkSha: A })._tag).toBe("Request");
    expect(
      decoded({
        trunkSha: B,
        base: "layer-1",
        upstream: A,
        baseSha: A,
        ontoRef: RESTACK,
        update: "merge",
      }),
    ).toMatchObject({
      _tag: "Request",
      request: {
        trunk: "main",
        trunkSha: B,
        base: "layer-1",
        upstream: A,
        ontoRef: RESTACK,
        update: "merge",
      },
    });
    for (const update of ["rebase", "merge", "either"])
      expect(decoded({ update })._tag).toBe("Request");
  });

  it("is refused one field at a time", () => {
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ trunk: "" }, "trunk"],
      [{ trunk: 1 }, "trunk"],
      [{ trunkSha: "abc" }, "trunkSha"],
      [{ trunkSha: "A".repeat(40) }, "trunkSha"],
      [{ trunkSha: "0".repeat(40) }, "trunkSha"],
      [{ trunkSha: "0".repeat(64) }, "trunkSha"],
      [{ trunkSha: "a".repeat(41) }, "trunkSha"],
      [{ base: "layer-1", upstream: null }, "upstream"],
      [{ base: null, upstream: A }, "upstream"],
      [{ base: "", upstream: A }, "base"],
      [{ base: 1, upstream: A }, "base"],
      [{ base: "layer-1", upstream: "head0" }, "upstream"],
      [{ update: "squash" }, "update"],
      [{ update: null }, "update"],
      [{ expectedHead: "head0" }, "expectedHead"],
      [{ expectedHead: "0".repeat(40) }, "expectedHead"],
      [{ expectedHead: "-evil" }, "expectedHead"],
    ];
    for (const [more, reason] of refused)
      expect(decoded(more), JSON.stringify(more)).toEqual({ _tag: "Invalid", reason });
    const { trunkSha: _, ...without } = requestOf("rebase");
    expect(J.decodeRequest(without)).toEqual({ _tag: "Invalid", reason: "fields" });
  });

  it("names its branches as git takes them, the trunk and the layer below alike", () => {
    const refused = [
      "-evil",
      "--all",
      "a..b",
      "a@{0}",
      "a:b",
      "a b",
      "a\u0000b",
      "a~1",
      "a^",
      "a?",
      "a*",
      "a[b",
      "a\\b",
      "/a",
      "a/",
      "a//b",
      "a.",
      "a/.b",
      ".a",
      "a.lock",
      "a/b.lock/c",
      "@",
      "HEAD",
      "x".repeat(256),
    ];
    for (const name of refused) {
      expect(decoded({ trunk: name }), `trunk ${name.slice(0, 20)}`).toEqual({
        _tag: "Invalid",
        reason: "trunk",
      });
      expect(decoded({ base: name, upstream: A }), `base ${name.slice(0, 20)}`).toEqual({
        _tag: "Invalid",
        reason: "base",
      });
    }
    for (const name of ["main", "release/1.2", "feat_x-y", "a@b", "x".repeat(255)])
      expect(
        decoded({ trunk: name, base: name, upstream: A, baseSha: A, ontoRef: RESTACK })._tag,
        name.slice(0, 20),
      ).toBe("Request");
  });

  it("names the layer below as its task's requester does: a review or an answer its branch alone", () => {
    for (const task of ["rebase", "fix"] as const) {
      const r = (more: Record<string, unknown>) => J.decodeRequest({ ...requestOf(task), ...more });
      const onto = task === "rebase" ? { ontoRef: RESTACK, baseSha: A } : {};
      expect(r({ base: "layer-1", upstream: A, ...onto })._tag, task).toBe("Request");
      expect(r({ base: "layer-1", upstream: null }), task).toEqual({
        _tag: "Invalid",
        reason: "upstream",
      });
    }
    for (const task of ["review", "answer"] as const) {
      const r = (more: Record<string, unknown>) => J.decodeRequest({ ...requestOf(task), ...more });
      expect(r({ base: "layer-1", upstream: null })._tag, task).toBe("Request");
      expect(r({ base: null, upstream: null })._tag, task).toBe("Request");
      expect(r({ base: "layer-1", upstream: A }), task).toEqual({
        _tag: "Invalid",
        reason: "upstream",
      });
      expect(r({ base: null, upstream: A }), task).toEqual({ _tag: "Invalid", reason: "upstream" });
    }
  });

  it("is covered by the request's digest, each field", async () => {
    const base = requestOf("rebase");
    const digest = (r: J.Request) => Effect.runPromise(JR.digestOf(r));
    const first = await digest(base);
    for (const more of [
      { trunk: "trunk" },
      { trunkSha: A },
      { base: "layer-1", upstream: A },
      { update: "either" as const },
    ])
      expect(await digest({ ...base, ...more } as J.Request), JSON.stringify(more)).not.toBe(first);
  });
});

describe("a record stored before requests named what a job goes onto", () => {
  it("is told by each of the five fields it lacks", () => {
    for (const key of ["trunk", "trunkSha", "base", "upstream", "update"]) {
      const { [key]: _, ...old } = requestOf("fix") as unknown as Record<string, unknown>;
      expect(J.namesItsBase(old as unknown as J.Request), key).toBe(false);
    }
    expect(J.namesItsBase(requestOf("fix"))).toBe(true);
  });

  it("is refused as its PR is read, before any container starts", () => {
    const { trunk, trunkSha, base, upstream, update, ...old } = requestOf("fix");
    void [trunk, trunkSha, base, upstream, update];
    const request = old as unknown as J.Request;
    let s = R.step(undefined, { _tag: "Start", request, digest: "d", attempt: 1 }, 0);
    s = R.step(s.job, { _tag: "LeaseAcquired", attempt: 1 }, 1);
    const pr: J.Pr = {
      number: 5,
      baseRepoId: 42,
      baseFullName: "o/r",
      headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
      headRepoId: 42,
      headFullName: "o/r",
      headRef: "feat",
      maintainerCanModify: true,
      title: "t",
      body: "",
    };
    s = R.step(s.job, { _tag: "PrRead", attempt: 1, pr }, 2);
    expect(s.effects.map((e) => e._tag)).not.toContain("StartContainer");
    expect(s.job?.derived).toBeUndefined();
    expect(JSON.stringify(s.job?.phase)).toContain("no base: asked before requests named one");
    // The same request, naming them, starts its container.
    let t = R.step(
      undefined,
      { _tag: "Start", request: requestOf("fix"), digest: "d", attempt: 1 },
      0,
    );
    t = R.step(t.job, { _tag: "LeaseAcquired", attempt: 1 }, 1);
    t = R.step(t.job, { _tag: "PrRead", attempt: 1, pr }, 2);
    expect(t.effects.map((e) => e._tag)).toContain("StartContainer");
  });
});

describe("a request's branch", () => {
  it("is checked by the one rule the Publisher's spec checks a branch by", () => {
    expect(J.isBranch).toBe(isBranch);
    expect(Publisher.isBranch).toBe(isBranch);
  });
});
