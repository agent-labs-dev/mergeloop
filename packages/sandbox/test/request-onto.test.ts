// What a job goes onto, as its request names it: the trunk and its commit, the layer below and its
// head for a stack layer, and how it brings the PR up to date. One source for the JobBox's spec and
// the Publisher's; a record stored before requests named these is refused before any container.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import * as R from "../src/runner.ts";
import { requestOf } from "./support/request.ts";

const A = "a".repeat(40);
const B = "b".repeat(64);
const decoded = (more: Record<string, unknown>) =>
  J.decodeRequest({ ...requestOf("rebase"), ...more });

describe("what a job goes onto", () => {
  it("is taken for a PR, and for a stack layer with the layer below and its head", () => {
    expect(decoded({ trunkSha: A })._tag).toBe("Request");
    expect(decoded({ trunkSha: B, base: "layer-1", upstream: A, update: "merge" })).toMatchObject({
      _tag: "Request",
      request: { trunk: "main", trunkSha: B, base: "layer-1", upstream: A, update: "merge" },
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
      [{ trunkSha: "a".repeat(41) }, "trunkSha"],
      [{ base: "layer-1", upstream: null }, "upstream"],
      [{ base: null, upstream: A }, "base"],
      [{ base: "", upstream: A }, "base"],
      [{ base: "layer-1", upstream: "head0" }, "upstream"],
      [{ update: "squash" }, "update"],
      [{ update: null }, "update"],
    ];
    for (const [more, reason] of refused)
      expect(decoded(more), JSON.stringify(more)).toEqual({ _tag: "Invalid", reason });
    const { trunkSha: _, ...without } = requestOf("rebase");
    expect(J.decodeRequest(without)).toEqual({ _tag: "Invalid", reason: "fields" });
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
      headSha: "head0",
      headRepoId: 42,
      headFullName: "o/r",
      headRef: "feat",
      maintainerCanModify: true,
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
