import { expect, it } from "@effect/vitest";
import type { Request } from "../src/job.ts";
import * as R from "../src/runner.ts";
import * as Slots from "../src/slots.ts";

it("releases an acquired lease when an earlier capacity refusal arrives first", () => {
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
  const started = R.step(undefined, { _tag: "Start", request, digest: "d", attempt: 1 }, 0);
  const command = started.effects.find((c) => c._tag === "AcquireLease");
  if (command?._tag !== "AcquireLease") throw new Error("no acquire");
  const acquire = { key: "this-job", installationId: 7, attempt: 1, acceptedAt: 0 };
  const other = Slots.leaseOf({ ...acquire, key: "other-job" });
  const leases = new Map([[other.key, other]]);
  const seen: Slots.Seens = new Map();
  const limits = { perInstallation: 1, total: 1 };

  // The first call sees capacity; its truthful response is delayed in transit.
  expect(Slots.acquire(leases, seen, acquire, 1, limits)._tag).toBe("AtCapacity");
  // The other job finishes, and the still-current command is replayed before that response.
  leases.delete(other.key);
  expect(R.current(started.job, command, 0)).toBe(true);
  const replay = Slots.acquire(leases, seen, acquire, 2, limits);
  if (replay._tag !== "Acquired") throw new Error("replay did not acquire");
  leases.set(acquire.key, replay.lease);

  // The older refusal beats the successful call's answer back to the runner.
  const refused = R.step(started.job, { _tag: "AtCapacity", attempt: 1 }, 3);
  expect(refused.job).toBeUndefined();
  const late = R.step(refused.job, { _tag: "LeaseAcquired", attempt: 1 }, 4);
  for (const c of [...refused.effects, ...late.effects]) {
    if (c._tag === "ReleaseLease" && c.attempt === acquire.attempt) leases.delete(acquire.key);
  }
  // No container was started: a job refused for capacity holds no slot.
  expect(leases.has(acquire.key)).toBe(false);
});
