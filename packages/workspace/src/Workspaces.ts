// Workspaces and their repositories. Ported from the workspace and repo methods of `Store` in
// `crates/store/src/lib.rs`, with a repository keyed by its installation and GitHub's numeric
// id instead of its name: a rename is one update, and `repo_names` / `rename_repo`'s moving of
// rows has no port. A row is never deleted while it is live: a repo that moved to another
// installation, or whose name another repo took, stays as a former repository (`gone_at`), so
// the history written under it keeps its name and its installation.
import { Provider, RepoName, Spend } from "@mergeloop/core";
import { StoreError, wrap } from "@mergeloop/store/errors";
import { bit, naturals, option, utf8Bytes } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";
import { boundedList, chunksOf, cutText, LIST_BYTES, recordFits } from "./internal.ts";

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
  /**
   * Its installation is suspended, as discovery last read it: GitHub mints it no token, so its
   * queue cannot run.
   */
  readonly suspended: boolean;
}

/** Whether the repo's queue runs: on, and its installation not suspended. */
export const isOn = (state: RepoState): boolean =>
  !state.suspended && Option.getOrElse(state.enabled, () => state.hasConfig);

type RepoRow = {
  repo_id: number;
  installation_id: number;
  name: string;
  enabled: number | null;
  has_config: number;
  config_error: string | null;
  private: number | null;
  agent: string;
  suspended: number;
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
    suspended: row.suspended === 1,
  }));

const COLUMNS = `installation_id, repo_id, name, enabled, has_config, config_error, private, agent,
  EXISTS (SELECT 1 FROM installation_states s WHERE s.installation_id = repos.installation_id
    AND s.suspended_at IS NOT NULL) AS suspended`;

/** A live repository whose queue runs, as `repos_on` indexes it, of an installation not suspended. */
export const ON = `gone_at IS NULL AND (enabled = 1 OR (enabled IS NULL AND has_config = 1))
  AND NOT EXISTS (SELECT 1 FROM installation_states s
    WHERE s.installation_id = repos.installation_id AND s.suspended_at IS NOT NULL)`;

/** The most repositories a read returns at once: page on with its `next`. */
export const MAX_PAGE = 1000;

/** A page of a list, and where the next one starts: `None` when this one ended it. */
export interface Page<A, C> {
  readonly rows: ReadonlyArray<A>;
  readonly next: Option.Option<C>;
}

/** Refuses a page size below 1 or past `MAX_PAGE`. */
export const pageSize = (limit: number): Effect.Effect<void, StoreError> =>
  Effect.flatMap(naturals({ limit }), () =>
    limit < 1 || limit > MAX_PAGE
      ? Effect.fail(new StoreError({ message: `a page of ${limit}: 1 to ${MAX_PAGE}` }))
      : Effect.void,
  );

/** Where a page of repositories starts: after this installation and name. */
export interface RepoCursor {
  readonly installationId: number;
  readonly name: string;
}

/** `config_error` is cut to this many bytes, ending `CUT_MARKER`: a parser's message, read by people. */
export const CONFIG_ERROR_CAP = 16 * 1024 - 64;

export class Workspaces extends Context.Service<
  Workspaces,
  {
    /** Remembers the account of each installation, as GitHub showed it at a sign-in. */
    readonly saveWorkspaces: (
      workspaces: ReadonlyArray<Workspace>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Those of `installationIds` known, by account name, ignoring ASCII case. Bounded by its
     * input: one row an id at most, and the ids within `LIST_BYTES`.
     */
    readonly workspaces: (
      installationIds: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyArray<Workspace>, StoreError>;

    /**
     * Live repositories, on or off, by installation and name, up to `limit` (at most `MAX_PAGE`)
     * after `after`, a page at a time. Since discovery writes every repository an installation has,
     * most are off: a reader that means the queues that run reads `reposOn`.
     */
    readonly repos: (
      limit: number,
      after: Option.Option<RepoCursor>,
    ) => Effect.Effect<Page<RepoState, RepoCursor>, StoreError>;
    /**
     * The repositories whose queues run, by installation and name, a page at a time: live, on
     * (`isOn`), of an installation not suspended. By the `repos_on` index.
     */
    readonly reposOn: (
      limit: number,
      after: Option.Option<RepoCursor>,
    ) => Effect.Effect<Page<RepoState, RepoCursor>, StoreError>;
    /** One installation's live repositories, on or off, by name, a page at a time. */
    readonly reposOf: (
      installationId: number,
      limit: number,
      after: Option.Option<RepoCursor>,
    ) => Effect.Effect<Page<RepoState, RepoCursor>, StoreError>;
    /** `None` for a repo without a live row in that installation: it is off. */
    readonly repoState: (
      installationId: number,
      repoId: number,
    ) => Effect.Effect<Option.Option<RepoState>, StoreError>;
    /**
     * The live repo of GitHub's id `repoId`, in whichever installation has it: a transfer retires
     * the other's row, so there is one at most. What a repo's object acts as.
     */
    readonly liveRepo: (repoId: number) => Effect.Effect<Option.Option<RepoState>, StoreError>;
    /** What a webhook needs: the id of the live repo GitHub calls `name` in the installation. */
    readonly repoId: (
      installationId: number,
      name: RepoName,
    ) => Effect.Effect<Option.Option<number>, StoreError>;
    /**
     * `None` follows the config file. Makes the repo live in the installation, under its name,
     * and retires any live row of its id in another installation: that is how a transfer is
     * recorded. So the caller must have the id from GitHub, for this installation (a webhook's,
     * or the installation's own listing): an id it did not verify would switch off another
     * tenant's repository.
     */
    readonly setEnabled: (
      installationId: number,
      repo: RepoRef,
      enabled: Option.Option<boolean>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** As `setEnabled`, for whether the default branch has the config file; the same caution. */
    readonly setHasConfig: (
      installationId: number,
      repo: RepoRef,
      has: boolean,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * All the repos of an installation that have the config file, as GitHub names them now: the
     * rest have not. One batch, however many: renames among them, chains and swaps too, keep
     * every repo's settings. Refuses an id or a name given twice. Retires other installations'
     * live rows of these ids, as `setEnabled` does: the ids must be GitHub's, for this
     * installation.
     */
    readonly replaceHasConfig: (
      installationId: number,
      withConfig: ReadonlyArray<RepoRef>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** `None` clears it. On the live repo only; cut to `CONFIG_ERROR_CAP`. */
    readonly setConfigError: (
      installationId: number,
      repoId: number,
      error: Option.Option<string>,
    ) => Effect.Effect<void, StoreError>;
    /** What the queue read of the live repo: whether it is private, the tasks its agent runs. */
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

      /** The list's checks: GitHub's ids, each once, each name once, each within its cap. */
      const checked = (repos: ReadonlyArray<RepoRef>, token: string) =>
        Effect.gen(function* () {
          const ids = new Set<number>();
          const names = new Set<string>();
          for (const r of repos) {
            yield* naturals({ repoId: r.repoId });
            const name = r.name.toString();
            yield* recordFits("repo_moves", { token, name });
            if (ids.has(r.repoId)) {
              return yield* new StoreError({ message: `repo id ${r.repoId} given twice` });
            }
            if (names.has(name)) {
              return yield* new StoreError({ message: `repo name ${name} given twice` });
            }
            ids.add(r.repoId);
            names.add(name);
          }
          return repos.map((r) => [r.repoId, r.name.toString()] as const);
        });

      /**
       * The statements that make the repos of `list` live in the installation under their names,
       * as one batch's part: the list goes into `repo_moves` under a token of its own, a chunk
       * per statement, so a list of any size is one atomic batch; then the same ids live in
       * another installation are retired (transferred); live repos outside the list that hold
       * one of its names are retired (the name went to another repo); and names move among the
       * list's own repos through a placeholder no repository can have (GitHub's names all hold a
       * slash), matched exactly, so no chain or swap collides. Each step joins the list once.
       */
      const moves = (
        installationId: number,
        list: ReadonlyArray<readonly [number, string]>,
        now: number,
        token: string,
      ) => {
        const listed = sql`SELECT repo_id FROM repo_moves WHERE token = ${token}`;
        return {
          fill: chunksOf(list, (r) => utf8Bytes(JSON.stringify(r)), LIST_BYTES).map(
            (run) => sql`INSERT INTO repo_moves (token, repo_id, name)
              SELECT ${token}, json_extract(value, '$[0]'), json_extract(value, '$[1]')
              FROM json_each(${JSON.stringify(run)})`,
          ),
          room: [
            sql`UPDATE repos SET gone_at = ${now}
              WHERE gone_at IS NULL AND installation_id <> ${installationId}
                AND repo_id IN (${listed})`,
            sql`UPDATE repos SET gone_at = ${now}
              WHERE gone_at IS NULL AND installation_id = ${installationId}
                AND repo_id NOT IN (${listed})
                AND name IN (SELECT name FROM repo_moves WHERE token = ${token})`,
            sql`UPDATE repos SET name = '~' || repos.repo_id FROM repo_moves m
              WHERE m.token = ${token} AND repos.installation_id = ${installationId}
                AND repos.repo_id = m.repo_id AND repos.gone_at IS NULL AND repos.name <> m.name`,
            sql`UPDATE repos SET name = m.name FROM repo_moves m
              WHERE m.token = ${token} AND repos.installation_id = ${installationId}
                AND repos.repo_id = m.repo_id AND repos.gone_at IS NULL
                AND repos.name = '~' || m.repo_id`,
          ],
          listed,
          empty: sql`DELETE FROM repo_moves WHERE token = ${token}`,
        };
      };

      /** Makes the repo live under its name, then sets `column`; the rest of its row stays. */
      const claim = (
        installationId: number,
        repo: RepoRef,
        column: "enabled" | "has_config",
        value: number | null,
        now: number,
      ) =>
        Effect.gen(function* () {
          yield* naturals({ installationId, now });
          const token = crypto.randomUUID();
          const list = yield* checked([repo], token);
          const m = moves(installationId, list, now, token);
          yield* batch.run([
            ...m.fill,
            ...m.room,
            sql`INSERT INTO repos (installation_id, repo_id, name, ${sql.literal(column)})
              SELECT ${installationId}, repo_id, name, ${value} FROM repo_moves
              WHERE token = ${token}
              ON CONFLICT (installation_id, repo_id) DO UPDATE
              SET ${sql.literal(column)} = excluded.${sql.literal(column)}, name = excluded.name,
                gone_at = NULL`,
            m.empty,
          ]);
        });

      const page = (rows: ReadonlyArray<RepoRow>, limit: number): Page<RepoState, RepoCursor> => {
        const last = rows[limit - 1];
        return {
          rows: rows.slice(0, limit).flatMap((r) => Option.toArray(repoState(r))),
          next:
            rows.length > limit && last !== undefined
              ? Option.some({ installationId: last.installation_id, name: last.name })
              : Option.none(),
        };
      };

      return Workspaces.of({
        saveWorkspaces: (workspaces, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            for (const w of workspaces) {
              yield* naturals({ installationId: w.installationId });
              yield* recordFits("workspaces", {
                account: w.account,
                account_type: w.accountType,
                avatar_url: w.avatarUrl,
              });
            }
            if (workspaces.length === 0) return;
            const runs = chunksOf(
              workspaces.map((w) => [w.installationId, w.account, w.accountType, w.avatarUrl]),
              (w) => utf8Bytes(JSON.stringify(w)),
              LIST_BYTES,
            );
            yield* batch.run(
              runs.map(
                (run) => sql`INSERT INTO workspaces
                    (installation_id, account, account_type, avatar_url, updated_at)
                  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
                    json_extract(value, '$[2]'), json_extract(value, '$[3]'), ${now}
                  FROM json_each(${JSON.stringify(run)}) WHERE true
                  ON CONFLICT (installation_id) DO UPDATE SET account = excluded.account,
                    account_type = excluded.account_type, avatar_url = excluded.avatar_url,
                    updated_at = excluded.updated_at`,
              ),
            );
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

        repos: (limit, after) =>
          Effect.gen(function* () {
            yield* pageSize(limit);
            const past = Option.match(after, {
              onNone: () => sql`1 = 1`,
              onSome: (c) => sql`(installation_id, name) > (${c.installationId}, ${c.name})`,
            });
            const rows = yield* sql<RepoRow>`SELECT ${sql.literal(COLUMNS)} FROM repos
              WHERE gone_at IS NULL AND ${past} ORDER BY installation_id, name LIMIT ${limit + 1}`;
            return page(rows, limit);
          }).pipe(wrap("read repos")),
        reposOn: (limit, after) =>
          Effect.gen(function* () {
            yield* pageSize(limit);
            const past = Option.match(after, {
              onNone: () => sql`1 = 1`,
              onSome: (c) => sql`(installation_id, name) > (${c.installationId}, ${c.name})`,
            });
            const rows = yield* sql<RepoRow>`SELECT ${sql.literal(COLUMNS)} FROM repos
              WHERE ${sql.literal(ON)} AND ${past}
              ORDER BY installation_id, name LIMIT ${limit + 1}`;
            return page(rows, limit);
          }).pipe(wrap("read the repos that are on")),
        reposOf: (installationId, limit, after) =>
          Effect.gen(function* () {
            yield* pageSize(limit);
            const past = Option.match(after, {
              onNone: () => sql`1 = 1`,
              onSome: (c) => sql`name > ${c.name}`,
            });
            const rows = yield* sql<RepoRow>`SELECT ${sql.literal(COLUMNS)} FROM repos
              WHERE installation_id = ${installationId} AND gone_at IS NULL AND ${past}
              ORDER BY name LIMIT ${limit + 1}`;
            return page(rows, limit);
          }).pipe(wrap("read repos")),
        repoState: (installationId, repoId) =>
          sql<RepoRow>`SELECT ${sql.literal(COLUMNS)} FROM repos
            WHERE installation_id = ${installationId} AND repo_id = ${repoId}
              AND gone_at IS NULL`.pipe(
            Effect.map((rows) => (rows[0] === undefined ? Option.none() : repoState(rows[0]))),
            wrap("read repo"),
          ),
        liveRepo: (repoId) =>
          sql<RepoRow>`SELECT ${sql.literal(COLUMNS)} FROM repos
            WHERE repo_id = ${repoId} AND gone_at IS NULL LIMIT 2`.pipe(
            wrap("read repo"),
            Effect.flatMap((rows) =>
              rows.length > 1
                ? Effect.fail(new StoreError({ message: `repo ${repoId} is live twice` }))
                : Effect.succeed(rows[0] === undefined ? Option.none() : repoState(rows[0])),
            ),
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
            const token = crypto.randomUUID();
            const list = yield* checked(withConfig, token);
            const m = moves(installationId, list, now, token);
            yield* batch.run([
              ...m.fill,
              ...m.room,
              sql`UPDATE repos SET has_config = (repo_id IN (${m.listed}))
                WHERE installation_id = ${installationId} AND gone_at IS NULL
                  AND has_config <> (repo_id IN (${m.listed}))`,
              sql`INSERT INTO repos (installation_id, repo_id, name, has_config)
                SELECT ${installationId}, repo_id, name, 1 FROM repo_moves WHERE token = ${token}
                ON CONFLICT (installation_id, repo_id) DO UPDATE SET has_config = 1,
                  name = excluded.name, gone_at = NULL`,
              m.empty,
            ]);
          }).pipe(wrap("replace repos with config")),
        setConfigError: (installationId, repoId, error) =>
          Effect.gen(function* () {
            const text = Option.getOrNull(Option.map(error, (e) => cutText(e, CONFIG_ERROR_CAP)));
            yield* recordFits("repos", { config_error: text });
            yield* sql`UPDATE repos SET config_error = ${text}
              WHERE installation_id = ${installationId} AND repo_id = ${repoId}
                AND gone_at IS NULL AND config_error IS NOT ${text}`;
          }).pipe(wrap("save config error")),
        setRepoRead: (installationId, repoId, isPrivate, agent) =>
          Effect.gen(function* () {
            const json = JSON.stringify(Schema.encodeSync(Schema.Array(AgentTask))(agent));
            yield* recordFits("repos", { agent: json });
            yield* sql`UPDATE repos SET private = ${bit(isPrivate)}, agent = ${json}
              WHERE installation_id = ${installationId} AND repo_id = ${repoId}
                AND gone_at IS NULL AND (private IS NOT ${bit(isPrivate)} OR agent <> ${json})`;
          }).pipe(wrap("save repo read")),
        rename: (installationId, repo, now) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, repoId: repo.repoId, now });
            const name = repo.name.toString();
            yield* recordFits("repos", { name });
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
