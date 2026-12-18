// The preparing phase's work up to its report: fetch the PR's head and the trunk through the read
// row (`refs`), each of which must then be at the commit of the spec's it is named for, exactly
// (a ref at a tag of it is not); say `fetched`, which closes the read window, before anything of
// what was fetched is read; then the replay (`replay.ts`).
//
// A ref fetched at another commit (the trunk moved since the spec was written) is `Moved`, thrown
// before `fetched`: the phase ends with no report. The runner reads a Publisher gone without its
// spec fetched as a boot that failed (`BootFailed`), which its requester runs again, with the
// trunk read anew: the kind a moved trunk is.
import { join } from "node:path";
import type { Publisher } from "@mergeloop/protocol";
import * as Git from "./git.ts";
import { cloneUrl, type Fetch, fetchRefs } from "./publishing.ts";
import { type Replayed, replay } from "./replay.ts";

/** A ref fetched at another commit than the spec's. */
export class Moved extends Error {
  constructor(
    readonly ref: string,
    readonly at: string,
    readonly wanted: string,
  ) {
    super(`${ref} was fetched at ${at}, not ${wanted}`);
  }
}

export interface World {
  /** A directory of the phase's own, for its repository. */
  readonly work: string;
  readonly fetch?: Fetch;
  /** Says `fetched`: called once the refs are checked, before anything fetched is read. */
  readonly fetched: () => Promise<void>;
}

/** The replay of `spec`'s PR onto its trunk, in a repository of its own made under `work`. */
export const prepared = async (world: World, spec: Publisher.PreparingSpec): Promise<Replayed> => {
  // A preparing spec always names its trunk's ref; the decoder refuses one that does not.
  if (spec.refs.onto === null) throw new Error("no ref for what it goes onto");
  const repo = await Git.init(join(world.work, "repo.git"));
  const wanted: ReadonlyArray<readonly [string, string]> = [
    [spec.refs.head, spec.head],
    [spec.refs.onto, spec.onto],
  ];
  await (world.fetch ?? fetchRefs)(
    repo,
    cloneUrl(spec.repo),
    wanted.map(([ref]) => ref),
  );
  for (const [ref, sha] of wanted) {
    const at = await Git.text(repo, ["rev-parse", "--verify", "--end-of-options", ref]);
    if (at !== sha) throw new Moved(ref, at, sha);
  }
  await world.fetched();
  return replay(repo, {
    head: spec.head,
    onto: spec.onto,
    upstream: spec.upstream,
    update: spec.update,
  });
};
