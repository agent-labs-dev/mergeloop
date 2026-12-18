// What the requester's tests share: a queue job on one PR, and an attempt of it as the runner
// delivers one.
import { PrNumber, RepoConfig } from "@mergeloop/core";
import type { JobResult } from "@mergeloop/protocol";
import { defaultSettings, type SandboxJob } from "@mergeloop/queue";
import { type Front, Job, type Runner } from "@mergeloop/sandbox";
import * as Schema from "effect/Schema";
import type { Delivered } from "../src/contract.ts";
import { FIRST, type Place, REQUESTER_TAG, rebaseRequest, type Variant } from "../src/request.ts";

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

/** What a test may set of a job's context: `prHead` is the head the PR's own read shows. */
type Context = {
  fork?: boolean;
  settings?: unknown;
  trunk?: string;
  prHead?: string;
  private?: boolean;
};

const context = (o: Context = {}) => ({
  id: `R/${o.trunk ?? "main"}/1/1/0`,
  repo: "o/r",
  ...(o.private === undefined ? {} : { private: o.private }),
  trunk: o.trunk ?? "main",
  trunkSha: TRUNK_SHA,
  settings: o.settings ?? settings(),
  mergeMethod: "squash",
  mergeMethods: ["squash", "merge", "rebase"],
  number: pr(1),
  base: "main",
  stacked: false,
  layers: [
    {
      number: pr(1),
      headRefName: "feature",
      headRefOid: o.prHead ?? HEAD,
      isCrossRepository: o.fork ?? false,
    },
  ],
});

export const rebaseJob = (o: Context & { conflicts?: "resolve" | "leave" } = {}): SandboxJob => ({
  ...context(o),
  task: "rebase",
  conflicts: o.conflicts ?? "resolve",
});

export const fixJob = (
  o: Context & { failures?: ReadonlyArray<{ name: string; details: string }> } = {},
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

/** What the runner makes of `request` as the front of `tag` sends it: "Request" if it takes it. */
export const takenTag = (request: Front.Asked, tag: string = REQUESTER_TAG) =>
  Job.decodeRequest(JSON.parse(JSON.stringify({ ...request, requesterTag: tag })))._tag;

/** An attempt of `request` as the runner delivers it. */
export const delivered = (
  asked: Front.Asked,
  ending: Runner.Result,
  ran: JobResult | null = null,
  tag: string = REQUESTER_TAG,
): Delivered => {
  // The request as the runner holds it: with the tag its requester's front bound.
  const request = { ...asked, requesterTag: tag } as Job.Request;
  return deliveredOf(request, ending, ran);
};

const deliveredOf = (
  request: Job.Request,
  ending: Runner.Result,
  ran: JobResult | null,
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
  review: null,
  answer: null,
  metered: null,
});

export const rebaseOf = (
  job: SandboxJob,
  variant: Variant = FIRST,
  mayMerge = false,
  onto = TRUNK_SHA,
  onPlan = false,
) => rebaseRequest(PLACE, job, variant, mayMerge, onto, onPlan);

export const output = (head = NEW): Runner.Result => ({ _tag: "Output", output: head });
export const failure = (
  failure: Extract<Runner.Result, { _tag: "Failure" }>["failure"],
  reason: string = failure,
  agentUnavailable?: string,
): Runner.Result =>
  agentUnavailable === undefined
    ? ({ _tag: "Failure", failure, reason } as Runner.Result)
    : ({ _tag: "Failure", failure, reason, agentUnavailable } as Runner.Result);
export const unfinished = (
  type: "failed" | "over_turns" | "timed_out" | "unavailable",
  reason: string,
): JobResult => ({ outcome: { type, reason }, events: [] });
export { RepoConfig };
