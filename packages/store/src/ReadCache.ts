// What the queue last read of the repo from GitHub, and what changed there since: the queue reads
// GitHub again only for that. Ported from `crates/store/src/github.rs`.
//
// Each read keeps the `changes` count it began at; a webhook's mark bumps the count. A read saved
// after a mark it began before is stale, as its count is behind. In Postgres, row locks ordered a
// prefix mark against a key's first read; here the repo's object runs one at a time.
//
// Unlike the Rust, the counters never go back: the repo's row lives as long as the database,
// pruning clears its reads but keeps its count, and a PR or value row made after a prune starts
// above every counter pruned (`gh_repo.pruned_below`). In Postgres a prune deleted the repo's
// row, and a read in flight could then save a count that a recreated row reached again: stale
// data read as fresh. Marks count from the start, as the database is that of a repo the queue runs.
import { type PrNumber, RepoConfig } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { fits, naturals, noNul, option, parseJson, stringify } from "./internal.ts";
import { StoreError, wrap } from "./StoreError.ts";

/** What changed on GitHub, for the queue to read again. */
export type Change =
  /** The repo itself: its default branch, its labels. */
  | { readonly kind: "repo" }
  | { readonly kind: "pr"; readonly number: PrNumber }
  /** One of the other reads, by key. */
  | { readonly kind: "value"; readonly key: string }
  /** Every other read whose key starts so. `""` for all of them. */
  | { readonly kind: "values_under"; readonly prefix: string };

/**
 * The prefix of a branch's rules read: its required checks, strictness and merge methods.
 * Ruleset and branch-protection webhooks clear every key under it.
 */
export const BRANCH_RULES = "rules:";

export interface Read<T> {
  /** The repo's `changes` when the read began. */
  readonly changes: number;
  /** Milliseconds ago. */
  readonly age: number;
  readonly value: T;
}

/** Whether nothing changed since, and it is younger than `maxAge` milliseconds. */
export const fresh = <T>(read: Read<T>, changes: number, maxAge: number): boolean =>
  read.changes === changes && read.age < maxAge;

/** A repo's reads. Each counts the changes it saw: a newer count means it is stale. */
export interface RepoReads {
  /** Changes to the repo itself: its default branch, its labels. */
  readonly changes: number;
  /** How long ago, in milliseconds, the repo last changed. `None`: never. */
  readonly changed: Option.Option<number>;
  readonly config: Option.Option<Read<RepoConfig.ConfigText>>;
  /** The labels it was read for, and the repository, without its PRs. */
  readonly repository: Option.Option<Read<readonly [labels: unknown, repository: unknown]>>;
  /** The queued PRs, and those changed since they were read, by number. */
  readonly prs: ReadonlyArray<PrRead>;
}

export const emptyRepoReads: RepoReads = {
  changes: 0,
  changed: Option.none(),
  config: Option.none(),
  repository: Option.none(),
  prs: [],
};

export interface PrRead {
  readonly number: PrNumber;
  readonly changes: number;
  readonly changed: Option.Option<number>;
  /** `changes` when `node` was read. */
  readonly read: number;
  /** `None`: never read. */
  readonly node: Option.Option<unknown>;
}

export const prFresh = (pr: PrRead): boolean => Option.isSome(pr.node) && pr.read === pr.changes;

/** One of the repo's other reads. */
export interface ValueRead {
  readonly changes: number;
  readonly changed: Option.Option<number>;
  /** `changes` when `value` was read, how long ago, and the value. `None`: never read. */
  readonly read: Option.Option<Read<unknown>>;
}

/**
 * A PR read, at the `changes` it began at. `None` for a PR that is not queued: it goes, unless
 * it changed since.
 */
export interface PrWrite {
  readonly number: PrNumber;
  readonly changes: number;
  readonly node: Option.Option<unknown>;
}

type RepoRow = {
  changes: number;
  changed_at: number | null;
  config_read: number | null;
  config_read_at: number | null;
  config: string | null;
  config_path: string | null;
  repository_read: number | null;
  repository_read_at: number | null;
  labels: string | null;
  repository: string | null;
};

/** Milliseconds from `at` to `now`, never below zero, as Rust's `since`. */
const since = (now: number, at: number | null): Option.Option<number> =>
  at === null ? Option.none() : Option.some(Math.max(now - at, 0));

/**
 * The config file a row read. A file read before the path was kept was at the legacy path, the
 * only one then.
 */
const configText = (row: Pick<RepoRow, "config" | "config_path">): RepoConfig.ConfigText => {
  const text = option(row.config);
  const at: RepoConfig.ConfigPath =
    row.config_path !== null
      ? Option.getOrElse(RepoConfig.configPathOf(row.config_path), () => "current" as const)
      : Option.isSome(text)
        ? "legacy"
        : "current";
  return { at, text };
};

export class ReadCache extends Context.Service<
  ReadCache,
  {
    /** Something changed on GitHub. Of the other reads, a key not read yet keeps when. */
    readonly githubChanged: (change: Change, now: number) => Effect.Effect<void, StoreError>;
    readonly githubReads: (now: number) => Effect.Effect<RepoReads, StoreError>;
    /** The config file as the queue last read it: `None` never read. */
    readonly configRead: Effect.Effect<Option.Option<RepoConfig.ConfigText>, StoreError>;
    readonly saveConfigRead: (
      changes: number,
      config: RepoConfig.ConfigText,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    readonly saveRepositoryRead: (
      changes: number,
      labels: unknown,
      repository: unknown,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    readonly savePrReads: (prs: ReadonlyArray<PrWrite>) => Effect.Effect<void, StoreError>;
    /** Starts keeping track of the key's changes, if it did not yet. */
    readonly githubValue: (key: string, now: number) => Effect.Effect<ValueRead, StoreError>;
    readonly saveGithubValue: (
      key: string,
      changes: number,
      value: unknown,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Clears the reads the queue has not made for `age` milliseconds or more, as of a repo turned
     * off or a commit long merged: how many. The counters stay.
     */
    readonly pruneGithubReads: (age: number, now: number) => Effect.Effect<number, StoreError>;
  }
>()("@mergeloop/store/ReadCache") {
  static readonly layer = Layer.effect(
    ReadCache,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      /** Where a row made now starts its count: above every counter a prune took. */
      const start = sql.literal("(SELECT pruned_below FROM gh_repo)");

      const githubChanged = (
        change: Change,
        now: number,
      ): Effect.Effect<unknown, SqlError | StoreError> => {
        switch (change.kind) {
          case "repo":
            return sql`UPDATE gh_repo SET changes = changes + 1, changed_at = ${now}`;
          case "pr":
            return sql`INSERT INTO gh_prs (number, changes, changed_at)
              VALUES (${change.number}, ${start} + 1, ${now})
              ON CONFLICT (number) DO UPDATE SET changes = gh_prs.changes + 1, changed_at = ${now}`;
          // A key not read yet keeps when it changed: a first read soon after is not kept.
          case "value":
            return Effect.andThen(
              noNul("key", change.key),
              sql`INSERT INTO gh_values (key, changes, changed_at)
                VALUES (${change.key}, ${start} + 1, ${now})
                ON CONFLICT (key) DO UPDATE SET changes = gh_values.changes + 1, changed_at = ${now}`,
            );
          case "values_under":
            return Effect.andThen(
              noNul("prefix", change.prefix),
              sql.withTransaction(
                Effect.all([
                  sql`UPDATE gh_values SET changes = changes + 1, changed_at = ${now}
                    WHERE substr(key, 1, length(${change.prefix})) = ${change.prefix}`,
                  sql`INSERT INTO gh_value_prefixes (prefix, changed_at)
                    VALUES (${change.prefix}, ${now})
                    ON CONFLICT (prefix) DO UPDATE SET changed_at = ${now}`,
                ]),
              ),
            );
        }
      };

      /** Raises `pruned_below` over the counters of rows a prune deleted. */
      const prunedTo = (counters: ReadonlyArray<{ changes: number }>) =>
        counters.length === 0
          ? Effect.void
          : sql`UPDATE gh_repo SET pruned_below = max(pruned_below,
              ${Math.max(...counters.map((c) => c.changes)) + 1})`;

      return ReadCache.of({
        githubChanged: (change, now) =>
          naturals({ now }).pipe(
            Effect.andThen(Effect.suspend(() => githubChanged(change, now))),
            Effect.asVoid,
            wrap("mark a GitHub change"),
          ),

        githubReads: (now) =>
          naturals({ now }).pipe(
            Effect.andThen(
              sql.withTransaction(
                Effect.gen(function* () {
                  const [row] = yield* sql<RepoRow>`SELECT changes, changed_at, config_read,
                      config_read_at, config, config_path, repository_read, repository_read_at,
                      labels, repository
                    FROM gh_repo`;
                  if (row === undefined) {
                    return yield* new StoreError({ message: "gh_repo has no row: migrate first" });
                  }
                  const age = (at: number | null) => Option.getOrElse(since(now, at), () => 0);
                  const config = Option.map(option(row.config_read), (changes) => ({
                    changes,
                    age: age(row.config_read_at),
                    value: configText(row),
                  }));
                  let repository: RepoReads["repository"] = Option.none();
                  if (row.repository_read !== null) {
                    const labels = yield* parseJson(row.labels ?? "null", "labels");
                    const repo = yield* parseJson(row.repository ?? "null", "repository");
                    repository = Option.some({
                      changes: row.repository_read,
                      age: age(row.repository_read_at),
                      value: [labels, repo] as const,
                    });
                  }
                  const rows = yield* sql<{
                    number: number;
                    changes: number;
                    read: number;
                    node: string | null;
                    changed_at: number | null;
                  }>`SELECT number, changes, read, node, changed_at FROM gh_prs ORDER BY number`;
                  const prs = yield* Effect.forEach(rows, (r) =>
                    Effect.map(
                      r.node === null
                        ? Effect.succeed(Option.none())
                        : Effect.map(parseJson(r.node, "PR node"), Option.some),
                      (node): PrRead => ({
                        number: r.number,
                        changes: r.changes,
                        changed: since(now, r.changed_at),
                        read: r.read,
                        node,
                      }),
                    ),
                  );
                  return {
                    changes: row.changes,
                    changed: since(now, row.changed_at),
                    config,
                    repository,
                    prs,
                  } satisfies RepoReads;
                }),
              ),
            ),
            wrap("read GitHub reads"),
          ),

        configRead: sql<Pick<RepoRow, "config" | "config_path">>`SELECT config, config_path
          FROM gh_repo WHERE config_read IS NOT NULL`.pipe(
          Effect.map((rows) => Option.map(option(rows[0]), configText)),
          wrap("read the config read"),
        ),

        saveConfigRead: (changes, config, now) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                yield* naturals({ changes, now });
                const text = Option.getOrNull(config.text);
                const [kept] = yield* sql<{ bytes: number }>`SELECT
                    coalesce(length(CAST(labels AS BLOB)), 0)
                    + coalesce(length(CAST(repository AS BLOB)), 0) AS bytes
                  FROM gh_repo`;
                yield* fits("gh_repo", [text, kept?.bytes ?? 0]);
                yield* sql`UPDATE gh_repo SET config_read = ${changes}, config_read_at = ${now},
                    config = ${text}, config_path = ${RepoConfig.configPathPath(config.at)}`;
              }),
            )
            .pipe(wrap("save the config read")),

        saveRepositoryRead: (changes, labels, repository, now) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                yield* naturals({ changes, now });
                const labelsJson = yield* stringify(labels, "labels");
                const repositoryJson = yield* stringify(repository, "repository");
                const [kept] = yield* sql<{ bytes: number }>`SELECT
                    coalesce(length(CAST(config AS BLOB)), 0) AS bytes FROM gh_repo`;
                yield* fits("gh_repo", [labelsJson, repositoryJson, kept?.bytes ?? 0]);
                yield* sql`UPDATE gh_repo SET repository_read = ${changes},
                    repository_read_at = ${now}, labels = ${labelsJson},
                    repository = ${repositoryJson}`;
              }),
            )
            .pipe(wrap("save the repository read")),

        savePrReads: (prs) =>
          sql
            .withTransaction(
              Effect.forEach(
                prs,
                (pr) =>
                  Effect.gen(function* () {
                    yield* naturals({ number: pr.number, changes: pr.changes });
                    if (Option.isNone(pr.node)) {
                      yield* sql`DELETE FROM gh_prs
                        WHERE number = ${pr.number} AND changes = ${pr.changes}`;
                      return;
                    }
                    const node = yield* stringify(pr.node.value, "PR node");
                    yield* fits("gh_prs", [node]);
                    // A PR new to the table starts at the count its read began at, and never
                    // below a pruned one: a read that began before a prune is stale.
                    yield* sql`INSERT INTO gh_prs (number, changes, read, node)
                      VALUES (${pr.number}, max(${pr.changes}, ${start}), ${pr.changes}, ${node})
                      ON CONFLICT (number) DO UPDATE SET read = excluded.read, node = excluded.node`;
                  }),
                { discard: true },
              ),
            )
            .pipe(wrap("save PR reads")),

        githubValue: (key, now) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                yield* naturals({ now });
                yield* noNul("key", key);
                yield* sql`INSERT INTO gh_values (key, changes, changed_at)
                  VALUES (${key}, ${start}, (SELECT max(changed_at) FROM gh_value_prefixes
                    WHERE substr(${key}, 1, length(prefix)) = prefix))
                  ON CONFLICT DO NOTHING`;
                const [row] = yield* sql<{
                  changes: number;
                  changed_at: number | null;
                  read: number | null;
                  read_at: number | null;
                  value: string | null;
                }>`SELECT changes, changed_at, read, read_at, value FROM gh_values WHERE key = ${key}`;
                if (row === undefined) {
                  return yield* new StoreError({ message: "the key's row is gone" });
                }
                let read: ValueRead["read"] = Option.none();
                if (row.read !== null && row.value !== null) {
                  read = Option.some({
                    changes: row.read,
                    age: Option.getOrElse(since(now, row.read_at), () => 0),
                    value: yield* parseJson(row.value, "value"),
                  });
                }
                return { changes: row.changes, changed: since(now, row.changed_at), read };
              }),
            )
            .pipe(wrap("read a GitHub value")),

        saveGithubValue: (key, changes, value, now) =>
          Effect.gen(function* () {
            yield* naturals({ changes, now });
            yield* noNul("key", key);
            const json = yield* stringify(value, "value");
            yield* fits("gh_values", [json]);
            yield* sql`UPDATE gh_values SET read = ${changes}, read_at = ${now}, value = ${json}
              WHERE key = ${key}`;
          }).pipe(wrap("save a GitHub value")),

        pruneGithubReads: (age, now) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                yield* naturals({ age, now });
                const cutoff = now - age;
                const values = yield* sql<{ changes: number }>`DELETE FROM gh_values
                  WHERE coalesce(read_at, changed_at, 0) <= ${cutoff} RETURNING changes`;
                yield* prunedTo(values);
                // The repo's reads, with its PRs and prefixes, once neither read was made since
                // and no other read is left. Postgres's `greatest` skips NULLs; SQLite's `max`
                // returns NULL with one.
                const [old] = yield* sql<{ reads: number }>`SELECT
                    (config_read IS NOT NULL OR repository_read IS NOT NULL) AS reads
                  FROM gh_repo
                  WHERE coalesce(max(coalesce(config_read_at, repository_read_at),
                      coalesce(repository_read_at, config_read_at)), 0) <= ${cutoff}
                    AND NOT EXISTS (SELECT 1 FROM gh_values)`;
                if (old === undefined) return values.length;
                const prs = yield* sql<{ changes: number }>`DELETE FROM gh_prs RETURNING changes`;
                yield* prunedTo(prs);
                const prefixes = yield* sql`DELETE FROM gh_value_prefixes RETURNING prefix`;
                yield* sql`UPDATE gh_repo SET config_read = NULL, config_read_at = NULL,
                    config = NULL, config_path = NULL, repository_read = NULL,
                    repository_read_at = NULL, labels = NULL, repository = NULL`;
                const cleared = old.reads === 1 || prs.length > 0 || prefixes.length > 0;
                return values.length + (cleared ? 1 : 0);
              }),
            )
            .pipe(wrap("prune GitHub reads")),
      });
    }),
  );
}
