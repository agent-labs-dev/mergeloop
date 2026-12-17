// The Publisher's spec for each phase, written from the runner's record (`@mergeloop/protocol`'s
// `Publisher`): the repo and the PR's head from GitHub's record (the derived job), what the job
// goes onto from the request, and the bundle's parts from the mailbox. Nothing serves it yet: the
// Publisher's mailbox takes it with its own slice.
//
// - Preparing: a rebase's replay onto the request's `trunkSha`, fetched from the trunk's branch,
//   with its update; the Publisher answers it `Conflict` until its pre-attempt is built.
// - Publishing: a fix's result goes onto the PR's head, naming no base; a rebase's goes onto the
//   request's `trunkSha`, fetched from the trunk's branch.
// - Push: a fork's branch moved to the head the publishing phase created, leased on the head the
//   job was started for. The machine refuses a fork's push for now; the spec is written all the
//   same.
//
// A stack layer's rebase is refused: what it goes onto is the layer below rebased, which no ref
// the request names is known to be at, and the spec fetches each commit it names by a ref at it.
import { BUNDLE_FILE, Publisher } from "@mergeloop/protocol";
import type * as Mailbox from "./mailbox.ts";
import type * as R from "./runner.ts";

export type Written =
  | { readonly _tag: "Spec"; readonly text: string }
  | { readonly _tag: "Refused"; readonly reason: string };

const derivedOf = (job: R.Job) => {
  const d = job.derived;
  if (d === undefined) throw new Error("no spec before the PR is read");
  return d;
};

/** The bundle's parts of the JobBox's run, in the order it uploaded them: as the spec lists them. */
export const bundleOf = (parts: ReadonlyArray<Mailbox.Part>): ReadonlyArray<Mailbox.Part> =>
  parts.filter((p) => p.name === BUNDLE_FILE).toSorted((a, b) => a.seq - b.seq);

/**
 * The publishing phase's spec for `job`, with the bundle among `parts`, the JobBox run's. Throws
 * for a record with no derived job: no Publisher starts before its PR is read.
 */
export const publishingSpecOf = (job: R.Job, parts: ReadonlyArray<Mailbox.Part>): Written => {
  const d = derivedOf(job);
  const r = job.request;
  if (r.task !== "fix" && r.task !== "rebase")
    return { _tag: "Refused", reason: `a ${r.task} publishes nothing` };
  const common = { phase: "publishing", repo: d.repo, pr: r.prNumber, head: r.expectedHead };
  const bundle = bundleOf(parts).map((p) => p.sha256);
  let spec: Publisher.PublishingSpec;
  if (r.task === "fix")
    spec = {
      ...common,
      phase: "publishing",
      task: "fix",
      onto: null,
      upstream: null,
      update: null,
      refs: { head: d.headRef, onto: null, upstream: null },
      parts: bundle,
    };
  else {
    if (r.base !== null)
      return { _tag: "Refused", reason: "a stack layer's rebase: no ref is known at its onto" };
    spec = {
      ...common,
      phase: "publishing",
      task: "rebase",
      onto: r.trunkSha,
      upstream: null,
      update: r.update,
      refs: { head: d.headRef, onto: `refs/heads/${r.trunk}`, upstream: null },
      parts: bundle,
    };
  }
  return checked(spec);
};

/** The preparing phase's spec for `job`, a rebase's: its replay onto what it goes onto. */
export const preparingSpecOf = (job: R.Job): Written => {
  const d = derivedOf(job);
  const r = job.request;
  if (r.task !== "rebase") return { _tag: "Refused", reason: `a ${r.task} is not prepared` };
  if (r.base !== null)
    return { _tag: "Refused", reason: "a stack layer's rebase: no ref is known at its onto" };
  return checked({
    phase: "preparing",
    repo: d.repo,
    pr: r.prNumber,
    head: r.expectedHead,
    onto: r.trunkSha,
    upstream: null,
    update: r.update,
    refs: { head: d.headRef, onto: `refs/heads/${r.trunk}`, upstream: null },
  });
};

/**
 * The push phase's spec for `job`: its fork's branch moved to `after`, the head the publishing
 * phase created. Refused for a PR that is not a fork's: its own branch is moved by the runner.
 */
export const pushSpecOf = (job: R.Job, after: string): Written => {
  const d = derivedOf(job);
  const r = job.request;
  if (!d.fork) return { _tag: "Refused", reason: "not a fork's PR" };
  const fork = d.head.fullName;
  if (fork === null) return { _tag: "Refused", reason: "the fork is gone" };
  return checked({
    phase: "push",
    repo: d.repo,
    pr: r.prNumber,
    fork,
    branch: d.head.ref,
    before: r.expectedHead,
    after,
    ref: Publisher.publishRef(r.prNumber),
  });
};

/** The spec as its text, only if the Publisher's own decoder takes it; else why not. */
const checked = (spec: Publisher.PublisherSpec): Written => {
  const text = JSON.stringify(spec);
  const d = Publisher.decodeSpec(text);
  return d._tag === "Decoded" ? { _tag: "Spec", text } : { _tag: "Refused", reason: d.reason };
};
