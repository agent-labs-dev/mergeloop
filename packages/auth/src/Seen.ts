// What GitHub said lately, so a call with a GitHub token costs none of its rate limit before its
// own: `Seen` and `Recent` of `crates/web/src/auth.rs`. Keys hold a token's SHA-256, never the
// token. Each isolate keeps its own; an entry holds for `SEEN_FOR`.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { SEEN_FOR } from "./constants.ts";

/** Entries a map keeps at most: the oldest goes first. Not in the Rust, whose maps grow for 5 minutes. */
export const SEEN_CAP = 10_000;

/** A map whose entries hold for `SEEN_FOR` from when they were put. Times are unix ms. */
export interface Recent<V> {
  readonly get: (key: string, now: number) => Option.Option<V>;
  readonly put: (key: string, value: V, now: number) => void;
  /** How many entries it holds, live or not yet swept. */
  readonly size: () => number;
}

export const recent = <V>(): Recent<V> => {
  const map = new Map<string, { readonly at: number; readonly value: V }>();
  const live = (at: number, now: number) => now - at < SEEN_FOR && now >= at;
  return {
    get: (key, now) => {
      const e = map.get(key);
      return e !== undefined && live(e.at, now) ? Option.some(e.value) : Option.none();
    },
    // A `Map` keeps insertion order, and entries go in as time grows: the oldest are at the
    // front. A put sweeps the expired off the front, up to the first live one, and at the cap
    // lets the oldest go. A clock that went back breaks the order only until those expire.
    put: (key, value, now) => {
      for (const [k, e] of map) {
        if (live(e.at, now)) break;
        map.delete(k);
      }
      map.delete(key);
      if (map.size >= SEEN_CAP) {
        const oldest = map.keys().next();
        if (oldest.done !== true) map.delete(oldest.value);
      }
      map.set(key, { at: now, value });
    },
    size: () => map.size,
  };
};

/**
 * The key of a repository in a map of what GitHub said: `owner/name` in lower case, as GitHub's
 * names ignore case. Every key built from a repository's name goes through here.
 */
export const repoKey = (repo: { readonly owner: string; readonly name: string }): string =>
  `${repo.owner}/${repo.name}`.toLowerCase();

/** The repos of a workspace that a signed-in user can read, as `owner/name`. */
export interface Readable {
  /** Their names as GitHub writes them, as the store keeps them. */
  readonly names: ReadonlyArray<string>;
  readonly lower: ReadonlySet<string>;
}

export const readable = (names: ReadonlyArray<string>): Readable => ({
  names,
  lower: new Set(names.map((n) => n.toLowerCase())),
});

/** GitHub's repo names ignore case. */
export const readableContains = (r: Readable, repo: string): boolean =>
  r.lower.has(repo.toLowerCase());

export class Seen extends Context.Service<
  Seen,
  {
    /** The tokens GitHub takes, by their hash. */
    readonly tokens: Recent<true>;
    /** The repos each token can read: `<hash> <owner/name>`. */
    readonly reads: Recent<true>;
    /** The repos of each installation each signed-in user's token reads: `<hash> <id>`. */
    readonly repos: Recent<Readable>;
    /** The App's installation on each repo: `<owner/name>`. Only an installation is kept. */
    readonly installations: Recent<number>;
    /** Whether each token's user administers a repo: `<hash> <owner/name>`. */
    readonly admins: Recent<boolean>;
    /** The repos each token's user may push to: `<hash> <owner/name>`. */
    readonly writers: Recent<true>;
  }
>()("@mergeloop/auth/Seen") {
  /** Empty maps, in this isolate's memory. */
  static readonly layerMemory: Layer.Layer<Seen> = Layer.effect(
    Seen,
    Effect.sync(() =>
      Seen.of({
        tokens: recent(),
        reads: recent(),
        repos: recent(),
        installations: recent(),
        admins: recent(),
        writers: recent(),
      }),
    ),
  );
}
