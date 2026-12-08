// Workspaces and their repositories. Ported from the workspace and repo methods of `Store` in
// `crates/store/src/lib.rs`, with a repository keyed by GitHub's numeric id instead of its name:
// a rename is one update, and `repo_names` / `rename_repo`'s moving of rows has no port.
import { Provider, RepoName, Spend } from "@mergeloop/core";
import { type StoreError, wrap } from "@mergeloop/store/errors";
import { bit, naturals, option } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";

/** One installation of the GitHub App, on an organization or a user account. */
export interface Workspace {
  readonly installationId: number;
  readonly account: string;
  /** `Organization` or `User`. */
  readonly accountType: string;
  readonly avatarUrl: string;
}

/** A task the agent runs on a repo's queue, with the provider whose key it needs. */
export const AgentTask = Schema.Struct({ task: Spend.SpendTask, provider: Provider.Provider });
export type AgentTask = typeof AgentTask.Type;

/** A repository as GitHub names it now, by its id. */
export interface RepoRef {
  readonly repoId: number;
  readonly name: RepoName;
}

export interface RepoState {
  readonly repoId: number;
  readonly repo: RepoName;
  readonly installationId: number;
  /** Set in the dashboard. `None` follows `hasConfig`. */
  readonly enabled: Option.Option<boolean>;
  /** The default branch has the config file, as of the last look. */
  readonly hasConfig: boolean;
  /** Why the queue is paused: the config file does not parse. */
  readonly configError: Option.Option<string>;
  /** As the queue last read it. `None` before it first read it. */
  readonly private: Option.Option<boolean>;
  readonly agent: ReadonlyArray<AgentTask>;
}

/** Whether the repo's queue runs. */
export const isOn = (state: RepoState): boolean =>
  Option.getOrElse(state.enabled, () => state.hasConfig);

type RepoRow = {
  repo_id: number;
  installation_id: number;
  name: string;
  enabled: number | null;
  has_config: number;
  config_error: string | null;
  private: number | null;
  agent: string;
};

const decodeAgent = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(AgentTask)));

/** A row that names no repo is skipped, not an error: it would stop every queue. */
const repoState = (row: RepoRow): Option.Option<RepoState> =>
  Option.map(RepoName.parse(row.name), (repo) => ({
    repoId: row.repo_id,
    repo,
    installationId: row.installation_id,
    enabled: Option.map(option(row.enabled), (e) => e === 1),
    hasConfig: row.has_config === 1,
    configError: option(row.config_error),
    private: Option.map(option(row.private), (p) => p === 1),
    // One it cannot read, as a newer MergeLoop's task, reads as none.
    agent: Option.getOrElse(decodeAgent(row.agent), () => []),
  }));

export class Workspaces extends Context.Service<
  Workspaces,
  {
    /** Remembers the account of each installation, as GitHub showed it at a sign-in. */
    readonly saveWorkspaces: (
      workspaces: ReadonlyArray<Workspace>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** Those of `installationIds` known, by account name, ignoring ASCII case. */
    readonly workspaces: (
      installationIds: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyArray<Workspace>, StoreError>;

    /** Every repository known, by installation and name. Repos without a row are off. */
    readonly repos: Effect.Effect<ReadonlyArray<RepoState>, StoreError>;
    /** `None` for a repo without a row in that installation: it is off. */
    readonly repoState: (
      installationId: number,
      repoId: number,
    ) => Effect.Effect<Option.Option<RepoState>, StoreError>;
    /** What a webhook needs: the id of the repo GitHub calls `name` in the installation. */
    readonly repoId: (
      installationId: number,
      name: RepoName,
    ) => Effect.Effect<Option.Option<number>, StoreError>;
    /** `None` follows the config file. */
    readonly setEnabled: (
      installationId: number,
      repo: RepoRef,
      enabled: Option.Option<boolean>,
    ) => Effect.Effect<void, StoreError>;
    readonly setHasConfig: (
      installationId: number,
      repo: RepoRef,
      has: boolean,
    ) => Effect.Effect<void, StoreError>;
    /** All the repos of an installation that have the config file. The rest have not. Atomic. */
    readonly replaceHasConfig: (
      installationId: number,
      withConfig: ReadonlyArray<RepoRef>,
    ) => Effect.Effect<void, StoreError>;
    /** `None` clears it. */
    readonly setConfigError: (
      installationId: number,
      repoId: number,
      error: Option.Option<string>,
    ) => Effect.Effect<void, StoreError>;
    /** What the queue read of the repo: whether it is private, and the tasks its agent runs. */
    readonly setRepoRead: (
      installationId: number,
      repoId: number,
      isPrivate: boolean,
      agent: ReadonlyArray<AgentTask>,
    ) => Effect.Effect<void, StoreError>;
    /** GitHub calls the repo `name` now. Whatever else held that name is gone from GitHub. */
    readonly rename: (installationId: number, repo: RepoRef) => Effect.Effect<void, StoreError>;
  }
>()("@mergeloop/workspace/Workspaces") {
  static readonly layer = Layer.effect(
    Workspaces,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;

      /** Drops the row of another id that holds `name`: GitHub gave the name to this repo. */
      const freeName = (installationId: number, repo: RepoRef) =>
        sql`DELETE FROM repos WHERE installation_id = ${installationId}
          AND name = ${repo.name.toString()} AND repo_id <> ${repo.repoId}`;

      /**
       * Inserts the repo, or makes its row the installation's under the name given: a repo
       * transferred from another installation starts as a new one there, as it did in Postgres,
       * where the key was the installation and the name.
       */
      const upsert = (
        installationId: number,
        repo: RepoRef,
        column: "enabled" | "has_config",
        value: number | null,
      ) => sql`INSERT INTO repos (repo_id, installation_id, name, ${sql.literal(column)})
        VALUES (${repo.repoId}, ${installationId}, ${repo.name.toString()}, ${value})
        ON CONFLICT (repo_id) DO UPDATE SET ${sql.literal(column)} = excluded.${sql.literal(column)},
          name = excluded.name, ${sql.literal(transferred(column))}
          installation_id = excluded.installation_id`;

      const claim = (
        installationId: number,
        repo: RepoRef,
        column: "enabled" | "has_config",
        value: number | null,
      ) =>
        Effect.gen(function* () {
          yield* naturals({ installationId, repoId: repo.repoId });
          yield* batch.run([
            freeName(installationId, repo),
            upsert(installationId, repo, column, value),
          ]);
        });

      return Workspaces.of({
        saveWorkspaces: (workspaces, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            for (const w of workspaces) yield* naturals({ installationId: w.installationId });
            if (workspaces.length === 0) return;
            const json = JSON.stringify(
              workspaces.map((w) => [w.installationId, w.account, w.accountType, w.avatarUrl]),
            );
            yield* sql`INSERT INTO workspaces
                (installation_id, account, account_type, avatar_url, updated_at)
              SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), ${now}
              FROM json_each(${json}) WHERE true
              ON CONFLICT (installation_id) DO UPDATE SET account = excluded.account,
                account_type = excluded.account_type, avatar_url = excluded.avatar_url,
                updated_at = excluded.updated_at`;
          }).pipe(wrap("save workspaces")),
        workspaces: (ids) =>
          sql<{
            installation_id: number;
            account: string;
            account_type: string;
            avatar_url: string;
          }>`SELECT installation_id, account, account_type, avatar_url FROM workspaces
            WHERE installation_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
            ORDER BY lower(account), installation_id`.pipe(
            Effect.map((rows) =>
              rows.map((r) => ({
                installationId: r.installation_id,
                account: r.account,
                accountType: r.account_type,
                avatarUrl: r.avatar_url,
              })),
            ),
            wrap("read workspaces"),
          ),

        repos: sql<RepoRow>`SELECT * FROM repos ORDER BY installation_id, name`.pipe(
          Effect.map((rows) => rows.flatMap((r) => Option.toArray(repoState(r)))),
          wrap("read repos"),
        ),
        repoState: (installationId, repoId) =>
          sql<RepoRow>`SELECT * FROM repos
            WHERE repo_id = ${repoId} AND installation_id = ${installationId}`.pipe(
            Effect.map((rows) => (rows[0] === undefined ? Option.none() : repoState(rows[0]))),
            wrap("read repo"),
          ),
        repoId: (installationId, name) =>
          sql<{ repo_id: number }>`SELECT repo_id FROM repos
            WHERE installation_id = ${installationId} AND name = ${name.toString()}`.pipe(
            Effect.map((rows) => option(rows[0]?.repo_id)),
            wrap("read repo id"),
          ),
        setEnabled: (installationId, repo, enabled) =>
          claim(
            installationId,
            repo,
            "enabled",
            Option.match(enabled, { onNone: () => null, onSome: bit }),
          ).pipe(wrap("save repo enabled")),
        setHasConfig: (installationId, repo, has) =>
          claim(installationId, repo, "has_config", bit(has)).pipe(wrap("save repo config")),
        replaceHasConfig: (installationId, withConfig) =>
          Effect.gen(function* () {
            yield* naturals({ installationId });
            for (const r of withConfig) yield* naturals({ repoId: r.repoId });
            const json = JSON.stringify(withConfig.map((r) => [r.repoId, r.name.toString()]));
            const ids = JSON.stringify(withConfig.map((r) => r.repoId));
            yield* batch.run([
              sql`DELETE FROM repos WHERE installation_id = ${installationId} AND EXISTS (
                SELECT 1 FROM json_each(${json}) j
                WHERE json_extract(value, '$[1]') = repos.name AND json_extract(value, '$[0]') <> repos.repo_id)`,
              sql`UPDATE repos
                SET has_config = (repo_id IN (SELECT value FROM json_each(${ids})))
                WHERE installation_id = ${installationId}
                  AND has_config <> (repo_id IN (SELECT value FROM json_each(${ids})))`,
              sql`INSERT INTO repos (repo_id, installation_id, name, has_config)
                SELECT json_extract(value, '$[0]'), ${installationId}, json_extract(value, '$[1]'), 1 FROM json_each(${json})
                WHERE true
                ON CONFLICT (repo_id) DO UPDATE SET has_config = 1, name = excluded.name,
                  ${sql.literal(transferred("has_config"))} installation_id = excluded.installation_id`,
            ]);
          }).pipe(wrap("replace repos with config")),
        setConfigError: (installationId, repoId, error) =>
          sql`UPDATE repos SET config_error = ${Option.getOrNull(error)}
            WHERE installation_id = ${installationId} AND repo_id = ${repoId}
              AND config_error IS NOT ${Option.getOrNull(error)}`.pipe(
            Effect.asVoid,
            wrap("save config error"),
          ),
        setRepoRead: (installationId, repoId, isPrivate, agent) =>
          Effect.gen(function* () {
            const json = JSON.stringify(Schema.encodeSync(Schema.Array(AgentTask))(agent));
            yield* sql`UPDATE repos SET private = ${bit(isPrivate)}, agent = ${json}
              WHERE installation_id = ${installationId} AND repo_id = ${repoId}
                AND (private IS NOT ${bit(isPrivate)} OR agent <> ${json})`;
          }).pipe(wrap("save repo read")),
        rename: (installationId, repo) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, repoId: repo.repoId });
            yield* batch.run([
              freeName(installationId, repo),
              sql`UPDATE repos SET name = ${repo.name.toString()}
                WHERE repo_id = ${repo.repoId} AND installation_id = ${installationId}`,
            ]);
          }).pipe(wrap("rename repo")),
      });
    }),
  );
}

/**
 * The `SET` terms that start a repo moved to another installation over, but for `column`, which
 * the write sets: each a fragment ending in a comma, as the write's other terms follow.
 */
const transferred = (column: "enabled" | "has_config"): string => {
  const reset: Record<string, string> = {
    enabled: "NULL",
    has_config: "0",
    config_error: "NULL",
    private: "NULL",
    agent: "'[]'",
  };
  return Object.entries(reset)
    .filter(([c]) => c !== column)
    .map(
      ([c, initial]) =>
        `${c} = CASE WHEN repos.installation_id = excluded.installation_id THEN repos.${c} ELSE ${initial} END,`,
    )
    .join(" ");
};
