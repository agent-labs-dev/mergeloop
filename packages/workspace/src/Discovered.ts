// What discovery keeps and writes (`@mergeloop/discovery`): the asks to read an installation, or
// one repository of it, again from GitHub; what GitHub last showed of each installation (gone,
// suspended); and the records those reads write. Every write here takes what the caller read of
// GitHub, as the App, in the same run; nothing here can tell, so the caller must have read it (as
// `Workspaces.setEnabled` trusts its caller with an id).
//
// The asks are a set with a generation: asking again bumps `gen`. A read is served by the asks it
// took (`due`), with their generations; settling one deletes it only at that generation, so an
// ask that came while the read was in flight stays, due just after the run's time, for the next.
// Each write and the settling of the asks it served are one batch: an ask is gone only once its
// read is written.
//
// One run at a time holds `reread_runs` (`hold`), and only as the App that first held it: a run as
// another App holds nothing. Every batch a run writes begins by writing a `reread_guard` row whose
// CHECK holds only while that run is the holder, and ends by deleting it: a run that has lost its
// hold, to another after its time ran out, writes nothing at all. To change the App on purpose, an
// operator deletes the one row of `reread_app` (`DELETE FROM reread_app`); every installation of
// the old App is then gone to the new one, and forgotten `GONE_GRACE_MS` after.
//
// Nothing here deletes on one answer of GitHub's. An installation GitHub says does not exist is
// gone (`markGone`): its live repositories retired, which stops their queues, and undone by one
// later sighting (`writeInstallation`). Its secrets, settings, fair-use records and account are
// deleted (`forget`) only once GitHub has said so twice, `GONE_GRACE_MS` or more apart, with no
// sighting between: each statement of the deleting batch checks it.
//
// A repository's write is held to what one read can say. An installation's listing retires only
// the repositories its caller confirmed gone; one repository's read retires nothing of that
// installation, and when another live repository there holds the name GitHub now gives it
// (renamed or gone, which one read cannot tell), it writes nothing and asks for the whole
// installation instead.
import type { RepoName } from "@mergeloop/core";
import { StoreError, wrap } from "@mergeloop/store/errors";
import { bit, DAY_MS, integers, naturals, utf8Bytes } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { Batch } from "./Batch.ts";
import { boundedList, chunksOf, LIST_BYTES, recordFits } from "./internal.ts";
import { REMAINING_CAP, type Swept, sweepSize } from "./Sessions.ts";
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
  /** For a repository's ask: the name its row in the installation holds. `None`: no row. */
  readonly name: Option.Option<string>;
}

/** A repository as GitHub showed it. */
export interface Shown {
  readonly repoId: number;
  readonly name: RepoName;
  readonly private: boolean;
  /** Whether its default branch has the config file. `None`: GitHub would not say. */
  readonly hasConfig: Option.Option<boolean>;
}

/** An installation's repositories, as its listing showed them, and those confirmed gone. */
export interface Listed {
  readonly repos: ReadonlyArray<Shown>;
  /**
   * Live rows of the installation the listing lacks that the caller confirmed gone. One it
   * lacks and keeps must hold no name the listing gives another, or the batch fails whole.
   */
  readonly retire: ReadonlyArray<number>;
}

/** A live repository of an installation, as its row holds it. */
export interface LiveRepo {
  readonly repoId: number;
  readonly name: string;
}

/** How taking the one run went. */
export type Hold =
  | { readonly _tag: "Held" }
  /** Another run holds it. */
  | { readonly _tag: "Busy" }
  /** Discovery first ran as another App: this one holds nothing. */
  | { readonly _tag: "OtherApp"; readonly appId: number };

/** The most asks one `ask` takes. */
export const MAX_ASKS = 1000;

/** The most repository asks an installation's unit may carry. */
export const MAX_COVERED = 999;

/** The most asks one write settles: an installation's, and what it carries. */
export const MAX_SERVED = MAX_COVERED + 1;

/** The most units one `due` returns. */
export const MAX_UNITS = 100;

/** The most repositories one installation's write takes: `MAX_LISTING_PAGES` of 100. */
export const MAX_LISTED = 5000;

/** The most live rows `liveOf` returns. */
export const MAX_LIVE = 10_000;

/**
 * How long an installation GitHub says does not exist must stay so before what it kept is
 * deleted: two answers of GitHub's at least this far apart, with no sighting between.
 */
export const GONE_GRACE_MS = 7 * DAY_MS;

/**
 * How soon an installation GitHub said does not exist is read again: a moment's 404 stops its
 * queues no longer than this, and the second answer comes within this of the grace's end.
 */
export const GONE_RECHECK_MS = 60 * 60 * 1000;

/** Whether a batch failed at the guard's CHECK, as SQLite and D1 say it, down its causes. */
const guardFailed = (e: unknown): boolean => {
  for (let at = e, n = 0; at !== undefined && at !== null && n < 6; n++) {
    const message = (at as { message?: unknown }).message;
    if (typeof message === "string" && message.includes("held = 1")) return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
};

export class Discovered extends Context.Service<
  Discovered,
  {
    /**
     * Keeps each ask, due at `now`, as one statement: an ask already kept gets a new generation
     * and keeps when it is due. Returns once it is committed. Needs no hold: asking writes
     * nothing but asks.
     */
    readonly ask: (asks: ReadonlyArray<AskKey>, now: number) => Effect.Effect<void, StoreError>;
    /**
     * Up to `limit` (1 to `MAX_UNITS`) asks due at `now`, by when they were due; each
     * installation's with up to `covered` (0 to `MAX_COVERED`) asks of its repositories that are
     * due, by when they were due, its own; each repository's with the name its row holds. One
     * call.
     */
    readonly due: (
      now: number,
      limit: number,
      covered: number,
    ) => Effect.Effect<ReadonlyArray<Unit>, StoreError>;
    /**
     * The one run, as `holder` and as App `appId`, until `until`, if no other holds it at `now`.
     * The first App to hold it is kept: another holds nothing.
     */
    readonly hold: (
      holder: string,
      appId: number,
      now: number,
      until: number,
    ) => Effect.Effect<Hold, StoreError>;
    /** Lets the run go, if `holder` still holds it. */
    readonly release: (holder: string) => Effect.Effect<void, StoreError>;
    /** The installation's live repositories, by id, up to `MAX_LIVE`. */
    readonly liveOf: (installationId: number) => Effect.Effect<ReadonlyArray<LiveRepo>, StoreError>;
    /**
     * An installation's read, written, and the asks it served settled, in one batch of
     * `holder`'s. Its account; its state (suspended or not; gone no longer). With `listing`: its
     * repositories are those, by id, with these names and visibilities, and these config files
     * (one GitHub would not say keeps what it had, 0 for a new row); live rows of its ids in
     * another installation are retired (the transfer `Workspaces.setEnabled` records); a former
     * row of one of its ids is live again, settings and all; of its live rows the listing lacks,
     * those in `retire` are retired, the rest stay. `None` for a suspended installation, whose
     * repositories cannot be read: they stay as they are. With `again`, the asks are not settled
     * but left due just after `now`: the read is to be made again by the next run.
     */
    readonly writeInstallation: (
      holder: string,
      workspace: Workspace,
      suspended: boolean,
      listing: Option.Option<Listed>,
      served: ReadonlyArray<Asked>,
      now: number,
      again?: boolean,
    ) => Effect.Effect<void, StoreError>;
    /**
     * One repository's read, written, and its ask settled, in one batch of `holder`'s: live in
     * the installation under its name (retiring a live row of its id in another installation, as
     * a transfer), with its visibility and config file. Unless another live repository of the
     * installation holds that name: then nothing is written and the installation is asked for
     * instead. True when it wrote.
     */
    readonly writeRepository: (
      holder: string,
      installationId: number,
      repo: Shown,
      served: Asked,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * GitHub, as the App, says the installation does not exist: in one batch of `holder`'s, it is
     * gone since the first such answer of this streak, and seen gone `now`; its live repositories
     * are retired; the asks are settled; and it is asked for again, `GONE_RECHECK_MS` on, or, once
     * it may be forgotten, just after `now`, for `forget` to settle. True when it may be
     * forgotten: gone `GONE_GRACE_MS` or longer by two answers.
     */
    readonly markGone: (
      holder: string,
      installationId: number,
      served: ReadonlyArray<Asked>,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Deletes, up to `limit` rows of each table, the secrets, settings, fair-use records and
     * account of an installation that may be forgotten (`markGone`), in one batch of `holder`'s;
     * of any other, nothing. Its billing and seats stay, as `Retention.forgetInstallation` keeps
     * them. When nothing remains, its ask goes with the batch; until then it stays, so a run that
     * stops between two calls leaves the rest asked for. Call again while `remaining` is not 0.
     */
    readonly forget: (
      holder: string,
      installationId: number,
      limit: number,
    ) => Effect.Effect<Swept, StoreError>;
    /** The asks are settled without a write, in one batch of `holder`'s. */
    readonly settle: (
      holder: string,
      served: ReadonlyArray<Asked>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** A repository's ask becomes its installation's, in one batch of `holder`'s. */
    readonly escalate: (
      holder: string,
      served: Asked,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** The ask's read failed: a try more, not due before `until`; the ask stays. */
    readonly retry: (
      holder: string,
      served: Asked,
      until: number,
    ) => Effect.Effect<void, StoreError>;
    /** The page of the App's installations the scan reads next: 1 to start. */
    readonly scanPage: Effect.Effect<number, StoreError>;
    /** Asks for each installation of a page, and moves the scan on to `next`, in one batch. */
    readonly askPage: (
      holder: string,
      installationIds: ReadonlyArray<number>,
      next: number,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * The scan read the last page, in one batch of `holder`'s: asks for each installation of it,
     * and for every installation the workspace keeps anything of (an account, a live repository,
     * settings, fair-use records, secrets: what `forget` deletes; or a state not yet forgotten),
     * so one GitHub no longer lists is read, and found gone, too; and starts the scan over.
     */
    readonly askLast: (
      holder: string,
      installationIds: ReadonlyArray<number>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
  }
>()("@mergeloop/workspace/Discovered") {
  static readonly layer = Layer.effect(
    Discovered,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;

      const keys = (asks: ReadonlyArray<AskKey>, max: number) =>
        Effect.gen(function* () {
          if (asks.length > max) {
            return yield* new StoreError({ message: `${asks.length} asks pass ${max}` });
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

      const pairs = (json: string) =>
        sql`SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(${json})`;

      /**
       * Deletes each served ask still at the generation served; the rest were asked again while
       * their read was in flight: due just after `now`, for the next run, their tries cleared.
       */
      const settling = (served: ReadonlyArray<Asked>, now: number) =>
        Effect.gen(function* () {
          if (served.length > MAX_SERVED) {
            return yield* new StoreError({ message: `${served.length} asks pass ${MAX_SERVED}` });
          }
          const json = yield* boundedList(
            "served asks",
            served.map((a) => [a.installationId, a.repoId, a.gen]),
          );
          return [
            sql`DELETE FROM reread_asks WHERE (installation, repository, gen) IN
              (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
                json_extract(value, '$[2]') FROM json_each(${json}))`,
            sql`UPDATE reread_asks SET due_at = ${now + 1}, tries = 0
              WHERE (installation, repository) IN (${pairs(json)})`,
          ] as const;
        });

      /** The asks left due just after `now`, untouched otherwise: read again by the next run. */
      const leaving = (served: ReadonlyArray<Asked>, now: number) =>
        Effect.gen(function* () {
          const json = yield* keys(served, MAX_SERVED);
          return [
            sql`UPDATE reread_asks SET due_at = ${now + 1}
              WHERE (installation, repository) IN (${pairs(json)})`,
          ] as const;
        });

      /**
       * `statements` as one batch of `holder`'s: first the guard's row, which its CHECK lets in
       * only while `holder` holds the run, last its removal. Their results, in order.
       */
      const guarded = <const S extends ReadonlyArray<Statement.Statement<object>>>(
        holder: string,
        statements: S,
      ) =>
        Effect.gen(function* () {
          const token = crypto.randomUUID();
          const results = yield* batch
            .run([
              sql`INSERT INTO reread_guard (token, held)
                SELECT ${token}, count(*) FROM reread_runs WHERE id = 1 AND holder = ${holder}`,
              ...statements,
              sql`DELETE FROM reread_guard WHERE token = ${token}`,
            ])
            .pipe(
              // The guard's CHECK, as SQLite and D1 name it: no second call to find out.
              Effect.mapError((cause) =>
                guardFailed(cause)
                  ? new StoreError({ message: `${holder} no longer holds the run` })
                  : cause,
              ),
            );
          return results.slice(1, -1) as unknown as {
            readonly [K in keyof S]: Effect.Success<S[K]>;
          };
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

      /** Seen alive, as the App: suspended or not, and gone no longer. */
      const seen = (installationId: number, suspended: boolean, now: number) =>
        sql`INSERT INTO installation_states (installation_id, suspended_at)
          VALUES (${installationId}, ${suspended ? now : null})
          ON CONFLICT (installation_id) DO UPDATE SET
            suspended_at = CASE WHEN ${bit(suspended)} = 1
              THEN coalesce(installation_states.suspended_at, ${now}) ELSE NULL END,
            gone_at = NULL, gone_seen_at = NULL`;

      /** GitHub said it does not exist twice, `GONE_GRACE_MS` or more apart, with no sighting between. */
      const forgettable = (installationId: number) =>
        sql`EXISTS (SELECT 1 FROM installation_states WHERE installation_id = ${installationId}
          AND gone_seen_at - gone_at >= ${GONE_GRACE_MS})`;

      return Discovered.of({
        ask: (asks, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            if (asks.length === 0) return;
            yield* upsertAsks(yield* keys(asks, MAX_ASKS), now);
          }).pipe(wrap("ask to read again")),

        due: (now, limit, covered) =>
          Effect.gen(function* () {
            yield* naturals({ now, covered });
            if (limit < 1 || limit > MAX_UNITS || covered > MAX_COVERED) {
              return yield* new StoreError({
                message: `${limit} units of ${covered}: 1 to ${MAX_UNITS} of 0 to ${MAX_COVERED}`,
              });
            }
            const first = sql`SELECT installation, repository FROM reread_asks
              WHERE due_at <= ${now}
              ORDER BY due_at, installation, repository LIMIT ${limit}`;
            type Row = {
              installation: number;
              repository: number;
              gen: number;
              tries: number;
              name: string | null;
            };
            const [asks, carried] = yield* batch.run([
              sql<Row>`SELECT a.installation, a.repository, a.gen, a.tries, r.name
                FROM reread_asks a LEFT JOIN repos r
                  ON r.installation_id = a.installation AND r.repo_id = a.repository
                WHERE (a.installation, a.repository) IN (${first})
                ORDER BY a.due_at, a.installation, a.repository`,
              sql<Row>`SELECT installation, repository, gen, tries, NULL AS name FROM
                (SELECT installation, repository, gen, tries, row_number() OVER
                    (PARTITION BY installation ORDER BY due_at, repository) AS n
                  FROM reread_asks
                  WHERE repository <> 0 AND due_at <= ${now} AND installation IN
                    (SELECT installation FROM (${first}) WHERE repository = 0))
                WHERE n <= ${covered}
                ORDER BY installation, n`,
            ]);
            const installations = new Set(
              asks.filter((a) => a.repository === 0).map((a) => a.installation),
            );
            const coveredOf = new Map<number, Array<Asked>>();
            for (const c of carried) {
              // Only an installation of these units carries asks: the query's own predicate.
              if (!installations.has(c.installation)) {
                return yield* new StoreError({
                  message: `installation ${c.installation} carried asks it has no unit for`,
                });
              }
              const list = coveredOf.get(c.installation) ?? [];
              list.push(askOf(c));
              coveredOf.set(c.installation, list);
            }
            const covers = (a: Row) =>
              installations.has(a.installation) &&
              (coveredOf.get(a.installation) ?? []).some((c) => c.repoId === a.repository);
            return asks
              .filter((a) => a.repository === 0 || !covers(a))
              .map((a) => ({
                ask: askOf(a),
                covered: a.repository === 0 ? (coveredOf.get(a.installation) ?? []) : [],
                name: a.repository === 0 ? Option.none() : Option.fromNullishOr(a.name),
              }));
          }).pipe(wrap("read due asks")),

        hold: (holder, appId, now, until) =>
          Effect.gen(function* () {
            yield* naturals({ now, until });
            yield* integers({ appId }, 1);
            yield* recordFits("reread_runs", { holder });
            const [, held, app] = yield* batch.run([
              sql`INSERT INTO reread_app (id, app_id) VALUES (1, ${appId})
                ON CONFLICT (id) DO NOTHING`,
              sql<{ holder: string }>`INSERT INTO reread_runs (id, holder, held_until)
                SELECT 1, ${holder}, ${until}
                WHERE (SELECT app_id FROM reread_app WHERE id = 1) = ${appId}
                ON CONFLICT (id) DO UPDATE SET holder = excluded.holder,
                  held_until = excluded.held_until
                WHERE reread_runs.held_until <= ${now}
                RETURNING holder`,
              sql<{ app_id: number }>`SELECT app_id FROM reread_app WHERE id = 1`,
            ]);
            const stored = app[0]?.app_id ?? appId;
            if (stored !== appId) return { _tag: "OtherApp", appId: stored } as const;
            return held.length === 1 ? ({ _tag: "Held" } as const) : ({ _tag: "Busy" } as const);
          }).pipe(wrap("hold the reread run")),
        release: (holder) =>
          sql`UPDATE reread_runs SET held_until = 0 WHERE holder = ${holder}`.pipe(
            Effect.asVoid,
            wrap("release the reread run"),
          ),

        liveOf: (installationId) =>
          sql<{ repo_id: number; name: string }>`SELECT repo_id, name FROM repos
            WHERE installation_id = ${installationId} AND gone_at IS NULL
            ORDER BY repo_id LIMIT ${MAX_LIVE}`.pipe(
            Effect.map((rows) => rows.map((r) => ({ repoId: r.repo_id, name: r.name }))),
            wrap("read an installation's live repositories"),
          ),

        writeInstallation: (holder, workspace, suspended, listing, served, now, again = false) =>
          Effect.gen(function* () {
            const installationId = workspace.installationId;
            yield* integers({ installationId }, 1);
            yield* naturals({ now });
            yield* recordFits("workspaces", {
              account: workspace.account,
              account_type: workspace.accountType,
              avatar_url: workspace.avatarUrl,
            });
            const settle = again ? yield* leaving(served, now) : yield* settling(served, now);
            const head = [workspaceUpsert(workspace, now), seen(installationId, suspended, now)];
            if (Option.isNone(listing)) {
              yield* guarded(holder, [...head, ...settle]);
              return;
            }
            const { repos, retire } = listing.value;
            if (repos.length > MAX_LISTED || retire.length > MAX_LIVE) {
              return yield* new StoreError({
                message: `a listing of ${repos.length} repositories, ${retire.length} to retire`,
              });
            }
            const token = crypto.randomUUID();
            const ids = new Set<number>();
            const names = new Set<string>();
            const rows: Array<readonly [number, string, number, number | null]> = [];
            for (const r of repos) {
              yield* integers({ repoId: r.repoId }, 1);
              const name = r.name.toString();
              yield* recordFits("reread_listing", { token, name });
              if (ids.has(r.repoId) || names.has(name)) {
                return yield* new StoreError({ message: `repository ${r.repoId} listed twice` });
              }
              ids.add(r.repoId);
              names.add(name);
              rows.push([
                r.repoId,
                name,
                bit(r.private),
                Option.getOrNull(Option.map(r.hasConfig, bit)),
              ]);
            }
            const gone = yield* boundedList("repositories to retire", retire);
            const listed = sql`SELECT repo_id FROM reread_listing WHERE token = ${token}`;
            const mine = installationId;
            yield* guarded(holder, [
              ...head,
              ...chunksOf(rows, (r) => utf8Bytes(JSON.stringify(r)), LIST_BYTES).map(
                (run) => sql`INSERT INTO reread_listing (token, repo_id, name, private, has_config)
                  SELECT ${token}, json_extract(value, '$[0]'), json_extract(value, '$[1]'),
                    json_extract(value, '$[2]'), coalesce(json_extract(value, '$[3]'),
                      (SELECT has_config FROM repos WHERE installation_id = ${mine}
                        AND repo_id = json_extract(value, '$[0]')), 0)
                  FROM json_each(${JSON.stringify(run)})`,
              ),
              // The listing lacks it, and the caller confirmed it gone.
              sql`UPDATE repos SET gone_at = ${now}
                WHERE gone_at IS NULL AND installation_id = ${mine}
                  AND repo_id NOT IN (${listed})
                  AND repo_id IN (SELECT value FROM json_each(${gone}))`,
              // It is this installation's now: transferred from the other.
              sql`UPDATE repos SET gone_at = ${now}
                WHERE gone_at IS NULL AND installation_id <> ${mine} AND repo_id IN (${listed})`,
              // Names move among the live rows through a placeholder no repository can have
              // (GitHub's names all hold a slash), so no swap collides.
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

        writeRepository: (holder, installationId, repo, served, now) =>
          Effect.gen(function* () {
            yield* integers({ installationId, repoId: repo.repoId }, 1);
            yield* naturals({ now });
            const name = repo.name.toString();
            yield* recordFits("repos", { name });
            const settle = yield* settling([served], now);
            const has = Option.getOrNull(Option.map(repo.hasConfig, bit));
            const taken = sql`EXISTS (SELECT 1 FROM repos WHERE installation_id = ${installationId}
              AND gone_at IS NULL AND name = ${name} AND repo_id <> ${repo.repoId})`;
            const [blocked] = yield* guarded(holder, [
              sql<{ taken: number }>`SELECT ${taken} AS taken`,
              sql`UPDATE repos SET gone_at = ${now}
                WHERE gone_at IS NULL AND installation_id <> ${installationId}
                  AND repo_id = ${repo.repoId} AND NOT ${taken}`,
              sql`INSERT INTO repos (installation_id, repo_id, name, private, has_config)
                SELECT ${installationId}, ${repo.repoId}, ${name}, ${bit(repo.private)},
                  coalesce(${has}, (SELECT has_config FROM repos
                    WHERE installation_id = ${installationId} AND repo_id = ${repo.repoId}), 0)
                WHERE NOT ${taken}
                ON CONFLICT (installation_id, repo_id) DO UPDATE SET name = excluded.name,
                  private = excluded.private, has_config = excluded.has_config, gone_at = NULL
                WHERE repos.name <> excluded.name OR repos.private IS NOT excluded.private
                  OR repos.has_config <> excluded.has_config OR repos.gone_at IS NOT NULL`,
              sql`INSERT INTO reread_asks (installation, repository, due_at)
                SELECT ${installationId}, 0, ${now} WHERE ${taken}
                ON CONFLICT (installation, repository) DO UPDATE SET gen = gen + 1`,
              ...settle,
            ]);
            return blocked[0]?.taken !== 1;
          }).pipe(wrap("write a repository's read")),

        markGone: (holder, installationId, served, now) =>
          Effect.gen(function* () {
            yield* integers({ installationId }, 1);
            yield* naturals({ now });
            const settle = yield* settling(served, now);
            const results = yield* guarded(holder, [
              sql`INSERT INTO installation_states (installation_id, gone_at, gone_seen_at)
                VALUES (${installationId}, ${now}, ${now})
                ON CONFLICT (installation_id) DO UPDATE SET
                  gone_at = coalesce(installation_states.gone_at, excluded.gone_at),
                  gone_seen_at = max(coalesce(installation_states.gone_seen_at, 0),
                    excluded.gone_seen_at)`,
              sql`UPDATE repos SET gone_at = ${now}
                WHERE installation_id = ${installationId} AND gone_at IS NULL`,
              ...settle,
              // Asked again: soon, for a moment's 404 to heal; at once, once it may be forgotten,
              // until `forget` is done. Unless an ask is left already.
              sql`INSERT INTO reread_asks (installation, repository, due_at)
                SELECT ${installationId}, 0, CASE WHEN ${forgettable(installationId)}
                  THEN ${now + 1} ELSE ${now + GONE_RECHECK_MS} END
                ON CONFLICT (installation, repository) DO NOTHING`,
              sql<{ ok: number }>`SELECT ${forgettable(installationId)} AS ok`,
            ]);
            const last = results[results.length - 1] as ReadonlyArray<{ ok: number }>;
            return last[0]?.ok === 1;
          }).pipe(wrap("mark an installation gone")),

        forget: (holder, installationId, limit) =>
          Effect.gen(function* () {
            yield* integers({ installationId }, 1);
            yield* sweepSize(limit);
            const scope = `installation:${installationId}`;
            const may = forgettable(installationId);
            const chunk = (table: string, where: Statement.Fragment) =>
              sql<{ n: number }>`DELETE FROM ${sql.literal(table)} WHERE ${may} AND rowid IN
                (SELECT rowid FROM ${sql.literal(table)} WHERE ${where} LIMIT ${limit})
                RETURNING 1 AS n`;
            const mine = sql`installation_id = ${installationId}`;
            const due = (from: Statement.Fragment) =>
              sql`(SELECT count(*) FROM (SELECT 1 ${from} LIMIT ${REMAINING_CAP}))`;
            const left = sql`min(
                ${due(sql`FROM secrets WHERE scope = ${scope}`)}
                + ${due(sql`FROM workspace_settings WHERE ${mine}`)}
                + ${due(sql`FROM fair_use WHERE ${mine}`)}
                + ${due(sql`FROM workspaces WHERE ${mine}`)}, ${REMAINING_CAP})`;
            const results = yield* guarded(holder, [
              chunk("secrets", sql`scope = ${scope}`),
              chunk("workspace_settings", mine),
              chunk("fair_use", mine),
              chunk("workspaces", mine),
              // Done: its ask, which `markGone` left for this, goes.
              sql`DELETE FROM reread_asks WHERE installation = ${installationId}
                AND repository = 0 AND ${may} AND ${left} = 0`,
              sql<{ n: number }>`SELECT CASE WHEN ${may} THEN ${left} ELSE 0 END AS n`,
            ]);
            const remaining = results[5];
            let deleted = 0;
            for (const r of results.slice(0, 4)) deleted += r.length;
            return { deleted, remaining: remaining[0]?.n ?? 0 };
          }).pipe(wrap("forget an installation")),

        settle: (holder, served, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            if (served.length === 0) return;
            yield* guarded(holder, yield* settling(served, now));
          }).pipe(wrap("settle asks")),

        escalate: (holder, served, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const settle = yield* settling([served], now);
            yield* guarded(holder, [
              upsertAsks(JSON.stringify([[served.installationId, 0]]), now),
              ...settle,
            ]);
          }).pipe(wrap("ask for the installation instead")),

        retry: (holder, served, until) =>
          Effect.gen(function* () {
            yield* naturals({ until });
            yield* integers({ installationId: served.installationId }, 1);
            yield* guarded(holder, [
              sql`UPDATE reread_asks SET tries = tries + 1, due_at = ${until}
                WHERE installation = ${served.installationId}
                  AND repository = ${served.repoId}`,
            ]);
          }).pipe(wrap("retry an ask")),

        scanPage: sql<{ next_page: number }>`SELECT next_page FROM reread_scan WHERE id = 1`.pipe(
          Effect.map((rows) => rows[0]?.next_page ?? 1),
          wrap("read the scan's page"),
        ),
        askPage: (holder, installationIds, next, now) =>
          Effect.gen(function* () {
            yield* integers({ next }, 1);
            yield* naturals({ now });
            const json = yield* keys(
              installationIds.map((id) => ({ installationId: id, repoId: 0 })),
              MAX_ASKS,
            );
            yield* guarded(holder, [
              upsertAsks(json, now),
              sql`INSERT INTO reread_scan (id, next_page) VALUES (1, ${next})
                ON CONFLICT (id) DO UPDATE SET next_page = excluded.next_page`,
            ]);
          }).pipe(wrap("ask for a page of installations")),
        askLast: (holder, installationIds, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const json = yield* keys(
              installationIds.map((id) => ({ installationId: id, repoId: 0 })),
              MAX_ASKS,
            );
            yield* guarded(holder, [
              upsertAsks(json, now),
              sql`INSERT INTO reread_asks (installation, repository, due_at)
                SELECT installation_id, 0, ${now} FROM
                  (SELECT installation_id FROM workspaces
                    UNION SELECT installation_id FROM repos WHERE gone_at IS NULL
                    UNION SELECT installation_id FROM workspace_settings
                    UNION SELECT installation_id FROM fair_use
                    UNION SELECT installation_id FROM installation_states
                      WHERE gone_at IS NULL OR gone_seen_at - gone_at < ${GONE_GRACE_MS}
                    UNION SELECT CAST(substr(scope, 14) AS INTEGER) FROM secrets
                      WHERE scope >= 'installation:' AND scope < 'installation;')
                WHERE installation_id > 0
                ON CONFLICT (installation, repository) DO UPDATE SET gen = gen + 1`,
              sql`INSERT INTO reread_scan (id, next_page) VALUES (1, 1)
                ON CONFLICT (id) DO UPDATE SET next_page = 1`,
            ]);
          }).pipe(wrap("ask for the last page and every known installation")),
      });
    }),
  );
}
