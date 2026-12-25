// The drain broken twenty-four ways, for the model to catch: the first review's four (retire on a
// 5xx, swallow an ask that arrives mid-read, skip the budget, write a payload's name), four more
// of the author's, the second review's five, the third review's four still standing (its streak
// went with deleting), three of the third round's blockers, and the fourth round's four
// (liveness written by a second writer, revival by timestamp, `known` counting the gone, a
// transient store failure counted as a try). Each is the real drain with one thing wrong: what
// one of its reads answers it, or one statement of the store, changed in one place.
import { RepoName } from "@mergeloop/core";
import { GitHubFailed, isBudgetExceeded } from "@mergeloop/github";
import { StoreError } from "@mergeloop/store/errors";
import { Discovered, storeFault } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { type Run, SERVE, type Serve } from "../../src/drain.ts";
import type { Variant } from "../model/explore.ts";
import { probe } from "../support/db.ts";

/** The real drain, its reads changed by `gh` before it sees them. */
const reading = (gh: (run: Run) => Partial<Run["gh"]>): Serve => {
  const changed = (run: Run): Run => ({ ...run, gh: { ...run.gh, ...gh(run) } });
  return {
    installation: (run, unit) => SERVE.installation(changed(run), unit),
    repository: (run, unit) => SERVE.repository(changed(run), unit),
  };
};

/** The fixture's own statement: not one of the drain's calls. */
const uncounted = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.tap(self, () =>
    Effect.sync(() => {
      probe.calls--;
    }),
  );

/** The store, with `f` changing what it does. */
const storeWith =
  (f: (d: Discovered["Service"], sql: SqlClient.SqlClient) => Partial<Discovered["Service"]>) =>
  (d: Discovered["Service"]) =>
    Effect.map(SqlClient.SqlClient, (sql) => Discovered.of({ ...d, ...f(d, sql) }));

type Keyed = { installationId: number; repoId: number; gen: number };

/** Each served ask's generation read anew: one asked mid-read is settled too. */
const swallowInFlight = storeWith((d, sql) => {
  const current = <A extends Keyed>(asks: ReadonlyArray<A>) =>
    Effect.forEach(asks, (a) =>
      Effect.map(
        uncounted(
          sql<{ gen: number }>`SELECT gen FROM reread_asks
            WHERE installation = ${a.installationId} AND repository = ${a.repoId}`.pipe(
            Effect.orDie,
          ),
        ),
        (rows) => ({ ...a, gen: rows[0]?.gen ?? a.gen }),
      ),
    );
  return {
    writeInstallation: (h, i, l, settled, now, kept) =>
      Effect.flatMap(current(settled), (s) => d.writeInstallation(h, i, l, s, now, kept)),
    writeRepository: (h, i, r, served, now) =>
      Effect.flatMap(current([served]), ([s]) => d.writeRepository(h, i, r, s ?? served, now)),
    settle: (h, served, now) => Effect.flatMap(current(served), (s) => d.settle(h, s, now)),
    escalate: (h, served, now) =>
      Effect.flatMap(current([served]), ([s]) => d.escalate(h, s ?? served, now)),
    sighted: (h, sighting, served, now) =>
      Effect.flatMap(current(served), (s) => d.sighted(h, sighting, s, now)),
  };
});

/** `ask` with its `ON CONFLICT ... gen = gen + 1` gone: a repeat changes nothing. */
const askNoBump = storeWith((_, sql) => ({
  ask: (asks, now) =>
    Effect.forEach(
      asks,
      (a) =>
        sql`INSERT OR IGNORE INTO reread_asks (installation, repository, due_at)
          VALUES (${a.installationId}, ${a.repoId}, ${now})`,
      { discard: true },
    ).pipe(Effect.orDie),
}));

/** The asks settled before the read is written, in a call of their own. */
const settleFirst = storeWith((d) => ({
  writeInstallation: (h, i, l, settled, now, kept) =>
    Effect.andThen(
      uncounted(d.settle(h, settled, now)),
      d.writeInstallation(h, i, l, [], now, kept),
    ),
}));

/** What people set wiped by every installation's write. */
const wipeUserSettings = storeWith((d, sql) => ({
  writeInstallation: (h, i, l, settled, now, kept) =>
    Effect.andThen(
      d.writeInstallation(h, i, l, settled, now, kept),
      uncounted(
        sql`UPDATE repos SET enabled = NULL, config_error = NULL
          WHERE installation_id = ${i}`.pipe(Effect.orDie),
      ),
    ),
}));

/** No lease: every run takes it, whoever holds it. */
const noLease = storeWith((_, sql) => ({
  // Two statements, counted as the one call a hold is.
  hold: (holder, appId) =>
    Effect.andThen(
      uncounted(
        sql`INSERT INTO reread_app (id, app_id) VALUES (1, ${appId}) ON CONFLICT (id) DO NOTHING`,
      ),
      sql`INSERT INTO reread_runs (id, holder, held_until) VALUES (1, ${holder}, 0)
        ON CONFLICT (id) DO UPDATE SET holder = excluded.holder`,
    ).pipe(Effect.orDie, Effect.as({ _tag: "Held" } as const)),
}));

/** No backoff: a failed read is due again at once, and no try counted. */
const noBackoff = storeWith(() => ({ retry: () => Effect.void }));

/** A repository's ask that asks for its installation retires its row first, on its own word. */
const retireOnOwnerMismatch = storeWith((d, sql) => ({
  escalate: (h, served, now) =>
    Effect.andThen(
      uncounted(
        sql`UPDATE repos SET gone_at = ${now} WHERE installation_id = ${served.installationId}
          AND repo_id = ${served.repoId} AND gone_at IS NULL`.pipe(Effect.orDie),
      ),
      d.escalate(h, served, now),
    ),
}));

/** An installation seen alive is put back as gone: gone never clears. */
const clearGoneAtNever = storeWith((d, sql) => ({
  sighted: (h, sighting, served, now) =>
    Effect.gen(function* () {
      if (sighting._tag === "Gone") return yield* d.sighted(h, sighting, served, now);
      const i = sighting.workspace.installationId;
      const prev = yield* uncounted(
        sql<{ gone_at: number | null }>`SELECT gone_at FROM installation_states
          WHERE installation_id = ${i}`.pipe(Effect.orDie),
      );
      const live = yield* d.sighted(h, sighting, served, now);
      const was = prev[0]?.gone_at;
      if (was !== null && was !== undefined) {
        yield* uncounted(
          sql`UPDATE installation_states SET gone_at = ${was}, suspended_at = NULL
            WHERE installation_id = ${i}`.pipe(Effect.orDie),
        );
      }
      return live;
    }),
}));

/**
 * Blocker 1 of round three: an installation seen alive is recorded alive only once its listing
 * is written: its answer kept back with the listing, as round two wrote it.
 */
const aliveOnlyWithItsListing = storeWith((d, sql) => {
  type Alive = Extract<Parameters<typeof d.sighted>[1], { _tag: "Alive" }>;
  const seen = new Map<number, Alive>();
  return {
    sighted: (h, sighting, served, now) =>
      Effect.gen(function* () {
        // Gone, or suspended (which settles its asks): as the drain writes it.
        if (sighting._tag === "Gone" || served.length > 0) {
          return yield* d.sighted(h, sighting, served, now);
        }
        const i = sighting.workspace.installationId;
        seen.set(i, sighting);
        const rows = yield* uncounted(
          sql<{ repo_id: number; name: string }>`SELECT repo_id, name FROM repos
            WHERE installation_id = ${i} AND gone_at IS NULL ORDER BY repo_id`.pipe(Effect.orDie),
        );
        probe.calls++;
        return rows.map((r) => ({ repoId: r.repo_id, name: r.name }));
      }),
    writeInstallation: (h, i, l, settled, now, kept) =>
      Effect.gen(function* () {
        const s = seen.get(i);
        if (s !== undefined) yield* uncounted(d.sighted(h, s, [], now));
        yield* d.writeInstallation(h, i, l, settled, now, kept);
      }),
  };
});

/** Round four: a repository's read clears its installation's gone itself, a second writer. */
const livenessBySecondWriter = (): Variant => {
  let reading = false;
  return {
    serve: {
      installation: SERVE.installation,
      repository: (run, unit) =>
        Effect.suspend(() => {
          reading = true;
          return SERVE.repository(run, unit);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              reading = false;
            }),
          ),
        ),
    },
    store: storeWith((d, sql) => ({
      sighted: (h, sighting, served, now) =>
        reading && sighting._tag === "Alive"
          ? sql`UPDATE installation_states SET gone_at = NULL
              WHERE installation_id = ${sighting.workspace.installationId}`.pipe(
              Effect.orDie,
              Effect.as([]),
            )
          : d.sighted(h, sighting, served, now),
    })),
  };
};

/** Round four, blocker 1: a sighting brings back every row retired when it went gone. */
const revivalByTimestamp = storeWith((d, sql) => ({
  sighted: (h, sighting, served, now) =>
    Effect.gen(function* () {
      if (sighting._tag === "Gone") return yield* d.sighted(h, sighting, served, now);
      const i = sighting.workspace.installationId;
      const prev = yield* uncounted(
        sql<{ gone_at: number | null }>`SELECT gone_at FROM installation_states
          WHERE installation_id = ${i}`.pipe(Effect.orDie),
      );
      const at = prev[0]?.gone_at ?? null;
      if (at !== null) {
        yield* uncounted(
          sql`UPDATE repos SET gone_at = NULL WHERE installation_id = ${i} AND gone_at = ${at}
            AND NOT EXISTS (SELECT 1 FROM repos o WHERE o.gone_at IS NULL
              AND (o.repo_id = repos.repo_id OR (o.installation_id = ${i} AND o.name = repos.name)))`.pipe(
            Effect.orDie,
          ),
        );
      }
      return yield* d.sighted(h, sighting, served, now);
    }),
}));

/** Round four, blocker 2: `known` counts installations seen gone, oldest first. */
const knownIncludesGone = storeWith((_, sql) => ({
  known: sql<{ i: number }>`SELECT installation_id AS i FROM
      (SELECT installation_id FROM workspaces
        UNION SELECT installation_id FROM repos WHERE gone_at IS NULL
        UNION SELECT installation_id FROM workspace_settings
        UNION SELECT installation_id FROM installation_states
        UNION SELECT CAST(substr(scope, 14) AS INTEGER) FROM secrets
          WHERE scope >= 'installation:' AND scope < 'installation;')
    WHERE installation_id > 0 ORDER BY 1 LIMIT 1000`.pipe(
    Effect.map((rows) => rows.map((r) => r.i)),
    Effect.orDie,
  ),
}));

/** Round four, blocker 3: a store that failed for a moment, taken for the unit's own refusal. */
const transientAsTry = storeWith((d) => {
  const own = <A>(self: Effect.Effect<A, StoreError>) =>
    Effect.mapError(self, (e) =>
      storeFault(e) === "Store" ? new StoreError({ message: e.message }) : e,
    );
  return {
    sighted: (...a) => own(d.sighted(...a)),
    writeInstallation: (...a) => own(d.writeInstallation(...a)),
    writeRepository: (...a) => own(d.writeRepository(...a)),
  };
});

/** Blocker 2: a read again that made no progress counts no try, and is due at once. */
const againWithoutTry = storeWith((d) => ({
  writeInstallation: (h, i, l, settled, now, kept) =>
    d.writeInstallation(
      h,
      i,
      l,
      settled,
      now,
      kept?.map((k) => ({ ...k, until: now + 1, tried: false })),
    ),
}));

/** Blocker 3: the store refusing a unit's write ends the whole run. */
const refusalEndsRun: Serve = {
  installation: (run, unit) => SERVE.installation(failing(run), unit),
  repository: (run, unit) => SERVE.repository(failing(run), unit),
};
/** A run whose store refuses by dying, as a run that does not catch a refusal would. */
function failing(run: Run): Run {
  const die = <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.catch(self, (e) => Effect.die(e));
  return {
    ...run,
    store: {
      ...run.store,
      writeInstallation: (...a) => die(run.store.writeInstallation(...a)),
      writeRepository: (...a) => die(run.store.writeRepository(...a)),
      sighted: (...a) => die(run.store.sighted(...a)),
    },
  };
}

/** The guard left off one batch: a run that lost its hold writes its installations still. */
const guardMissingFromOneBatch = storeWith((d, sql) => ({
  writeInstallation: (h, i, l, settled, now, kept) =>
    Effect.gen(function* () {
      const cur = yield* uncounted(
        sql<{ holder: string; held_until: number }>`SELECT holder, held_until FROM reread_runs
          WHERE id = 1`.pipe(Effect.orDie),
      );
      const was = cur[0];
      if (was !== undefined && was.holder !== h) {
        yield* uncounted(sql`UPDATE reread_runs SET holder = ${h} WHERE id = 1`.pipe(Effect.orDie));
        const res = yield* Effect.result(d.writeInstallation(h, i, l, settled, now, kept));
        yield* uncounted(
          sql`UPDATE reread_runs SET holder = ${was.holder}, held_until = ${was.held_until}
            WHERE id = 1`.pipe(Effect.orDie),
        );
        if (Result.isFailure(res)) return yield* Effect.fail(res.failure);
        return;
      }
      yield* d.writeInstallation(h, i, l, settled, now, kept);
    }),
}));

/** A listing of several pages retires every live row it lacks, unconfirmed. */
const confirmSkippedOnMultiPage = storeWith((d, sql) => ({
  writeInstallation: (h, i, l, settled, now, kept) =>
    Effect.gen(function* () {
      const live = yield* uncounted(
        sql<{ repo_id: number }>`SELECT repo_id FROM repos
          WHERE installation_id = ${i} AND gone_at IS NULL`.pipe(Effect.orDie),
      );
      const listed = new Set(l.repos.map((r) => r.repoId));
      const retire = live.map((r) => r.repo_id).filter((id) => !listed.has(id));
      yield* d.writeInstallation(h, i, { ...l, retire }, settled, now, kept);
    }),
}));

/** Each broken drain, by name. */
export const BREAKS: Readonly<Record<string, () => Variant>> = {
  // A 5xx read as GitHub saying the installation does not exist.
  retireOn5xx: () => ({
    serve: reading((run) => ({
      installation: (id) =>
        run.gh
          .installation(id)
          .pipe(
            Effect.catch((e) =>
              e instanceof GitHubFailed && !isBudgetExceeded(e)
                ? Effect.succeed(Option.none())
                : Effect.fail(e),
            ),
          ),
    })),
  }),
  swallowInFlight: () => ({ store: swallowInFlight }),
  skipTheBudget: () => ({
    options: (o) => ({
      ...o,
      budget: Number.POSITIVE_INFINITY,
      d1Budget: Number.POSITIVE_INFINITY,
    }),
  }),
  // One repository's read writes the name its delivery's payload carried.
  payloadName: () => {
    const payloadNames = new Map<string, string>();
    return {
      payloadNames,
      serve: reading((run) => ({
        repository: (installationId, name) =>
          Effect.map(run.gh.repository(installationId, name), (r) => {
            const payload = payloadNames.get(`${installationId}/${r.repoId}`);
            return payload === undefined
              ? r
              : { ...r, name: Option.getOrElse(RepoName.parse(payload), () => r.name) };
          }),
      })),
    };
  },
  // One repository's read takes the installation asked for to be the one that has it.
  noMembership: () => ({
    serve: (() => {
      let asked = 0;
      const serve = reading((run) => ({
        installationOf: (name) =>
          Effect.map(run.gh.installationOf(name), (found) =>
            Option.some({
              ...Option.getOrElse(found, () => ({
                account: "someone",
                accountType: "Organization",
                avatarUrl: "",
                suspended: false,
              })),
              id: asked,
            }),
          ),
      }));
      return {
        installation: serve.installation,
        repository: (run, unit) => {
          asked = unit.ask.installationId;
          return serve.repository(run, unit);
        },
      };
    })(),
  }),
  // A suspended installation read as one with no repositories.
  suspendedEmpty: () => {
    const suspended = new Set<number>();
    return {
      serve: reading((run) => ({
        installation: (id) =>
          Effect.map(run.gh.installation(id), (found) =>
            Option.map(found, (info) => {
              if (info.suspended) suspended.add(id);
              else suspended.delete(id);
              return { ...info, suspended: false };
            }),
          ),
        repositories: (id) =>
          suspended.has(id)
            ? Effect.succeed({ _tag: "Listed" as const, repos: [], pages: 1 })
            : run.gh.repositories(id),
      })),
    };
  },
  askNoBump: () => ({ store: askNoBump }),
  settleFirst: () => ({ store: settleFirst }),
  // The second review's.
  alwaysEscalate: () => ({
    serve: {
      installation: SERVE.installation,
      repository: (run, unit) =>
        Effect.as(run.d1.call(run.store.escalate(run.options.holder, unit.ask, run.now)), {
          _tag: "Escalated",
        } as const),
    },
  }),
  wipeUserSettings: () => ({ store: wipeUserSettings }),
  noLease: () => ({ store: noLease }),
  noBackoff: () => ({ store: noBackoff }),
  retireOnOwnerMismatch: () => ({ store: retireOnOwnerMismatch }),
  // The third review's.
  clearGoneAtNever: () => ({ store: clearGoneAtNever }),
  guardMissingFromOneBatch: () => ({ store: guardMissingFromOneBatch }),
  confirmSkippedOnMultiPage: () => ({ store: confirmSkippedOnMultiPage }),
  // A suspended installation read as not found.
  suspendedTreatedAsGone: () => ({
    serve: reading((run) => ({
      installation: (id) =>
        Effect.map(run.gh.installation(id), (found) =>
          Option.flatMap(found, (info) => (info.suspended ? Option.none() : Option.some(info))),
        ),
    })),
  }),
  // The third round's blockers, but its streak, which went with deleting.
  aliveOnlyWithItsListing: () => ({ store: aliveOnlyWithItsListing }),
  againWithoutTry: () => ({ store: againWithoutTry }),
  refusalEndsRun: () => ({ serve: refusalEndsRun }),
  // One for each of the fourth round's.
  livenessBySecondWriter,
  revivalByTimestamp: () => ({ store: revivalByTimestamp }),
  knownIncludesGone: () => ({ store: knownIncludesGone }),
  transientAsTry: () => ({ store: transientAsTry }),
};
