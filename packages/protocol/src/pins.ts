// What a rebase's fetch must find before anything of it is read, written once for the Publisher and
// the JobBox: each ref it names pinned at the commit named for it, exactly (the ref itself, not a
// tag of it peeled), and a stack layer's `upstream`, where its own commits start, an ancestor of the
// commit the layer below's branch is pinned at (`baseSha`): the same commit, or that layer's head
// before commits added to it. Each side runs its own git; this says what they check.

/** The commits a fetch names, and the ref each is read at once fetched. */
export interface Fetched {
  readonly head: string;
  readonly onto: string | null;
  readonly upstream: string | null;
  /** The commit the layer below's branch, `refs.upstream`, is pinned at. */
  readonly baseSha: string | null;
  readonly refs: {
    readonly head: string;
    readonly onto: string | null;
    readonly upstream: string | null;
  };
}

export interface Pins {
  /** Each ref, and the commit it must be at exactly. */
  readonly at: ReadonlyArray<readonly [ref: string, sha: string]>;
  /** A layer's `upstream`, which must be an ancestor of `baseSha`; none for a PR. */
  readonly below: { readonly upstream: string; readonly baseSha: string } | null;
}

/** What `f`'s fetch must find. Throws for a ref named without its commit, or a commit without one. */
export const pinsOf = (f: Fetched): Pins => {
  const named = (what: string, ref: string | null, sha: string | null) => {
    if ((ref === null) !== (sha === null)) throw new Error(`the ${what} has no ref, or no commit`);
    return ref === null || sha === null ? [] : [[ref, sha] as const];
  };
  if ((f.upstream === null) !== (f.baseSha === null))
    throw new Error("a layer's upstream with no commit its branch is pinned at, or one without");
  return {
    at: [
      ...named("head", f.refs.head, f.head),
      ...named("onto", f.refs.onto, f.onto),
      ...named("upstream", f.refs.upstream, f.baseSha),
    ],
    below:
      f.upstream === null || f.baseSha === null
        ? null
        : { upstream: f.upstream, baseSha: f.baseSha },
  };
};

/** Why a ref fetched at another commit than the one pinned is refused. */
export const moved = (ref: string, at: string, wanted: string) =>
  `${ref} was fetched at ${at}, not ${wanted}`;

/** Why a layer's upstream not on the layer below's pinned branch is refused. */
export const notBelow = (upstream: string, baseSha: string) =>
  `${upstream} is not on the layer below's branch at ${baseSha}`;
