// The drain broken thirteen ways, for the model to catch: the first review's four (retire on a
// 5xx, swallow an ask that arrives mid-read, skip the budget, write a payload's name), four more
// of the author's, and the second review's five (escalate every repository's ask, wipe what
// people set, no lease, no backoff, retire on another owner's word). Each is the real drain with
// one thing wrong: what one of its reads answers it, or one statement of the store, changed in
// one place.
import { RepoName } from "@mergeloop/core";
import { GitHubFailed, isBudgetExceeded } from "@mergeloop/github";
import { Discovered } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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

/** Each served ask's generation read anew: one asked mid-read is settled too. */
const swallowInFlight = storeWith((d, sql) => {
  const current = <A extends { installationId: number; repoId: number; gen: number }>(
    asks: ReadonlyArray<A>,
  ) =>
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
    writeInstallation: (h, w, susp, l, served, now, again) =>
      Effect.flatMap(current(served), (s) => d.writeInstallation(h, w, susp, l, s, now, again)),
    writeRepository: (h, i, r, served, now) =>
      Effect.flatMap(current([served]), ([s]) => d.writeRepository(h, i, r, s ?? served, now)),
    settle: (h, served, now) => Effect.flatMap(current(served), (s) => d.settle(h, s, now)),
    escalate: (h, served, now) =>
      Effect.flatMap(current([served]), ([s]) => d.escalate(h, s ?? served, now)),
    markGone: (h, i, served, now) =>
      Effect.flatMap(current(served), (s) => d.markGone(h, i, s, now)),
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
  writeInstallation: (h, w, susp, l, served, now, again) =>
    Effect.andThen(
      uncounted(d.settle(h, served, now)),
      d.writeInstallation(h, w, susp, l, [], now, again),
    ),
}));

/** What people set wiped by every installation's write. */
const wipeUserSettings = storeWith((d, sql) => ({
  writeInstallation: (h, w, susp, l, served, now, again) =>
    Effect.andThen(
      d.writeInstallation(h, w, susp, l, served, now, again),
      uncounted(
        sql`UPDATE repos SET enabled = NULL, config_error = NULL
          WHERE installation_id = ${w.installationId}`.pipe(Effect.orDie),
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
};
