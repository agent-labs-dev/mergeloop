// What a job is: the runner's key, and the job derived from GitHub's record of the PR.
import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as J from "../src/job.ts";
import { requestOf } from "../src/testing.ts";

const request = (more: Partial<J.Request> = {}): J.Request => requestOf(more.task ?? "fix", more);

const pr = (more: Partial<J.Pr> = {}): J.Pr => ({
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
  ...more,
});

describe("the runner's key", () => {
  it.effect("is a hash of who asked, the installation, the repo and the requester's id", () =>
    Effect.gen(function* () {
      const a = yield* J.keyOf({
        requesterTag: "main",
        installationId: 1,
        repoId: 1,
        requesterId: "0",
      });
      expect(a).toMatch(/^[0-9a-f]{64}$/);
      // Two workspaces' `main/1/1/0` never meet: each part is length-prefixed.
      const b = yield* J.keyOf({
        requesterTag: "main1",
        installationId: 1,
        repoId: 1,
        requesterId: "0",
      });
      const c = yield* J.keyOf({
        requesterTag: "main",
        installationId: 11,
        repoId: 1,
        requesterId: "0",
      });
      const d = yield* J.keyOf({
        requesterTag: "main",
        installationId: 1,
        repoId: 1,
        requesterId: "0 ",
      });
      expect(new Set([a, b, c, d]).size).toBe(4);
      expect(
        yield* J.keyOf({ requesterTag: "main", installationId: 1, repoId: 1, requesterId: "0" }),
      ).toBe(a);
      // Every part is in it: a second repo of the same installation is another runner.
      const e = yield* J.keyOf({
        requesterTag: "main",
        installationId: 1,
        repoId: 2,
        requesterId: "0",
      });
      expect(e).not.toBe(a);
    }),
  );

  it.effect("frames each part as its UTF-8 length in four big-endian bytes, then its bytes", () =>
    Effect.gen(function* () {
      // Computed here, from the framing alone: long parts and multi-byte UTF-8 included.
      const framed = (parts: ReadonlyArray<string>) => {
        const hash = createHash("sha256");
        for (const p of parts) {
          const bytes = Buffer.from(p, "utf8");
          const length = Buffer.alloc(4);
          length.writeUInt32BE(bytes.length);
          hash.update(length).update(bytes);
        }
        return hash.digest("hex");
      };
      for (const who of [
        { requesterTag: "main", installationId: 1, repoId: 1, requesterId: "0" },
        {
          requesterTag: "x".repeat(300),
          installationId: 70_000,
          repoId: 123_456_789,
          requesterId: "über-ü",
        },
        { requesterTag: "", installationId: 0, repoId: 0, requesterId: "漢字".repeat(100) },
      ]) {
        const expected = framed([
          who.requesterTag,
          String(who.installationId),
          String(who.repoId),
          who.requesterId,
        ]);
        expect(yield* J.keyOf(who)).toBe(expected);
      }
    }),
  );
});

describe("the derived job", () => {
  it("comes from GitHub's PR record, not from the request", () => {
    expect(J.derive(request(), pr())).toEqual({
      _tag: "Job",
      job: {
        repo: "o/r",
        cloneUrl: "https://github.com/o/r.git",
        headRef: "refs/heads/feat",
        fork: false,
        agent: true,
        head: { repoId: 42, fullName: "o/r", ref: "feat", maintainerCanModify: true },
        title: "t",
        body: "",
      },
    });
  });

  it("refuses a record of another PR number", () => {
    expect(J.derive(request(), pr({ number: 6 }))).toEqual({ _tag: "Refused", reason: "number" });
  });

  it("refuses a rebase of a PR whose fork is gone: nothing could take its push", () => {
    const gone = pr({ headRepoId: null, headFullName: null });
    expect(J.derive(request({ task: "rebase" }), gone)).toEqual({
      _tag: "Refused",
      reason: "fork gone",
    });
  });

  it("refuses a PR of another repo, or whose head moved", () => {
    expect(J.derive(request(), pr({ baseRepoId: 43 }))).toEqual({
      _tag: "Refused",
      reason: "repo",
    });
    for (const task of ["rebase", "fix", "review", "answer"] as const)
      expect(J.derive(request({ task }), pr({ headSha: "other" })), task).toEqual({
        _tag: "Refused",
        reason: "head moved",
      });
  });

  it("grants an agent only to a PR that is not a fork, when asked; refuses a fork's agent tasks", () => {
    const fork = pr({ headRepoId: 99, headFullName: "x/r" });
    const rebase = J.derive(request({ task: "rebase", agent: true }), fork);
    expect(
      rebase._tag === "Job" && [rebase.job.fork, rebase.job.agent, rebase.job.headRef],
    ).toEqual([true, false, "refs/pull/5/head"]);
    for (const task of ["fix", "review", "answer"] as const) {
      expect(J.derive(request({ task }), fork)).toEqual({ _tag: "Refused", reason: "fork" });
      const gone = pr({ headRepoId: null, headFullName: null });
      expect(J.derive(request({ task }), gone)).toEqual({ _tag: "Refused", reason: "fork" });
    }
    const unasked = J.derive(request({ task: "rebase", agent: false }), pr());
    expect(unasked._tag === "Job" && unasked.job.agent).toBe(false);
  });
});

describe("the package", () => {
  it("exports what it holds", async () => {
    const pkg = await import("../src/index.ts");
    expect(pkg.Job.derive).toBe(J.derive);
    expect(pkg.Job.keyOf).toBe(J.keyOf);
  });
});
