// The drain broken twenty-two ways, for the model to catch: the first review's four (retire on a
// 5xx, swallow an ask that arrives mid-read, skip the budget, write a payload's name), four more
// of the author's, the second review's five, the third review's five, and one for each blocker
// of the third round (an installation seen alive recorded only with its listing, a streak that
// ignores its gaps, a read again with no progress counted no try, a refusal that ends the run).
// Each is the real drain with one thing wrong: what one of its reads answers it, or one
// statement of the store, changed in one place.
import { RepoName } from "@mergeloop/core";
import { GitHubFailed, isBudgetExceeded } from "@mergeloop/github";
import { Discovered, GONE_GRACE_MS } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { type Run, SERVE, type Serve, serveInstallation } from "../../src/drain.ts";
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
    markGone: (h, app, i, served, now) =>
      Effect.flatMap(current(served), (s) => d.markGone(h, app, i, s, now)),
    forget: (h, app, served, limit) =>
      Effect.flatMap(current([served]), ([s]) => d.forget(h, app, s ?? served, limit)),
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

/** The installation's streak ended by a sighting is put back as it was: gone never clears. */
const clearGoneAtNever = storeWith((d, sql) => ({
  sawAlive: (h, w, suspended, now) =>
    Effect.gen(function* () {
      const prev = yield* uncounted(
        sql<{ gone_at: number | null; gone_seen_at: number | null; gone_app: number | null }>`
          SELECT gone_at, gone_seen_at, gone_app FROM installation_states
          WHERE installation_id = ${w.installationId}`.pipe(Effect.orDie),
      );
      const live = yield* d.sawAlive(h, w, suspended, now);
      const was = prev[0];
      if (was?.gone_at !== null && was?.gone_at !== undefined) {
        yield* uncounted(
          sql`UPDATE installation_states SET gone_at = ${was.gone_at},
            gone_seen_at = ${was.gone_seen_at}, gone_app = ${was.gone_app}
            WHERE installation_id = ${w.installationId}`.pipe(Effect.orDie),
        );
      }
      return live;
    }),
}));

/**
 * Blocker 1: an installation seen alive is recorded alive only once its listing is written: its
 * answer kept back with the listing, as round two wrote it.
 */
const aliveOnlyWithItsListing = storeWith((d, sql) => {
  const seen = new Map<number, { w: Parameters<typeof d.sawAlive>[1]; suspended: boolean }>();
  return {
    sawAlive: (_h, w, suspended) =>
      Effect.gen(function* () {
        seen.set(w.installationId, { w, suspended });
        const rows = yield* uncounted(
          sql<{ repo_id: number; name: string }>`SELECT repo_id, name FROM repos
            WHERE installation_id = ${w.installationId} AND gone_at IS NULL ORDER BY repo_id`.pipe(
            Effect.orDie,
          ),
        );
        probe.calls++;
        return rows.map((r) => ({ repoId: r.repo_id, name: r.name }));
      }),
    writeInstallation: (h, i, l, settled, now, kept) =>
      Effect.gen(function* () {
        const s = seen.get(i);
        if (s !== undefined) yield* uncounted(d.sawAlive(h, s.w, s.suspended, now));
        yield* d.writeInstallation(h, i, l, settled, now, kept);
      }),
    settle: (h, served, now) =>
      Effect.gen(function* () {
        const i = served.find((a) => a.repoId === 0)?.installationId;
        const s = i === undefined ? undefined : seen.get(i);
        if (s !== undefined) yield* uncounted(d.sawAlive(h, s.w, s.suspended, now));
        yield* d.settle(h, served, now);
      }),
  };
});

/** Blocker 1: a streak whose gaps are ignored: its start kept from its first 404, however long ago. */
const streakIgnoresGaps = storeWith((d, sql) => ({
  markGone: (h, app, i, served, now) =>
    Effect.gen(function* () {
      const prev = yield* uncounted(
        sql<{ gone_at: number | null }>`SELECT gone_at FROM installation_states
          WHERE installation_id = ${i}`.pipe(Effect.orDie),
      );
      const start = prev[0]?.gone_at ?? null;
      if (start !== null) {
        // The streak's start is put back before the 404, so the gap rule never fires.
        yield* uncounted(
          sql`UPDATE installation_states SET gone_seen_at = ${now}
            WHERE installation_id = ${i}`.pipe(Effect.orDie),
        );
      }
      const may = yield* d.markGone(h, app, i, served, now);
      if (start !== null && !may) {
        yield* uncounted(
          sql`UPDATE installation_states SET gone_at = ${start} WHERE installation_id = ${i}`.pipe(
            Effect.orDie,
          ),
        );
        return now - start >= GONE_GRACE_MS ? yield* d.markGone(h, app, i, [], now) : false;
      }
      return may;
    }),
}));

/** Blocker 2: a read again that made no progress counts no try, and is due at once. */
const againWithoutTry = storeWith((d) => ({
  writeInstallation: (h, i, l, settled, now, kept) =>
    d.writeInstallation(
      h,
      i,
      l,
      settled,
      now,
      kept === undefined ? undefined : { ...kept, until: now + 1, tried: false },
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
      sawAlive: (...a) => die(run.store.sawAlive(...a)),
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

/** Forgets once its first 404 is a week old, without asking GitHub again. */
const forgetAfterOne404PlusWeek = (): Variant => {
  const goneAt = new Map<number, number>();
  return {
    store: storeWith((d) => ({
      markGone: (h, app, i, served, now) => {
        if (!goneAt.has(i)) goneAt.set(i, now);
        return d.markGone(h, app, i, served, now);
      },
      sawAlive: (h, w, s, now) => {
        goneAt.delete(w.installationId);
        return d.sawAlive(h, w, s, now);
      },
    })),
    serve: {
      installation: (run, unit) =>
        Effect.gen(function* () {
          const id = unit.ask.installationId;
          const since = goneAt.get(id);
          if (since !== undefined && run.now - since >= GONE_GRACE_MS) {
            while (true) {
              if (run.d1.left < 2) return { _tag: "Stop" as const, until: Option.none() };
              const swept = yield* run.d1.call(
                run.store.forget(
                  run.options.holder,
                  run.gh.appId,
                  unit.ask,
                  run.options.forgetLimit,
                ),
              );
              if (swept.remaining > 0) continue;
              // The deleting needs a streak: done without one, it is done by hand.
              yield* uncounted(run.store.settle(run.options.holder, [unit.ask], run.now));
              return { _tag: "Forgotten" as const };
            }
          }
          return yield* serveInstallation(run, unit);
        }),
      repository: SERVE.repository,
    },
  };
};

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
        installationOf: (name) => Effect.map(run.gh.installationOf(name), () => Option.some(asked)),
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
  forgetAfterOne404PlusWeek,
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
  // One for each blocker of the third round.
  aliveOnlyWithItsListing: () => ({ store: aliveOnlyWithItsListing }),
  streakIgnoresGaps: () => ({ store: streakIgnoresGaps }),
  againWithoutTry: () => ({ store: againWithoutTry }),
  refusalEndsRun: () => ({ serve: refusalEndsRun }),
};
