// What the runner is asked for a queue job on one PR, as the Rust's `job_spec` fills its spec for a
// rebase and for a fix; and the requester ids that keep a replayed step on one job.
import { describe, expect, it } from "@effect/vitest";
import { Job } from "@mergeloop/sandbox";
import {
  FIRST,
  fixRequest,
  fromRequesterId,
  REQUESTER_TAG,
  requesterIdOf,
} from "../src/request.ts";
import { BASE, fixJob, HEAD, PLACE, rebaseJob, rebaseOf, settings, TRUNK_SHA } from "./support.ts";

describe("a rebase's request", () => {
  it("names the PR's head, the trunk's head it goes onto, and the repo's agent for rebasing", () => {
    const request = rebaseOf(rebaseJob());
    expect(request).toEqual({
      requesterTag: REQUESTER_TAG,
      installationId: 7,
      repoId: 70,
      requesterId: "R/main/1/1/0",
      prNumber: 1,
      expectedHead: HEAD,
      agent: true,
      publishMode: "move",
      trunk: "main",
      trunkSha: TRUNK_SHA,
      base: null,
      upstream: null,
      update: "rebase",
      settings: {
        provider: "anthropic",
        model: request.settings.model,
        effort: request.settings.effort,
        verify: ["pnpm test"],
        settingsUrl: "https://mergeloop.test/o/settings",
      },
      task: "rebase",
    });
  });

  it("is one the runner takes", () => {
    for (const r of [rebaseOf(rebaseJob()), fixRequest(PLACE, fixJob())])
      expect(Job.decodeRequest(JSON.parse(JSON.stringify(r)))._tag).toBe("Request");
  });

  it("goes onto the trunk's head as the job starts, not as the run first read it", () => {
    expect(rebaseOf(rebaseJob(), FIRST, false, "f".repeat(40)).trunkSha).toBe("f".repeat(40));
  });

  it("asks for no agent when the job leaves a conflict for off the lane", () => {
    expect(rebaseOf(rebaseJob({ conflicts: "leave" })).agent).toBe(false);
  });

  it("may merge the trunk in where the repo's method allows, and is a merge when asked again", () => {
    expect(rebaseOf(rebaseJob(), FIRST, true).update).toBe("either");
    expect(rebaseOf(rebaseJob(), { beforeFix: false, merge: true }, true).update).toBe("merge");
  });

  it("before a fix resolves a conflict, under an id of its own", () => {
    const request = rebaseOf(fixJob(), { beforeFix: true, merge: false });
    expect([request.task, request.agent, request.requesterId]).toEqual([
      "rebase",
      true,
      "R/main/1/1/0~before-fix",
    ]);
  });

  it("of a fork's PR names no settings page", () => {
    expect(rebaseOf(rebaseJob({ fork: true })).settings.settingsUrl).toBeNull();
  });

  it("names the model the repo gives rebasing, over the default", () => {
    const s = settings({ model: "default-model" }) as { agent: Record<string, unknown> };
    const own = {
      ...s,
      agent: { ...s.agent, overrides: { rebase: { provider: "openai", model: "gpt-x" } } },
    };
    const request = rebaseOf(rebaseJob({ settings: own }));
    expect([request.settings.provider, request.settings.model]).toEqual(["openai", "gpt-x"]);
    const fix = fixRequest(PLACE, fixJob({ settings: own }));
    expect(fix.settings.model).toBe("default-model");
  });
});

describe("a fix's request", () => {
  it("names the head with the failures, on its base", () => {
    const request = fixRequest(PLACE, fixJob());
    expect(request).toMatchObject({
      task: "fix",
      expectedHead: HEAD,
      trunkSha: BASE,
      agent: true,
      update: "rebase",
      params: { failures: [{ name: "ci", details: "1 failed" }] },
    });
  });

  it("holds its failures to the runner's bounds", () => {
    const many = Array.from({ length: Job.FAILURES_MAX + 3 }, (_, i) => ({
      name: `check ${i}`.padEnd(Job.CHECK_NAME_MAX + 10, "n"),
      details: "d".repeat(Job.DETAILS_MAX + 10),
    }));
    const request = fixRequest(PLACE, fixJob({ failures: many }));
    const failures = request.task === "fix" ? request.params.failures : [];
    expect(failures).toHaveLength(Job.FAILURES_MAX);
    expect(failures.every((f) => f.name.length === Job.CHECK_NAME_MAX)).toBe(true);
    // Unlike the Rust's spec, which carried them whole: cut to fit the runner's bound on a request.
    const cut = failures[0]?.details.length ?? 0;
    expect(cut).toBeGreaterThan(1024);
    expect(failures.every((f) => f.details.length === cut)).toBe(true);
    expect(Job.decodeRequest(JSON.parse(JSON.stringify(request)))._tag).toBe("Request");
    // One failure keeps its details whole, to their own bound.
    const one = fixRequest(PLACE, fixJob({ failures: many.slice(0, 1) }));
    expect(one.task === "fix" && one.params.failures[0]?.details.length).toBe(Job.DETAILS_MAX);
  });
});

describe("a requester id", () => {
  it("names its queue job and what the request is of it, and reads back", () => {
    for (const variant of [
      FIRST,
      { beforeFix: true, merge: false },
      { beforeFix: false, merge: true },
      { beforeFix: true, merge: true },
    ]) {
      const id = requesterIdOf("R/main/1/1/0", variant);
      expect(fromRequesterId(id)).toEqual({ id: "R/main/1/1/0", variant });
    }
  });

  it("this requester never made reads as none", () => {
    for (const id of ["", "~merge", "a~other", "a~merge~merge"])
      expect(fromRequesterId(id), id).toBeUndefined();
  });
});
