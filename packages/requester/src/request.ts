// What the runner is asked for a queue job on one PR: the Rust's `job_spec` for a rebase and for a
// fix, as a runner's request. The runner reads the PR itself (its fork, its title and body), so
// the request names only what the queue knows: the head the job is for, what it goes onto, the
// task, and the repo's agent settings for that task.
//
// A queue job may take more than one request: a fix of a PR behind its trunk is a rebase onto the
// trunk first, and a rebase that may merge and ran out of time is asked again as a merge. Each
// request has a requester id of its own (`requesterIdOf`), so a replayed step asks for the same job
// and never starts a second. It names the queue job by what makes it unique in its repo, which the
// runner's key holds besides: its PR, its run's number and its own (the last three parts of the
// queue's id, `<repo>/<trunk>/<pr>/<run>/<job>`), and what the request is of it. It never holds
// the trunk's name, so it fits the runner's bound whatever branch git allows. A stack's job asks
// one request of each layer (`stack.ts`), as the Rust ran one job of each: its id names the
// layer's PR besides.
import { RepoConfig, type Spend } from "@mergeloop/core";
import type { SandboxJob } from "@mergeloop/queue";
import { type Front, Job } from "@mergeloop/sandbox";
import * as Schema from "effect/Schema";

/** Who asks: the queue. */
export const REQUESTER_TAG = "queue";

/** A request's size as the runner takes it: with the tag its front binds. */
export const bytesAsSent = (request: Front.Asked, tag: string): number =>
  Job.bytesOf(JSON.stringify({ ...request, requesterTag: tag }));

/** What a request is of its queue job. */
export interface Variant {
  /** A fix's rebase onto the trunk first: its PR was behind it. */
  readonly beforeFix: boolean;
  /** A rebase asked again as a merge: the first ran out of time. */
  readonly merge: boolean;
}

export const FIRST: Variant = { beforeFix: false, merge: false };

/** The queue job a requester id names: its PR, its run's number and its own, in its repo. */
export interface Named {
  readonly pr: number;
  readonly run: number;
  readonly job: number;
  readonly variant: Variant;
  /** A stack's job's: the PR of the layer the request is of. Absent for a job on one PR. */
  readonly layer?: number;
}

const SUFFIXES = ["", "~before-fix", "~merge", "~before-fix~merge"] as const;
const suffixOf = (v: Variant) => SUFFIXES[Number(v.beforeFix) + 2 * Number(v.merge)] as string;

/** The PR, run and job a queue job's id ends in, or none for one of another shape. */
export const partsOf = (id: string): Omit<Named, "variant"> | undefined => {
  const m = /\/(\d{1,15})\/(\d{1,15})\/(\d{1,15})$/.exec(id);
  return m === null ? undefined : { pr: Number(m[1]), run: Number(m[2]), job: Number(m[3]) };
};

/**
 * The requester id of `variant` of queue job `id`: `q/<pr>/<run>/<job>`, a stack layer's PR
 * (`/<layer>`), and what the request is of it: at most 82 bytes, far within the runner's
 * `TAG_MAX`.
 */
export const requesterIdOf = (id: string, variant: Variant, layer?: number): string => {
  const parts = partsOf(id);
  if (parts === undefined) throw new Error(`a queue job's id of another shape: ${id}`);
  const of = layer === undefined ? "" : `/${layer}`;
  return `q/${parts.pr}/${parts.run}/${parts.job}${of}${suffixOf(variant)}`;
};

/**
 * The key a run is counted and recorded under: its queue job's id, then its requester id, which
 * names its layer and what it is (`~before-fix`, `~merge`). One per run asked of the runner.
 */
export const runKeyOf = (queueJobId: string, requesterId: string): string =>
  `${queueJobId} ${requesterId}`;

/** A number as this requester writes one: no leading zero, at most 15 digits. */
const N = "(0|[1-9]\\d{0,14})";
const MADE = new RegExp(`^q/${N}/${N}/${N}(?:/${N})?((?:~before-fix)?(?:~merge)?)$`);

/** What a requester id names, or none for one this requester never made. */
export const fromRequesterId = (requesterId: string): Named | undefined => {
  const m = MADE.exec(requesterId);
  if (m === null) return undefined;
  const suffix = m[5] ?? "";
  return {
    pr: Number(m[1]),
    run: Number(m[2]),
    job: Number(m[3]),
    variant: { beforeFix: suffix.includes("before-fix"), merge: suffix.includes("merge") },
    ...(m[4] === undefined ? {} : { layer: Number(m[4]) }),
  };
};

/** Whether queue job `id` is the one `named` names. */
export const names = (named: Named, id: string): boolean => {
  const parts = partsOf(id);
  return (
    parts !== undefined &&
    parts.pr === named.pr &&
    parts.run === named.run &&
    parts.job === named.job
  );
};

/**
 * The attempt a run row is written under, one queue job's for all its requests: each of the
 * runner's attempts of each request is its own. Variant `v`'s attempt `n` is `4(n - 1) + v + 1`, so
 * the four requests a queue job may make never share one, and one row's key is never another's.
 */
export const rowAttempt = (variant: Variant, attempt: number): number =>
  4 * (attempt - 1) + Number(variant.beforeFix) + 2 * Number(variant.merge) + 1;

/** The largest sum of a layer's PR and its attempt's number the pairing below keeps exact. */
export const LAYER_KEY_MAX = 2 ** 27 - 1;

/**
 * The attempt a stack layer's run row is written under, in its stack's queue job: the layer's PR
 * and `rowAttempt`'s number paired one to one (Cantor's pairing), so no two layers' attempts share
 * a key, and the layer is known from its name alone. Exact, and a safe integer, while the PR and
 * the attempt's number sum to at most `LAYER_KEY_MAX` (a PR number is far below it): past it,
 * refused.
 */
export const layerRowAttempt = (layer: number, variant: Variant, attempt: number): number => {
  const k = rowAttempt(variant, attempt) - 1;
  if (layer + k > LAYER_KEY_MAX)
    throw new Error(`a layer's key past its exact range: ${layer}, ${k}`);
  return ((layer + k) * (layer + k + 1)) / 2 + k + 1;
};

/** Where the requests are made: the repo, as the runner keys it, and the dashboard's address. */
export interface Place {
  readonly installationId: number;
  readonly repoId: number;
  /** The dashboard's public URL, for the settings page a failure links to. */
  readonly publicUrl: string;
}

const decodeSettings = Schema.decodeUnknownSync(RepoConfig.RepoSettings);

/**
 * The repo's agent settings for `task`, as the Rust's `job_spec` reads them. `onPlan`: the
 * workspace's credential for the task's provider is a ChatGPT login (`Deps.onPlan`).
 */
export const settingsOf = (
  place: Place,
  job: SandboxJob,
  task: Spend.SpendTask,
  fork: boolean,
  onPlan: boolean,
): Job.Settings => {
  const settings = decodeSettings(job.settings);
  const [provider, model] = RepoConfig.agentModel(settings.agent, task);
  return {
    provider,
    model,
    effort: settings.agent.effort,
    verify: settings.verify,
    settingsUrl: settingsUrlOf(place, job, fork),
    onPlan,
  };
};

/** The workspace's settings page a failure links to. A fork PR's job gets no agent, and none. */
export const settingsUrlOf = (place: Place, job: SandboxJob, fork: boolean): string | null =>
  fork ? null : `${place.publicUrl.replace(/\/+$/, "")}/${job.repo.split("/")[0] ?? ""}/settings`;

/** The single PR a job of adapter I is on. */
export const layerOf = (job: SandboxJob) => {
  const [only] = job.layers;
  if (only === undefined || job.layers.length !== 1) throw new Error("a job on more than one PR");
  return only;
};

/**
 * The layer a fix is of, and where it starts: the PR, or a stack's layer `job.layer`, whose own
 * changes start at the layer below as it was (`job.base`), on that layer's branch: the Rust's
 * `Below` of `fix_and_publish`. A stack with a PR from a fork is never asked of: the queue ejects
 * it first.
 */
const fixedLayer = (job: Extract<SandboxJob, { readonly task: "fix" }>) => {
  if (!job.stacked) {
    const pr = layerOf(job);
    return { pr, requesterId: requesterIdOf(job.id, FIRST), base: null, upstream: null };
  }
  const pr = job.layers[job.layer];
  if (pr === undefined) throw new Error(`no layer ${job.layer} in the stack`);
  if (job.layers.some((l) => l.isCrossRepository)) throw new Error("a stack with a fork's PR");
  const below = job.layer === 0 ? undefined : job.layers[job.layer - 1];
  return {
    pr,
    requesterId: requesterIdOf(job.id, FIRST, pr.number),
    base: below === undefined ? null : below.headRefName,
    upstream: below === undefined ? null : job.base,
  };
};

/** What every request of the job names: who asks, of which PR, in what repo and trunk. */
export const asked = (place: Place, job: SandboxJob, requesterId: string, pr: number) => ({
  installationId: place.installationId,
  repoId: place.repoId,
  requesterId,
  prNumber: pr,
  publishMode: "move" as const,
  trunk: job.trunk,
  base: null,
  upstream: null,
});

/**
 * A rebase of the job's PR onto `onto`, the trunk's head as the job starts (the Rust's job fetched
 * the trunk as it ran): the agent resolves a conflict unless the job leaves conflicts, and
 * `mayMerge` lets it merge the trunk in where a replay would be long.
 */
export const rebaseRequest = (
  place: Place,
  job: SandboxJob,
  variant: Variant,
  mayMerge: boolean,
  onto: string,
  onPlan: boolean,
): Front.Asked => {
  const pr = layerOf(job);
  const resolve = variant.beforeFix || (job.task === "rebase" && job.conflicts === "resolve");
  return {
    ...asked(place, job, requesterIdOf(job.id, variant), pr.number),
    task: "rebase",
    // A fix's head is the one it was asked on, which the PR's own read may lag behind.
    expectedHead: job.task === "fix" ? job.head : pr.headRefOid,
    agent: resolve,
    trunkSha: onto,
    // A PR's: onto the trunk's branch, no restack ref, no layer below.
    ontoRef: null,
    baseSha: null,
    update: variant.merge ? "merge" : mayMerge ? "either" : "rebase",
    settings: settingsOf(place, job, "rebase", pr.isCrossRepository, onPlan),
  };
};

/** Room a fix's request leaves under the runner's bound on a request's text. */
const SLACK = 1024;

/**
 * A fix of the job's failed checks on its head, which sits on its base. Each failure as the
 * runner takes it: the first `FAILURES_MAX`, names and details cut to their bounds, and the
 * details cut further, each to one length, halved until the request fits the runner's bound on
 * its text. The Rust's spec carried them whole.
 */
export const fixRequest = (
  place: Place,
  job: Extract<SandboxJob, { readonly task: "fix" }>,
  onPlan: boolean,
): Front.Asked => {
  const failures = job.failures.slice(0, Job.FAILURES_MAX);
  const { pr, requesterId, base, upstream } = fixedLayer(job);
  const build = (details: number): Front.Asked => ({
    ...asked(place, job, requesterId, pr.number),
    // A stack layer's fix only creates its commit: every layer's branch moves together, at the
    // end of its stack's run.
    publishMode: job.stacked ? "createOnly" : "move",
    base,
    upstream,
    task: "fix",
    expectedHead: job.head,
    agent: true,
    trunkSha: job.base,
    update: "rebase",
    settings: settingsOf(place, job, "fix", pr.isCrossRepository, onPlan),
    params: {
      failures: failures.map((f) => ({
        name: Job.cut(f.name, Job.CHECK_NAME_MAX),
        details: Job.cut(f.details, details),
      })),
    },
  });
  for (let details = Job.DETAILS_MAX; ; details = Math.floor(details / 2)) {
    const request = build(details);
    if (details === 0 || bytesAsSent(request, REQUESTER_TAG) <= Job.REQUEST_MAX_BYTES - SLACK)
      return request;
  }
};
