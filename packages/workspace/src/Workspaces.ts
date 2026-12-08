// Workspaces and their repositories. Ported from the workspace and repo methods of `Store` in
// `crates/store/src/lib.rs`, with a repository keyed by its installation and GitHub's numeric
// id instead of its name: a rename is one update, and `repo_names` / `rename_repo`'s moving of
// rows has no port. A row is never deleted while it is live: a repo that moved to another
// installation, or whose name another repo took, stays as a former repository (`gone_at`), so
// the history written under it keeps its name and its installation.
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
import { boundedList, rowFits } from "./internal.ts";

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

const COLUMNS = "installation_id, repo_id, name, enabled, has_config, config_error, private, agent";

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

    /** Every live repository, by installation and name: what the queues run over. */
    readonly repos: Effect.Effect<ReadonlyArray<RepoState>, StoreError>;
    /** One installation's live repositories, by name. */
    readonly reposOf: (
      installationId: number,
    ) => Effect.Effect<ReadonlyArray<RepoState>, StoreError>;
    /** `None` for a repo without a live row in that installation: it is off. */
    readonly repoState: (
      installationId: number,
      repoId: number,
    ) => Effect.Effect<Option.Option<RepoState>, StoreError>;
    /** What a webhook needs: the id of the live repo GitHub calls `name` in the installation. */
    readonly repoId: (
      installationId: number,
      name: RepoName,
    ) => Effect.Effect<Option.Option<number>, StoreError>;
    /** `None` follows the config file. */
    readonly setEnabled: (
      installationId: number,
      repo: RepoRef,
      enabled: Option.Option<boolean>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    readonly setHasConfig: (
      installationId: number,
      repo: RepoRef,
      has: boolean,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * All the repos of an installation that have the config file, as GitHub names them now. The
     * rest have not. One batch; renames among them, swaps too, keep every repo's settings.
     */
    readonly replaceHasConfig: (
      installationId: number,
      withConfig: ReadonlyArray<RepoRef>,
      now: number,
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
    /**
     * GitHub calls the live repo `name` now. A live repo that held the name becomes a former one.
     * Changes nothing when the installation has no live repo of that id.
     */
    readonly rename: (
      installationId: number,
      repo: RepoRef,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** The repo is gone from the installation (deleted on GitHub): a former repository now. */
    readonly forget: (
      installationId: number,
      repoId: number,
      now: number,
    ) => Effect.Effect<void, StoreError>;
  }
>()("@mergeloop/workspace/Workspaces") {
  static readonly layer = Layer.effect(
    Workspaces,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;

      /**
       * What makes room for live repos `json` (`[[id, name], …]`) in the installation: the same
       * ids live in another installation move out (transferred), and live repos not among them
       * that hold one of their names become former ones (the name went to another repo).
       */
      const makeRoom = (installationId: number, json: string, now: number) => [
        sql`UPDATE repos SET gone_at = ${now}
          WHERE gone_at IS NULL AND installation_id <> ${installationId}
            AND repo_id IN (SELECT json_extract(value, '$[0]') FROM json_each(${json}))`,
        sql`UPDATE repos SET gone_at = ${now}
          WHERE gone_at IS NULL AND installation_id = ${installationId}
            AND repo_id NOT IN (SELECT json_extract(value, '$[0]') FROM json_each(${json}))
            AND name IN (SELECT json_extract(value, '$[1]') FROM json_each(${json}))`,
        // Names move among the repos themselves last: each first to a name no repo can have
        // (GitHub's all hold a slash), so no swap or chain collides on the way.
        sql`UPDATE repos SET name = '~' || repo_id
          WHERE gone_at IS NULL AND installation_id = ${installationId}
            AND EXISTS (SELECT 1 FROM json_each(${json})
              WHERE json_extract(value, '$[0]') = repos.repo_id
                AND json_extract(value, '$[1]') <> repos.name)`,
        sql`UPDATE repos SET name = (SELECT json_extract(value, '$[1]') FROM json_each(${json})
              WHERE json_extract(value, '$[0]') = repos.repo_id)
          WHERE gone_at IS NULL AND installation_id = ${installationId} AND name GLOB '~*'`,
      ];

      /** Makes the repo live under its name, then sets `column`; the rest of its row stays. */
      const claim = (
        installationId: number,
        repo: RepoRef,
        column: "enabled" | "has_config",
        value: number | null,
        now: number,
      ) =>
        Effect.gen(function* () {
          yield* naturals({ installationId, repoId: repo.repoId, now });
          const name = repo.name.toString();
          yield* rowFits("repos", 9, [name]);
          const json = JSON.stringify([[repo.repoId, name]]);
          yield* batch.run([
            ...makeRoom(installationId, json, now),
            sql`INSERT INTO repos (installation_id, repo_id, name, ${sql.literal(column)})
              VALUES (${installationId}, ${repo.repoId}, ${name}, ${value})
              ON CONFLICT (installation_id, repo_id) DO UPDATE
              SET ${sql.literal(column)} = excluded.${sql.literal(column)}, name = excluded.name,
                gone_at = NULL`,
          ]);
        });

      const states = (rows: ReadonlyArray<RepoRow>) =>
        rows.flatMap((r) => Option.toArray(repoState(r)));

      return Workspaces.of({
        saveWorkspaces: (workspaces, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            for (const w of workspaces) {
              yield* naturals({ installationId: w.installationId });
              yield* rowFits("workspaces", 5, [w.account, w.accountType, w.avatarUrl]);
            }
            if (workspaces.length === 0) return;
            const json = yield* boundedList(
              "workspaces",
              workspaces.map((w) => [w.installationId, w.account, w.accountType, w.avatarUrl]),
            );
            yield* sql`INSERT INTO workspaces
                (installation_id, account, account_type, avatar_url, updated_at)
              SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
                json_extract(value, '$[2]'), json_extract(value, '$[3]'), ${now}
              FROM json_each(${json}) WHERE true
              ON CONFLICT (installation_id) DO UPDATE SET account = excluded.account,
                account_type = excluded.account_type, avatar_url = excluded.avatar_url,
                updated_at = excluded.updated_at`;
          }).pipe(wrap("save workspaces")),
        workspaces: (ids) =>
          Effect.gen(function* () {
            const json = yield* boundedList("installation ids", ids);
            const rows = yield* sql<{
              installation_id: number;
              account: string;
              account_type: string;
              avatar_url: string;
            }>`SELECT installation_id, account, account_type, avatar_url FROM workspaces
              WHERE installation_id IN (SELECT value FROM json_each(${json}))
              ORDER BY lower(account), installation_id`;
            return rows.map((r) => ({
              installationId: r.installation_id,
              account: r.account,
              accountType: r.account_type,
              avatarUrl: r.avatar_url,
            }));
          }).pipe(wrap("read workspaces")),

        repos: sql<RepoRow>`SELECT ${sql.literal(COLUMNS)} FROM repos WHERE gone_at IS NULL
          ORDER BY installation_id, name`.pipe(Effect.map(states), wrap("read repos")),
        reposOf: (installationId) =>
          sql<RepoRow>`SELECT ${sql.literal(COLUMNS)} FROM repos
            WHERE installation_id = ${installationId} AND gone_at IS NULL ORDER BY name`.pipe(
            Effect.map(states),
            wrap("read repos"),
          ),
        repoState: (installationId, repoId) =>
          sql<RepoRow>`SELECT ${sql.literal(COLUMNS)} FROM repos
            WHERE installation_id = ${installationId} AND repo_id = ${repoId}
              AND gone_at IS NULL`.pipe(
            Effect.map((rows) => (rows[0] === undefined ? Option.none() : repoState(rows[0]))),
            wrap("read repo"),
          ),
        repoId: (installationId, name) =>
          sql<{ repo_id: number }>`SELECT repo_id FROM repos
            WHERE installation_id = ${installationId} AND name = ${name.toString()}
              AND gone_at IS NULL`.pipe(
            Effect.map((rows) => option(rows[0]?.repo_id)),
            wrap("read repo id"),
          ),
        setEnabled: (installationId, repo, enabled, now) =>
          claim(
            installationId,
            repo,
            "enabled",
            Option.match(enabled, { onNone: () => null, onSome: bit }),
            now,
          ).pipe(wrap("save repo enabled")),
        setHasConfig: (installationId, repo, has, now) =>
          claim(installationId, repo, "has_config", bit(has), now).pipe(wrap("save repo config")),
        replaceHasConfig: (installationId, withConfig, now) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, now });
            for (const r of withConfig) {
              yield* naturals({ repoId: r.repoId });
              yield* rowFits("repos", 9, [r.name.toString()]);
            }
            const json = yield* boundedList(
              "repos",
              withConfig.map((r) => [r.repoId, r.name.toString()]),
            );
            yield* batch.run([
              ...makeRoom(installationId, json, now),
              sql`UPDATE repos
                SET has_config = (repo_id IN (SELECT json_extract(value, '$[0]') FROM json_each(${json})))
                WHERE installation_id = ${installationId} AND gone_at IS NULL
                  AND has_config <> (repo_id IN
                    (SELECT json_extract(value, '$[0]') FROM json_each(${json})))`,
              sql`INSERT INTO repos (installation_id, repo_id, name, has_config)
                SELECT ${installationId}, json_extract(value, '$[0]'), json_extract(value, '$[1]'), 1
                FROM json_each(${json}) WHERE true
                ON CONFLICT (installation_id, repo_id) DO UPDATE SET has_config = 1,
                  name = excluded.name, gone_at = NULL`,
            ]);
          }).pipe(wrap("replace repos with config")),
        setConfigError: (installationId, repoId, error) =>
          Effect.gen(function* () {
            const text = Option.getOrNull(error);
            yield* rowFits("repos", 9, [text]);
            yield* sql`UPDATE repos SET config_error = ${text}
              WHERE installation_id = ${installationId} AND repo_id = ${repoId}
                AND config_error IS NOT ${text}`;
          }).pipe(wrap("save config error")),
        setRepoRead: (installationId, repoId, isPrivate, agent) =>
          Effect.gen(function* () {
            const json = JSON.stringify(Schema.encodeSync(Schema.Array(AgentTask))(agent));
            yield* sql`UPDATE repos SET private = ${bit(isPrivate)}, agent = ${json}
              WHERE installation_id = ${installationId} AND repo_id = ${repoId}
                AND (private IS NOT ${bit(isPrivate)} OR agent <> ${json})`;
          }).pipe(wrap("save repo read")),
        rename: (installationId, repo, now) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, repoId: repo.repoId, now });
            const name = repo.name.toString();
            yield* rowFits("repos", 9, [name]);
            const owned = sql`EXISTS (SELECT 1 FROM repos o WHERE o.installation_id = ${installationId}
              AND o.repo_id = ${repo.repoId} AND o.gone_at IS NULL)`;
            yield* batch.run([
              sql`UPDATE repos SET gone_at = ${now}
                WHERE gone_at IS NULL AND installation_id = ${installationId}
                  AND name = ${name} AND repo_id <> ${repo.repoId} AND ${owned}`,
              sql`UPDATE repos SET name = ${name}
                WHERE installation_id = ${installationId} AND repo_id = ${repo.repoId}
                  AND gone_at IS NULL`,
            ]);
          }).pipe(wrap("rename repo")),
        forget: (installationId, repoId, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            yield* sql`UPDATE repos SET gone_at = ${now}
              WHERE installation_id = ${installationId} AND repo_id = ${repoId}
                AND gone_at IS NULL`;
          }).pipe(wrap("forget repo")),
      });
    }),
  );
}
