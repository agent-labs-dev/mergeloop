// What the requester's tests share: a queue job on one PR, and an attempt of it as the runner
// delivers one.
import { PrNumber, RepoConfig } from "@mergeloop/core";
import { defaultSettings, type SandboxJob } from "@mergeloop/queue";
import type { Job } from "@mergeloop/sandbox";
import * as Schema from "effect/Schema";
import type { Delivered, Ending, Ran } from "../src/contract.ts";
import { FIRST, type Place, rebaseRequest, type Variant } from "../src/request.ts";

export const PLACE: Place = { installationId: 7, repoId: 70, publicUrl: "https://mergeloop.test/" };

export const HEAD = "a".repeat(40);
export const TRUNK_SHA = "b".repeat(40);
export const BASE = "c".repeat(40);
export const NEW = "d".repeat(40);

const pr = Schema.decodeSync(PrNumber);
const encodeSettings = Schema.encodeSync(RepoConfig.RepoSettings);

/** The repo's settings, with `agent` over the defaults. */
export const settings = (agent: Partial<RepoConfig.AgentSettings> = {}) => {
  const s = defaultSettings();
  return encodeSettings({ ...s, agent: { ...s.agent, ...agent }, verify: ["pnpm test"] });
};

const context = (o: { fork?: boolean; settings?: unknown } = {}) => ({
  id: "R/main/1/1/0",
  repo: "o/r",
  trunk: "main",
  trunkSha: TRUNK_SHA,
  settings: o.settings ?? settings(),
  mergeMethod: "squash",
  mergeMethods: ["squash", "merge", "rebase"],
  number: pr(1),
  base: "main",
  stacked: false,
  layers: [
    { number: pr(1), headRefName: "feature", headRefOid: HEAD, isCrossRepository: o.fork ?? false },
  ],
});

export const rebaseJob = (
  o: { conflicts?: "resolve" | "leave"; fork?: boolean; settings?: unknown } = {},
): SandboxJob => ({ ...context(o), task: "rebase", conflicts: o.conflicts ?? "resolve" });

export const fixJob = (
  o: { failures?: ReadonlyArray<{ name: string; details: string }>; settings?: unknown } = {},
): Extract<SandboxJob, { task: "fix" }> => ({
  ...context(o),
  task: "fix",
  layer: 0,
  head: HEAD,
  base: BASE,
  failures: o.failures ?? [{ name: "ci", details: "1 failed" }],
});

export const recheckJob = (): SandboxJob => ({
  ...context(),
  task: "recheck",
  layer: 0,
  head: HEAD,
});

/** An attempt of `request` as the runner delivers it. */
export const delivered = (
  request: Job.Request,
  ending: Ending,
  ran: Ran | null = null,
): Delivered => ({
  who: {
    requesterTag: request.requesterTag,
    installationId: request.installationId,
    repoId: request.repoId,
    requesterId: request.requesterId,
  },
  attempt: 1,
  request,
  digest: "e".repeat(64),
  ran,
  ending,
  metered: null,
});

export const rebaseOf = (
  job: SandboxJob,
  variant: Variant = FIRST,
  mayMerge = false,
  onto = TRUNK_SHA,
) => rebaseRequest(PLACE, job, variant, mayMerge, onto);

export const output = (head = NEW): Ending => ({ _tag: "Output", output: head });
export const failure = (
  failure: Extract<Ending, { _tag: "Failure" }>["failure"],
  reason: string = failure,
  agentUnavailable: string | null = null,
): Ending => ({ _tag: "Failure", failure, reason, agentUnavailable });
export const unfinished = (
  kind: "failed" | "over_turns" | "timed_out" | "unavailable",
  reason: string,
): Ran => ({ outcome: { kind, reason }, events: [] });
export { RepoConfig };
