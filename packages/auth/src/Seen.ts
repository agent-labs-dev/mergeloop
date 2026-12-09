// What GitHub said lately, so a call with a GitHub token costs none of its rate limit before its
// own: `Seen` and `Recent` of `crates/web/src/auth.rs`. Keys hold a token's SHA-256, never the
// token. Each isolate keeps its own; an entry holds for `SEEN_FOR`.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { SEEN_FOR } from "./constants.ts";

/** Entries a map keeps at most: the oldest goes first. Not in the Rust, whose maps grow for 5 minutes. */
export const SEEN_CAP = 10_000;

/**
 * A map of what GitHub said, each entry live for `SEEN_FOR` from when it was put.
 *
 * It stamps its own entries from the clock, never below the last stamp it gave: the order
 * entries go in is the order of their stamps, so the expired are always a prefix and a put sweeps
 * exactly them off the front. A put of a key already there moves it to the back with a new stamp.
 * A get writes nothing, so no hit extends a life: an entry lives from when GitHub last said so.
 * Differs on purpose from the Rust, whose callers re-put on a hit, and whose maps have no cap.
 */
export interface Recent<V> {
  readonly cap: number;
  /** The value of `key`, if its entry is live now. */
  readonly get: (key: string) => Effect.Effect<Option.Option<V>>;
  /** Keeps `value` under `key`, stamped now. */
  readonly put: (key: string, value: V) => Effect.Effect<void>;
  /** How many entries it holds, live or not yet swept. */
  readonly size: () => number;
  /** Its entries, oldest first, with their stamps: for tests, and changes nothing. */
  readonly entries: () => ReadonlyArray<{ readonly key: string; readonly at: number }>;
}

export const recent = <V>(cap: number = SEEN_CAP): Recent<V> => {
  const map = new Map<string, { readonly at: number; readonly value: V }>();
  let last = Number.NEGATIVE_INFINITY;
  // Live while younger than `SEEN_FOR`; an entry stamped after now, as after the clock went
  // back, is not known to be young.
  const live = (at: number, now: number) => now - at < SEEN_FOR && now >= at;
  return {
    cap,
    get: (key) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const e = map.get(key);
        return e !== undefined && live(e.at, now) ? Option.some(e.value) : Option.none();
      }),
    put: (key, value) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        // Expired is `now - at >= SEEN_FOR`, monotone in `at`: with stamps in order, a prefix.
        for (const [k, e] of map) {
          if (now - e.at < SEEN_FOR) break;
          map.delete(k);
        }
        map.delete(key);
        if (map.size >= cap) {
          const oldest = map.keys().next();
          if (oldest.done !== true) map.delete(oldest.value);
        }
        const at = Math.max(now, last);
        last = at;
        map.set(key, { at, value });
      }),
    size: () => map.size,
    entries: () => Array.from(map, ([key, e]) => ({ key, at: e.at })),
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
    readonly admins: Recent<true>;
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
