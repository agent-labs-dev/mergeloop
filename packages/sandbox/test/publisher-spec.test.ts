// The Publisher's spec, as the runner writes it from its record: for each phase one the Publisher's
// own decoder (`@mergeloop/protocol`'s `Publisher.decodeSpec`) takes, with what the job goes onto
// from the request and the bundle's parts from the mailbox.
import { describe, expect, it } from "@effect/vitest";
import { Publisher } from "@mergeloop/protocol";
import * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import * as P from "../src/publisherSpec.ts";
import type * as R from "../src/runner.ts";
import { RESTACK, requestOf, TRUNK_SHA } from "../src/testing.ts";

const HEAD = "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0";
const AFTER = "c".repeat(40);
const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: HEAD,
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
};
const forkPr: J.Pr = { ...pr, headRepoId: 43, headFullName: "f/r" };

const jobOf = (request: J.Request, of: J.Pr = pr): R.Job => {
  const d = J.derive(request, of);
  if (d._tag !== "Job") throw new Error(d.reason);
  return {
    request,
    digest: "d",
    attempt: 1,
    acceptedAt: 0,
    derived: d.job,
    runs: 1,
    checks: 0,
    phase: { _tag: "Accepting", leased: true },
  } as R.Job;
};

const part = (name: M.Part["name"], seq: number, digit: string): M.Part => ({
  name,
  seq,
  length: 1,
  sha256: digit.repeat(64),
});
// Uploaded out of order, with the result's file among them.
const PARTS = [
  part("result.bundle", 2, "2"),
  part("result.json", 0, "f"),
  part("result.bundle", 1, "1"),
];

/** The spec written, decoded by the Publisher's own decoder. */
const decoded = (w: P.Written) => {
  if (w._tag !== "Spec") throw new Error(w.reason);
  const d = Publisher.decodeSpec(w.text);
  if (d._tag !== "Decoded") throw new Error(d.reason);
  return d.value;
};

describe("the Publisher's publishing spec", () => {
  it("puts a fix's result onto the PR's head, naming no base, with the bundle's parts in order", () => {
    expect(decoded(P.publishingSpecOf(jobOf(requestOf("fix")), PARTS))).toEqual({
      phase: "publishing",
      repo: "o/r",
      pr: 5,
      task: "fix",
      head: HEAD,
      onto: null,
      upstream: null,
      baseSha: null,
      update: null,
      refs: { head: "refs/heads/feat", onto: null, upstream: null },
      parts: ["1".repeat(64), "2".repeat(64)],
    });
  });

  it("puts a rebase onto the request's trunkSha, fetched from its trunk, with its update", () => {
    const rebase = requestOf("rebase", { trunk: "release/1", update: "merge" });
    expect(decoded(P.publishingSpecOf(jobOf(rebase), PARTS))).toEqual({
      phase: "publishing",
      repo: "o/r",
      pr: 5,
      task: "rebase",
      head: HEAD,
      onto: TRUNK_SHA,
      upstream: null,
      baseSha: null,
      update: "merge",
      refs: { head: "refs/heads/feat", onto: "refs/heads/release/1", upstream: null },
      parts: ["1".repeat(64), "2".repeat(64)],
    });
    // A fork's head is fetched by its pull ref.
    expect(decoded(P.publishingSpecOf(jobOf(requestOf("rebase"), forkPr), PARTS))).toMatchObject({
      refs: { head: "refs/pull/5/head" },
    });
  });

  it("goes onto a stack layer's restack ref, the layer below as it was fetched from its branch", () => {
    const layer = requestOf("rebase", {
      base: "layer-1",
      upstream: "b".repeat(40),
      baseSha: "b".repeat(40),
      ontoRef: RESTACK,
    });
    expect(decoded(P.publishingSpecOf(jobOf(layer), PARTS))).toMatchObject({
      task: "rebase",
      onto: TRUNK_SHA,
      upstream: "b".repeat(40),
      refs: { head: "refs/heads/feat", onto: RESTACK, upstream: "refs/heads/layer-1" },
    });
    // A record stored before requests named it has no ref at its onto.
    const { ontoRef: _, ...older } = layer as J.Request & { ontoRef: string };
    expect(P.publishingSpecOf(jobOf(older as J.Request), PARTS)).toEqual({
      _tag: "Refused",
      reason: "a stack layer's rebase: no ref is known at its onto",
    });
  });

  it("refuses a task that publishes nothing, and a result with no bundle", () => {
    // A fix of a stack layer is published onto its own head, as any fix.
    const layerFix = requestOf("fix", { base: "layer-1", upstream: "b".repeat(40) });
    expect(decoded(P.publishingSpecOf(jobOf(layerFix), PARTS))).toMatchObject({
      task: "fix",
      onto: null,
      upstream: null,
    });
    for (const task of ["review", "answer"] as const)
      expect(P.publishingSpecOf(jobOf(requestOf(task)), PARTS)).toEqual({
        _tag: "Refused",
        reason: `a ${task} publishes nothing`,
      });
    expect(P.publishingSpecOf(jobOf(requestOf("fix")), [part("result.json", 0, "f")])).toEqual({
      _tag: "Refused",
      reason: "the spec's parts",
    });
  });

  it("is not written for a record whose PR is not read", () => {
    const { derived: _, ...unread } = jobOf(requestOf("fix"));
    expect(() => P.publishingSpecOf(unread as R.Job, PARTS)).toThrow(
      "no spec before the PR is read",
    );
    expect(() => P.pushSpecOf(unread as R.Job, AFTER)).toThrow("no spec before the PR is read");
  });
});

describe("the Publisher's preparing spec", () => {
  it("is a rebase's replay onto the request's trunkSha, fetched from its trunk, with its update", () => {
    const rebase = requestOf("rebase", { trunk: "release/1", update: "merge" });
    const w = P.preparingSpecOf(jobOf(rebase));
    if (w._tag !== "Spec") throw new Error(w.reason);
    expect(Publisher.decodeSpec(w.text)).toEqual({
      _tag: "Decoded",
      value: {
        phase: "preparing",
        repo: "o/r",
        pr: 5,
        head: HEAD,
        onto: TRUNK_SHA,
        upstream: null,
        baseSha: null,
        update: "merge",
        refs: { head: "refs/heads/feat", onto: "refs/heads/release/1", upstream: null },
      },
    });
  });

  it("is refused for a task that is not a rebase", () => {
    for (const task of ["fix", "review", "answer"] as const)
      expect(P.preparingSpecOf(jobOf(requestOf(task))), task).toEqual({
        _tag: "Refused",
        reason: `a ${task} is not prepared`,
      });
  });

  it("is a stack layer's replay onto its restack ref, from the layer below's branch", () => {
    const layer = requestOf("rebase", {
      base: "layer-1",
      upstream: "b".repeat(40),
      baseSha: "b".repeat(40),
      ontoRef: RESTACK,
    });
    expect(decoded(P.preparingSpecOf(jobOf(layer)))).toEqual({
      phase: "preparing",
      repo: "o/r",
      pr: 5,
      head: HEAD,
      onto: TRUNK_SHA,
      upstream: "b".repeat(40),
      baseSha: "b".repeat(40),
      update: "rebase",
      refs: { head: "refs/heads/feat", onto: RESTACK, upstream: "refs/heads/layer-1" },
    });
  });

  it("of a layer whose layer below did not move names one commit by two refs, never one ref twice", () => {
    // The layer below kept: what it goes onto is the layer below as it was.
    const kept = requestOf("rebase", {
      trunkSha: "b".repeat(40),
      base: "layer-1",
      upstream: "b".repeat(40),
      baseSha: "b".repeat(40),
      ontoRef: RESTACK,
    });
    for (const w of [P.preparingSpecOf(jobOf(kept)), P.publishingSpecOf(jobOf(kept), PARTS)])
      expect(decoded(w)).toMatchObject({
        onto: "b".repeat(40),
        upstream: "b".repeat(40),
        refs: { onto: RESTACK, upstream: "refs/heads/layer-1" },
      });
    // Its own branch named as the layer below's would fetch one ref twice: not written.
    const own = { ...kept, base: "feat" } as J.Request;
    expect(P.preparingSpecOf(jobOf(own))).toEqual({
      _tag: "Refused",
      reason: "the spec fetches a ref twice",
    });
  });
});

describe("a stack layer's specs", () => {
  it("pin the layer below's branch at its baseSha, the layer's own commits starting at its upstream", () => {
    const H = "c".repeat(40);
    const F = "f".repeat(40);
    const layer = requestOf("rebase", {
      base: "layer-1",
      upstream: H,
      baseSha: F,
      ontoRef: RESTACK,
    });
    for (const w of [P.preparingSpecOf(jobOf(layer)), P.publishingSpecOf(jobOf(layer), PARTS)])
      expect(decoded(w)).toMatchObject({
        upstream: H,
        baseSha: F,
        refs: { onto: RESTACK, upstream: "refs/heads/layer-1" },
      });
    // A record stored before requests named it has no commit to pin that branch at.
    const { baseSha: _, ...older } = layer as J.Request & { baseSha: string };
    expect(P.preparingSpecOf(jobOf(older as J.Request))).toEqual({
      _tag: "Refused",
      reason: "a stack layer's rebase: no ref is known at its onto",
    });
  });
});

describe("the Publisher's push spec", () => {
  it("moves the fork's branch to the created head, leased on the head the job started for", () => {
    expect(decoded(P.pushSpecOf(jobOf(requestOf("rebase"), forkPr), AFTER))).toEqual({
      phase: "push",
      repo: "o/r",
      pr: 5,
      fork: "f/r",
      branch: "feat",
      before: HEAD,
      after: AFTER,
      ref: "refs/mergepatrol/publish/5",
    });
  });

  it("is refused for a PR not a fork's, a fork that is gone, and a head the branch already has", () => {
    expect(P.pushSpecOf(jobOf(requestOf("rebase")), AFTER)).toEqual({
      _tag: "Refused",
      reason: "not a fork's PR",
    });
    const gone = jobOf(requestOf("rebase"), forkPr);
    const d = gone.derived as J.Derived;
    expect(
      P.pushSpecOf({ ...gone, derived: { ...d, head: { ...d.head, fullName: null } } }, AFTER),
    ).toEqual({
      _tag: "Refused",
      reason: "the fork is gone",
    });
    expect(P.pushSpecOf(jobOf(requestOf("rebase"), forkPr), HEAD)).toEqual({
      _tag: "Refused",
      reason: "the spec pushes the head the branch has",
    });
  });
});
