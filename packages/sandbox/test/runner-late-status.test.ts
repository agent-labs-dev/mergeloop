import { expect, it } from "@effect/vitest";
import type { Pr, Request } from "../src/job.ts";
import * as R from "../src/runner.ts";

for (const phase of ["working", "ending", "stopping"] as const) {
  it(`a pre-allocation status delivered while ${phase} cannot release a live container`, () => {
    const request: Request = {
      requesterTag: "queue",
      installationId: 7,
      repoId: 42,
      requesterId: "w1",
      prNumber: 5,
      expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
      task: "review",
      // Changed: params added, as a review now requires (R3-F5).
      params: {
        answered: [],
        sent_back: [],
        since: null,
        reviewed: null,
        depth: "standard",
        max_turns: 100,
      },
      agent: true,
      publishMode: "move",
      trunk: "main",
      trunkSha: "7".repeat(40),
      base: null,
      upstream: null,
      update: "rebase",
      settings: {
        provider: "anthropic",
        model: "claude-opus-5-5",
        effort: "medium",
        verify: [],
        settingsUrl: null,
        onPlan: false,
      },
    };
    const pr: Pr = {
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
    let job = R.step(undefined, { _tag: "Start", request, digest: "d", attempt: 1 }, 0).job;
    job = R.step(job, { _tag: "LeaseAcquired", attempt: 1 }, 0).job;
    const accepted = R.step(job, { _tag: "PrRead", pr, attempt: 1 }, 0);
    job = accepted.job;
    const start = accepted.effects.find((c) => c._tag === "StartContainer");
    if (start === undefined) throw new Error("no container start");

    // The start was dropped by an eviction. The next check truthfully observes no container.
    const tick = R.step(job, { _tag: "Alarm" }, R.TICK_MS);
    const check = tick.effects.find((c) => c._tag === "CheckContainer");
    if (check === undefined) throw new Error("no container check");
    expect(R.current(tick.job, check, R.TICK_MS)).toBe(true);
    const world = { running: false };
    const notAllocated: R.Event = {
      _tag: "ContainerStatus",
      attempt: 1,
      run: 1,
      check: check.check,
      running: world.running,
    };
    // Its answer is in flight while the start command is reissued.
    job = tick.job;
    expect(job?.phase._tag).toBe("Running");

    // Reissuing the start is explicitly allowed by current while booting.
    expect(R.current(job, start, R.TICK_MS)).toBe(true);
    world.running = true;
    job = R.step(job, { _tag: "SpecFetched", attempt: 1, run: 1 }, R.TICK_MS + 1).job;

    if (phase === "ending") {
      job = R.step(
        job,
        { _tag: "Done", attempt: 1, run: 1, result: { _tag: "Output", output: "out" } },
        R.TICK_MS + 2,
      ).job;
    } else if (phase === "stopping") {
      job = R.step(job, { _tag: "Cancel", digest: "d" }, R.TICK_MS + 2).job;
    }
    // Any queued StopContainer is lost on eviction before it runs.
    // That truthful earlier answer arrives after the spec.
    const late = R.step(job, notAllocated, R.TICK_MS + 3);
    expect(world.running).toBe(true);
    expect(late.job?.phase._tag).not.toBe("Notifying");
    expect(late.effects.some((c) => c._tag === "ReleaseLease" || c._tag === "Deliver")).toBe(false);
  });
}
