// What GitHub said lately, so a call with a GitHub token costs none of its rate limit before its
// own: `Seen` and `Recent` of `crates/web/src/auth.rs`. Keys hold a token's SHA-256, never the
// token. Each isolate keeps its own; an entry holds for `SEEN_FOR`.

import type { RepoName } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { NOT_INSTALLED_FOR, SEEN_FOR } from "./constants.ts";
import { fullNameKey } from "./names.ts";

/** Entries a map keeps at most: the oldest goes first. Not in the Rust, whose maps grow for 5 minutes. */
export const SEEN_CAP = 10_000;

/**
 * A map of what GitHub said, each entry live for `SEEN_FOR` from when it was put.
 *
 * It stamps its own entries from the clock. Each get and put reads the clock; one that reads a
 * time earlier than the last it read forgets everything, since nothing it knew can be dated any
 * more: a cache may always forget. So stamps only grow, the order entries go in is the order of
 * their stamps, the expired are always a prefix, and a put sweeps exactly them off the front. A
 * put of a key already there moves it to the back. No hit extends a life: an entry lives from
 * when GitHub last said so. Differs on purpose from the Rust, whose callers re-put on a hit, and
 * whose maps have no cap.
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

export const recent = <V>(
  cap: number = SEEN_CAP,
  /** Counts the entries a put's sweep visits: for tests. */
  probe?: { visited: number },
  /** How long an entry lives. */
  life: number = SEEN_FOR,
): Recent<V> => {
  const map = new Map<string, { readonly at: number; readonly value: V }>();
  let last = Number.NEGATIVE_INFINITY;
  // Live while younger than `life`, and never stamped after now.
  const live = (at: number, now: number) => now - at < life && now >= at;
  /** Now; if the clock went back since it was last read, nothing known is kept. */
  const observe = Effect.map(Clock.currentTimeMillis, (now) => {
    if (now < last) map.clear();
    last = now;
    return now;
  });
  return {
    cap,
    get: (key) =>
      Effect.map(observe, (now) => {
        const e = map.get(key);
        return e !== undefined && live(e.at, now) ? Option.some(e.value) : Option.none();
      }),
    put: (key, value) =>
      Effect.map(observe, (now) => {
        // Expired is `now - at >= life`, monotone in `at`: with stamps in order, a prefix.
        for (const [k, e] of map) {
          if (probe !== undefined) probe.visited++;
          if (now - e.at < life) break;
          map.delete(k);
        }
        map.delete(key);
        if (map.size >= cap) {
          const oldest = map.keys().next();
          if (oldest.done !== true) map.delete(oldest.value);
        }
        map.set(key, { at: now, value });
      }),
    size: () => map.size,
    entries: () => Array.from(map, ([key, e]) => ({ key, at: e.at })),
  };
};

/** The repos of a workspace that a signed-in user can read, as `owner/name`. */
export interface Readable {
  /** Their names as GitHub writes them, as the store keeps them. */
  readonly names: ReadonlyArray<string>;
  /** Their keys, by `fullNameKey`: a name GitHub could not have has none, and matches nothing. */
  readonly keys: ReadonlySet<string>;
  /** Each one's id as GitHub listed it, by its key: one listed without an id has none. */
  readonly ids: ReadonlyMap<string, number>;
}

/** A repo as GitHub lists it to the user: its name, and its id when the listing gives one. */
export interface Listed {
  readonly name: string;
  readonly repoId?: number | undefined;
}

export const readable = (repos: ReadonlyArray<Listed | string>): Readable => {
  const listed = repos.map((r): Listed => (typeof r === "string" ? { name: r } : r));
  const ids = new Map<string, number>();
  for (const r of listed) {
    const key = fullNameKey(r.name);
    if (Option.isSome(key) && r.repoId !== undefined) ids.set(key.value, r.repoId);
  }
  return {
    names: listed.map((r) => r.name),
    keys: new Set(listed.flatMap((r) => Option.toArray(fullNameKey(r.name)))),
    ids,
  };
};

/** The id GitHub listed for `fullName`, whatever its ASCII case. */
export const readableId = (r: Readable, fullName: string): Option.Option<number> =>
  Option.flatMap(fullNameKey(fullName), (key) => Option.fromNullishOr(r.ids.get(key)));

/** Whether the repo of `key`, a `repoKey`, is among them. */
export const readableContains = (r: Readable, key: string): boolean => r.keys.has(key);

export class Seen extends Context.Service<
  Seen,
  {
    /** The tokens GitHub takes, by their hash. */
    readonly tokens: Recent<true>;
    /**
     * The repo GitHub names to each token at each name asked, its id and its name today:
     * `<hash> <owner/name>`. The one thing kept under a name: all else of a repo is kept by id.
     */
    readonly reads: Recent<{ readonly repoId: number; readonly name: RepoName }>;
    /** The repos of each installation each signed-in user's token reads: `<hash> <id>`. */
    readonly repos: Recent<Readable>;
    /** The App's installation on each repo, by GitHub's id of it. */
    readonly installations: Recent<number>;
    /** The repos the App is not installed on, by id, each for `NOT_INSTALLED_FOR`. */
    readonly uninstalled: Recent<true>;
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
        uninstalled: recent(SEEN_CAP, undefined, NOT_INSTALLED_FOR),
        admins: recent(),
        writers: recent(),
      }),
    ),
  );
}
