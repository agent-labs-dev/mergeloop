// The preparing phase's work up to its report: fetch the PR's head and the trunk through the read
// row (`refs`), each of which must then be at the commit of the spec's it is named for, as the
// publishing phase fetches; then the replay (`replay.ts`). A ref fetched at another commit (the
// trunk moved since the spec was written) ends the phase with no report: the runner's spec is the
// one thing it replays onto.
import { join } from "node:path";
import type { Publisher } from "@mergeloop/protocol";
import * as Git from "./git.ts";
import { cloneUrl, type Fetch, fetchRefs } from "./publishing.ts";
import { type Replayed, replay } from "./replay.ts";

export interface World {
  /** A directory of the phase's own, for its repository. */
  readonly work: string;
  readonly fetch?: Fetch;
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
    const at = await Git.text(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
    if (at !== sha) throw new Error(`${ref} was fetched at ${at}, not ${sha}`);
  }
  return replay(repo, {
    head: spec.head,
    onto: spec.onto,
    upstream: spec.upstream,
    update: spec.update,
  });
};
