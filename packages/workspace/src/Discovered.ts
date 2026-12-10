// What discovery keeps and writes (`@mergeloop/discovery`): the asks to read an installation, or
// one repository of it, again from GitHub, and the records those reads write. Every write here
// takes what the caller read of GitHub, as the App, in the same run; nothing here can tell, so
// the caller must have read it (as `Workspaces.setEnabled` trusts its caller with an id).
//
// The asks are a set with a generation: asking again bumps `gen`. A read is served by the asks it
// took (`due`), with their generations; settling one deletes it only at that generation, so an
// ask that came while the read was in flight stays, due at once, for a later read. Each write and
// the settling of the asks it served are one batch: an ask is gone only once its read is written.
//
// A repository's write is held to what one read can say. An installation's whole listing retires
// what it lacks; one repository's read retires nothing of that installation, and when another
// live repository there holds the name GitHub now gives it (renamed or gone, which one read
// cannot tell), it writes nothing and asks for the whole installation instead.
import type { RepoName } from "@mergeloop/core";
import { StoreError, wrap } from "@mergeloop/store/errors";
import { bit, integers, naturals, utf8Bytes } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";
import { boundedList, chunksOf, LIST_BYTES, recordFits } from "./internal.ts";
import type { Workspace } from "./Workspaces.ts";

/** What to read again: the whole installation (`repoId` 0), or one repository of it. */
export interface AskKey {
  readonly installationId: number;
  readonly repoId: number;
}

/** An ask as a run took it: its generation then, and its failed reads since it was served. */
export interface Asked extends AskKey {
  readonly gen: number;
  readonly tries: number;
}

/** What a run serves at once: an ask, and for an installation, its repositories' asks with it. */
export interface Unit {
  readonly ask: Asked;
  /** For an installation's ask: the asks of its repositories that its read answers too. */
  readonly covered: ReadonlyArray<Asked>;
}

/** A repository as an installation's read showed it. */
export interface Shown {
  readonly repoId: number;
  readonly name: RepoName;
  readonly private: boolean;
  readonly hasConfig: boolean;
}

/** The most asks one `ask` takes. */
export const MAX_ASKS = 1000;

/** The most repository asks an installation's unit carries: the rest are served alone. */
export const MAX_COVERED = 1000;

/** The most repositories one installation's write takes: `MAX_LISTING_PAGES` of 100. */
export const MAX_LISTED = 5000;

export class Discovered extends Context.Service<
  Discovered,
  {
    /**
     * Keeps each ask, due at `now`, as one statement: an ask already kept gets a new generation
     * and keeps when it is due. Returns once it is committed.
     */
    readonly ask: (asks: ReadonlyArray<AskKey>, now: number) => Effect.Effect<void, StoreError>;
    /**
     * Up to `limit` (1 to 100) asks due at `now`, by when they were due, none of `skip`; each
     * installation's with up to `MAX_COVERED` asks of its repositories that are due. One call.
     */
    readonly due: (
      now: number,
      limit: number,
      skip: ReadonlyArray<AskKey>,
    ) => Effect.Effect<ReadonlyArray<Unit>, StoreError>;
    /** The one run, as `holder`, until `until`: true when no other holds it at `now`. */
    readonly hold: (
      holder: string,
      now: number,
      until: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** Lets the run go, if `holder` still holds it. */
    readonly release: (holder: string) => Effect.Effect<void, StoreError>;
    /**
     * An installation's read, written, and the asks it served settled, in one batch: its account
     * always; with `listing`, its repositories are exactly those, by id, with these names,
     * visibilities and config files. Live rows of the installation not in it are retired; live
     * rows of its ids in another installation are retired (the transfer `Workspaces.setEnabled`
     * records); a former row of one of its ids is live again, settings and all. `None` for a
     * suspended installation, whose repositories cannot be read: they stay as they are.
     */
    readonly writeInstallation: (
      workspace: Workspace,
      listing: Option.Option<ReadonlyArray<Shown>>,
      served: ReadonlyArray<Asked>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * One repository's read, written, and its ask settled, in one batch: live in the installation
     * under its name (retiring a live row of its id in another installation, as a transfer), with
     * its visibility and config file. Unless another live repository of the installation holds
     * that name: then nothing is written and the installation is asked for instead. True when
     * it wrote.
     */
    readonly writeRepository: (
      installationId: number,
      repo: Shown,
      served: Asked,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** The asks are settled without a write: their read found nothing to write. */
    readonly settle: (served: ReadonlyArray<Asked>, now: number) => Effect.Effect<void, StoreError>;
    /** A repository's ask becomes its installation's, in one batch. */
    readonly escalate: (served: Asked, now: number) => Effect.Effect<void, StoreError>;
    /** The asks' read failed: a try more each, not due before `until`. Each stays. */
    readonly retry: (
      served: ReadonlyArray<Asked>,
      until: number,
    ) => Effect.Effect<void, StoreError>;
    /** The page of the App's installations the scan reads next: 1 to start. */
    readonly scanPage: Effect.Effect<number, StoreError>;
    /** Asks for each installation of a page, and moves the scan on to `next`, in one batch. */
    readonly askPage: (
      installationIds: ReadonlyArray<number>,
      next: number,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * The scan read the last page: asks for every installation the workspace keeps anything of
     * (an account, a live repository, settings, fair-use records, secrets: what
     * `Retention.forgetInstallation` deletes), so one GitHub no longer lists is read, and found
     * gone, too; and starts the scan over.
     * One batch.
     */
    readonly askKnown: (now: number) => Effect.Effect<void, StoreError>;
  }
>()("@mergeloop/workspace/Discovered") {
  static readonly layer = Layer.effect(
    Discovered,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;

      const keys = (asks: ReadonlyArray<AskKey>) =>
        Effect.gen(function* () {
          if (asks.length > MAX_ASKS) {
            return yield* new StoreError({ message: `${asks.length} asks pass ${MAX_ASKS}` });
          }
          for (const a of asks) {
            yield* integers({ installationId: a.installationId }, 1);
            yield* naturals({ repoId: a.repoId });
          }
          return yield* boundedList(
            "asks",
            asks.map((a) => [a.installationId, a.repoId]),
          );
        });

      const upsertAsks = (json: string, now: number) =>
        sql`INSERT INTO reread_asks (installation, repository, due_at)
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ${now}
          FROM json_each(${json}) WHERE true
          ON CONFLICT (installation, repository) DO UPDATE SET gen = gen + 1`;

      /**
       * Deletes each served ask still at the generation served; the rest were asked again while
       * their read was in flight: due at once, their tries cleared.
       */
      const settling = (served: ReadonlyArray<Asked>, now: number) =>
        Effect.gen(function* () {
          const json = yield* boundedList(
            "served asks",
            served.map((a) => [a.installationId, a.repoId, a.gen]),
          );
          const of = sql`SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
            FROM json_each(${json})`;
          return [
            sql`DELETE FROM reread_asks WHERE (installation, repository, gen) IN
              (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
                json_extract(value, '$[2]') FROM json_each(${json}))`,
            sql`UPDATE reread_asks SET due_at = ${now}, tries = 0
              WHERE (installation, repository) IN (${of})`,
          ] as const;
        });

      const askOf = (row: {
        installation: number;
        repository: number;
        gen: number;
        tries: number;
      }): Asked => ({
        installationId: row.installation,
        repoId: row.repository,
        gen: row.gen,
        tries: row.tries,
      });

      const workspaceUpsert = (w: Workspace, now: number) =>
        sql`INSERT INTO workspaces (installation_id, account, account_type, avatar_url, updated_at)
          VALUES (${w.installationId}, ${w.account}, ${w.accountType}, ${w.avatarUrl}, ${now})
          ON CONFLICT (installation_id) DO UPDATE SET account = excluded.account,
            account_type = excluded.account_type, avatar_url = excluded.avatar_url,
            updated_at = excluded.updated_at
          WHERE workspaces.account <> excluded.account
            OR workspaces.account_type <> excluded.account_type
            OR workspaces.avatar_url <> excluded.avatar_url`;

      return Discovered.of({
        ask: (asks, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            if (asks.length === 0) return;
            yield* upsertAsks(yield* keys(asks), now);
          }).pipe(wrap("ask to read again")),

        due: (now, limit, skip) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            if (limit < 1 || limit > 100) {
              return yield* new StoreError({ message: `a due list of ${limit}: 1 to 100` });
            }
            const skipped = yield* keys(skip);
            const notSkipped = sql`(installation, repository) NOT IN
              (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
                FROM json_each(${skipped}))`;
            const first = sql`SELECT installation, repository FROM reread_asks
              WHERE due_at <= ${now} AND ${notSkipped}
              ORDER BY due_at, installation, repository LIMIT ${limit}`;
            type Row = { installation: number; repository: number; gen: number; tries: number };
            const [asks, covered] = yield* batch.run([
              sql<Row>`SELECT installation, repository, gen, tries FROM reread_asks
                WHERE (installation, repository) IN (${first})
                ORDER BY due_at, installation, repository`,
              sql<Row>`SELECT installation, repository, gen, tries FROM reread_asks
                WHERE repository <> 0 AND due_at <= ${now} AND ${notSkipped}
                  AND installation IN
                    (SELECT installation FROM (${first}) WHERE repository = 0)
                ORDER BY installation, due_at, repository LIMIT ${MAX_COVERED}`,
            ]);
            const installations = new Set(
              asks.filter((a) => a.repository === 0).map((a) => a.installation),
            );
            const coveredOf = new Map<number, Array<Asked>>();
            for (const c of covered) {
              const list = coveredOf.get(c.installation) ?? [];
              list.push(askOf(c));
              coveredOf.set(c.installation, list);
            }
            return asks
              .filter((a) => a.repository === 0 || !installations.has(a.installation))
              .map((a) => ({
                ask: askOf(a),
                covered:
                  a.repository === 0
                    ? (coveredOf.get(a.installation) ?? []).slice(0, MAX_COVERED)
                    : [],
              }));
          }).pipe(wrap("read due asks")),

        hold: (holder, now, until) =>
          Effect.gen(function* () {
            yield* naturals({ now, until });
            yield* recordFits("reread_runs", { holder });
            const rows = yield* sql<{ holder: string }>`INSERT INTO reread_runs
                (id, holder, held_until) VALUES (1, ${holder}, ${until})
              ON CONFLICT (id) DO UPDATE SET holder = excluded.holder,
                held_until = excluded.held_until
              WHERE reread_runs.held_until <= ${now}
              RETURNING holder`;
            return rows.length === 1;
          }).pipe(wrap("hold the reread run")),
        release: (holder) =>
          sql`UPDATE reread_runs SET held_until = 0 WHERE holder = ${holder}`.pipe(
            Effect.asVoid,
            wrap("release the reread run"),
          ),

        writeInstallation: (workspace, listing, served, now) =>
          Effect.gen(function* () {
            const installationId = workspace.installationId;
            yield* integers({ installationId }, 1);
            yield* naturals({ now });
            yield* recordFits("workspaces", {
              account: workspace.account,
              account_type: workspace.accountType,
              avatar_url: workspace.avatarUrl,
            });
            const settle = yield* settling(served, now);
            if (Option.isNone(listing)) {
              yield* batch.run([workspaceUpsert(workspace, now), ...settle]);
              return;
            }
            const repos = listing.value;
            if (repos.length > MAX_LISTED) {
              return yield* new StoreError({
                message: `a listing of ${repos.length} repositories`,
              });
            }
            const token = crypto.randomUUID();
            const ids = new Set<number>();
            const names = new Set<string>();
            const rows: Array<readonly [number, string, number, number]> = [];
            for (const r of repos) {
              yield* integers({ repoId: r.repoId }, 1);
              const name = r.name.toString();
              yield* recordFits("reread_listing", { token, name });
              if (ids.has(r.repoId) || names.has(name)) {
                return yield* new StoreError({ message: `repository ${r.repoId} listed twice` });
              }
              ids.add(r.repoId);
              names.add(name);
              rows.push([r.repoId, name, bit(r.private), bit(r.hasConfig)]);
            }
            const listed = sql`SELECT repo_id FROM reread_listing WHERE token = ${token}`;
            const mine = installationId;
            yield* batch.run([
              workspaceUpsert(workspace, now),
              ...chunksOf(rows, (r) => utf8Bytes(JSON.stringify(r)), LIST_BYTES).map(
                (run) => sql`INSERT INTO reread_listing (token, repo_id, name, private, has_config)
                  SELECT ${token}, json_extract(value, '$[0]'), json_extract(value, '$[1]'),
                    json_extract(value, '$[2]'), json_extract(value, '$[3]')
                  FROM json_each(${JSON.stringify(run)})`,
              ),
              // GitHub's whole listing lacks it: the installation no longer has it.
              sql`UPDATE repos SET gone_at = ${now}
                WHERE gone_at IS NULL AND installation_id = ${mine} AND repo_id NOT IN (${listed})`,
              // It is this installation's now: transferred from the other.
              sql`UPDATE repos SET gone_at = ${now}
                WHERE gone_at IS NULL AND installation_id <> ${mine} AND repo_id IN (${listed})`,
              // Names move among the live rows, which are all listed now, through a placeholder
              // no repository can have (GitHub's names all hold a slash), so no swap collides.
              sql`UPDATE repos SET name = '~' || repos.repo_id FROM reread_listing l
                WHERE l.token = ${token} AND repos.installation_id = ${mine}
                  AND repos.repo_id = l.repo_id AND repos.gone_at IS NULL AND repos.name <> l.name`,
              sql`INSERT INTO repos (installation_id, repo_id, name, private, has_config)
                SELECT ${mine}, repo_id, name, private, has_config FROM reread_listing
                WHERE token = ${token}
                ON CONFLICT (installation_id, repo_id) DO UPDATE SET name = excluded.name,
                  private = excluded.private, has_config = excluded.has_config, gone_at = NULL
                WHERE repos.name <> excluded.name OR repos.private IS NOT excluded.private
                  OR repos.has_config <> excluded.has_config OR repos.gone_at IS NOT NULL`,
              sql`DELETE FROM reread_listing WHERE token = ${token}`,
              ...settle,
            ]);
          }).pipe(wrap("write an installation's read")),

        writeRepository: (installationId, repo, served, now) =>
          Effect.gen(function* () {
            yield* integers({ installationId, repoId: repo.repoId }, 1);
            yield* naturals({ now });
            const name = repo.name.toString();
            yield* recordFits("repos", { name });
            const settle = yield* settling([served], now);
            const holder = sql`EXISTS (SELECT 1 FROM repos WHERE installation_id = ${installationId}
              AND gone_at IS NULL AND name = ${name} AND repo_id <> ${repo.repoId})`;
            const [held] = yield* batch.run([
              sql<{ held: number }>`SELECT ${holder} AS held`,
              sql`UPDATE repos SET gone_at = ${now}
                WHERE gone_at IS NULL AND installation_id <> ${installationId}
                  AND repo_id = ${repo.repoId} AND NOT ${holder}`,
              sql`INSERT INTO repos (installation_id, repo_id, name, private, has_config)
                SELECT ${installationId}, ${repo.repoId}, ${name}, ${bit(repo.private)},
                  ${bit(repo.hasConfig)} WHERE NOT ${holder}
                ON CONFLICT (installation_id, repo_id) DO UPDATE SET name = excluded.name,
                  private = excluded.private, has_config = excluded.has_config, gone_at = NULL
                WHERE repos.name <> excluded.name OR repos.private IS NOT excluded.private
                  OR repos.has_config <> excluded.has_config OR repos.gone_at IS NOT NULL`,
              sql`INSERT INTO reread_asks (installation, repository, due_at)
                SELECT ${installationId}, 0, ${now} WHERE ${holder}
                ON CONFLICT (installation, repository) DO UPDATE SET gen = gen + 1`,
              ...settle,
            ]);
            return held[0]?.held !== 1;
          }).pipe(wrap("write a repository's read")),

        settle: (served, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            if (served.length === 0) return;
            yield* batch.run(yield* settling(served, now));
          }).pipe(wrap("settle asks")),

        escalate: (served, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const settle = yield* settling([served], now);
            yield* batch.run([
              upsertAsks(JSON.stringify([[served.installationId, 0]]), now),
              ...settle,
            ]);
          }).pipe(wrap("ask for the installation instead")),

        retry: (served, until) =>
          Effect.gen(function* () {
            yield* naturals({ until });
            if (served.length === 0) return;
            const json = yield* keys(served);
            yield* sql`UPDATE reread_asks SET tries = tries + 1, due_at = ${until}
              WHERE (installation, repository) IN
                (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
                  FROM json_each(${json}))`;
          }).pipe(wrap("retry asks")),

        scanPage: sql<{ next_page: number }>`SELECT next_page FROM reread_scan WHERE id = 1`.pipe(
          Effect.map((rows) => rows[0]?.next_page ?? 1),
          wrap("read the scan's page"),
        ),
        askPage: (installationIds, next, now) =>
          Effect.gen(function* () {
            yield* integers({ next }, 1);
            yield* naturals({ now });
            const json = yield* keys(
              installationIds.map((id) => ({ installationId: id, repoId: 0 })),
            );
            yield* batch.run([
              upsertAsks(json, now),
              sql`INSERT INTO reread_scan (id, next_page) VALUES (1, ${next})
                ON CONFLICT (id) DO UPDATE SET next_page = excluded.next_page`,
            ]);
          }).pipe(wrap("ask for a page of installations")),
        askKnown: (now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            yield* batch.run([
              sql`INSERT INTO reread_asks (installation, repository, due_at)
                SELECT installation_id, 0, ${now} FROM
                  (SELECT installation_id FROM workspaces
                    UNION SELECT installation_id FROM repos WHERE gone_at IS NULL
                    UNION SELECT installation_id FROM workspace_settings
                    UNION SELECT installation_id FROM fair_use
                    UNION SELECT CAST(substr(scope, 14) AS INTEGER) FROM secrets
                      WHERE scope LIKE 'installation:%')
                WHERE installation_id > 0
                ON CONFLICT (installation, repository) DO UPDATE SET gen = gen + 1`,
              sql`INSERT INTO reread_scan (id, next_page) VALUES (1, 1)
                ON CONFLICT (id) DO UPDATE SET next_page = 1`,
            ]);
          }).pipe(wrap("ask for every known installation")),
      });
    }),
  );
}
