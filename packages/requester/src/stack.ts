// A stack's rebase as the runner is asked it: the Rust's `rebase_layers` and `restack`
// (`crates/mergepatrol/src/queue.rs`), one job of each layer, bottom to top, as the Rust ran one.
// Pure: what each layer's request is, from the queue's job and how far the rebase got.
//
// Layer `i` goes onto the trunk's head, or onto layer `i - 1` as the rebase left it: rebased, or as
// it was where it was already up to date. Its own commits start at the layer below as it was on
// GitHub (`upstream`), on the layer below's own branch (`base`), which stays where it was until
// every layer moves together. What it goes onto sits on `ontoBranch`: the layer below's own branch
// where it was already up to date, or, for one a job moved, the branch the requester made at the
// commit that job created (`restackBranch`). A layer may merge its base in only while the repo's merge method allows it
// and no layer below was replayed: a merge would keep the commits that replay replaced.
//
// Each layer's job only creates its commits (`createOnly`): the layers' branches move together,
// once every layer is up to date, as the Rust's `update_branches` moves them. A fix publishes on
// its own layer (`fixRequest`), and the layers above it are rebased onto it the same way.
import type { LayerSpec, SandboxJob } from "@mergeloop/queue";
import type { Front } from "@mergeloop/sandbox";
import { asked, type Place, requesterIdOf, settingsOf, type Variant } from "./request.ts";

/** The branch a rebased stack layer waits on, until the layers' branches move: the Rust's. */
export const restackBranch = (pr: number): string => `mergeloop/restack-${pr}`;

/**
 * How far a stack's rebase got, the Rust's `RebaseProgress`: each layer's head once it is up to
 * date, bottom to top, and the indexes of the layers a job moved, and of those it moved by a merge
 * of their base.
 */
export interface StackProgress {
  readonly rebased: ReadonlyArray<string>;
  readonly moved: ReadonlyArray<number>;
  readonly merged: ReadonlyArray<number>;
}

/** A rebase from layer `from` (a restack above a fix): the layers below it as they are. */
export const startAt = (heads: ReadonlyArray<string>, from: number): StackProgress => ({
  rebased: heads.slice(0, from),
  moved: [],
  merged: [],
});

/** How the next layer came up to date: already on its base, replayed, or by a merge of its base. */
export type Came = "kept" | "replayed" | "merged";

/** The progress once the next layer is up to date at `head`, as it `came`. */
export const advance = (p: StackProgress, head: string, came: Came): StackProgress => {
  const i = p.rebased.length;
  return {
    rebased: [...p.rebased, head],
    moved: came === "kept" ? p.moved : [...p.moved, i],
    merged: came === "merged" ? [...p.merged, i] : p.merged,
  };
};

/** Whether the next layer may merge its base in: `mayMerge` by the repo, and no layer replayed. */
export const mayMergeAt = (mayMerge: boolean, p: StackProgress): boolean =>
  mayMerge && p.moved.every((i) => p.merged.includes(i));

/** The next layer of a stack's rebase: its PR and head, what it goes onto, and where it starts. */
export interface LayerAt {
  readonly index: number;
  readonly pr: LayerSpec;
  readonly head: string;
  readonly onto: string;
  /** The layer below's: its own branch, and its head as it was there. None at the bottom. */
  readonly below: { readonly branch: string; readonly upstream: string } | null;
  /** The branch that holds `onto`: none at the bottom, which goes onto the trunk. */
  readonly ontoBranch: string | null;
}

/**
 * The layer a stack's rebase goes on with, `heads` its layers' heads as the job found them and
 * `trunkSha` the trunk's: none once every layer is up to date.
 */
export const nextLayer = (
  job: SandboxJob,
  heads: ReadonlyArray<string>,
  p: StackProgress,
  trunkSha: string,
): LayerAt | undefined => {
  if (!job.stacked) throw new Error("not a stack's job");
  if (heads.length !== job.layers.length) throw new Error("a head for each layer");
  const index = p.rebased.length;
  const pr = job.layers[index];
  if (pr === undefined) return undefined;
  const head = heads[index] as string;
  const lower = job.layers[index - 1];
  if (lower === undefined)
    return { index, pr, head, onto: trunkSha, below: null, ontoBranch: null };
  return {
    index,
    pr,
    head,
    onto: p.rebased[index - 1] as string,
    below: { branch: lower.headRefName, upstream: heads[index - 1] as string },
    ontoBranch: p.moved.includes(index - 1) ? restackBranch(lower.number) : lower.headRefName,
  };
};

/**
 * Layer `at`'s rebase, as `job` asks it: the agent resolves a conflict unless the job leaves
 * conflicts (a restack and a fix's rebase first always resolve); `mayMerge` as `mayMergeAt` has it.
 * A stack with a PR from a fork is never asked of: the queue ejects it first.
 */
export const layerRebaseRequest = (
  place: Place,
  job: SandboxJob,
  at: LayerAt,
  variant: Variant,
  mayMerge: boolean,
  onPlan: boolean,
): Front.Asked => {
  if (job.layers.some((l) => l.isCrossRepository)) throw new Error("a stack with a fork's PR");
  const resolve = variant.beforeFix || job.task !== "rebase" || job.conflicts === "resolve";
  return withOntoBranch(at.ontoBranch, {
    ...asked(place, job, requesterIdOf(job.id, variant, at.pr.number), at.pr.number),
    publishMode: "createOnly",
    task: "rebase",
    expectedHead: at.head,
    agent: resolve,
    trunkSha: at.onto,
    base: at.below?.branch ?? null,
    upstream: at.below?.upstream ?? null,
    // The join gives a layer above the bottom its restack ref; until it does, that one is refused.
    ontoRef: null,
    update: variant.merge ? "merge" : mayMerge ? "either" : "rebase",
    settings: settingsOf(place, job, "rebase", false, onPlan),
  });
};

/**
 * Where a layer's `ontoBranch` joins its request: the one place. The runner's request does not
 * name it yet, and until it does, a layer above the bottom is refused there; once its type has the
 * field, a test fails until this passes it on.
 */
export const withOntoBranch = (_ontoBranch: string | null, request: Front.Asked): Front.Asked =>
  request;
