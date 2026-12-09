// The drain broken eight ways, for the model to catch: the review's four (retire on a 5xx, swallow
// an ask that arrives mid-read, skip the budget, write a payload's name), and four more. Each is
// the real code with one thing wrong: `serveInstallation` and `serveRepository` copied from
// `src/drain.ts` with a flag at the one place, or the store's statement with one clause gone.

import { RepoName } from "@mergeloop/core";
import { type GitHubError, isBudgetExceeded } from "@mergeloop/github";
import type { StoreError } from "@mergeloop/store/errors";
import { Discovered, type Shown, type Unit } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import {
  FORGET_LIMIT,
  failed,
  type Run,
  type Serve,
  type Served,
  UNIT_D1,
} from "../../src/drain.ts";
import type { Variant } from "../model/explore.ts";
import { probe } from "../support/db.ts";

interface Breaks {
  /** An installation's read that fails with a 5xx forgets it. */
  readonly retireOn5xx?: boolean;
  /** A suspended installation is written as one with no repositories. */
  readonly suspendedEmpty?: boolean;
  /** The asks are settled before the read is written, in a call of their own. */
  readonly settleFirst?: boolean;
  /** One repository's read writes the name the delivery's payload carried. */
  readonly payloadName?: Map<string, string>;
  /** One repository's read skips asking GitHub which installation has it. */
  readonly noMembership?: boolean;
}

const workspace = (info: {
  readonly id: number;
  readonly account: string;
  readonly accountType: string;
  readonly avatarUrl: string;
}) => ({
  installationId: info.id,
  account: info.account,
  accountType: info.accountType,
  avatarUrl: info.avatarUrl,
});

const brokenInstallation =
  (b: Breaks) =>
  (run: Run, unit: Unit): Effect.Effect<Served, StoreError> =>
    Effect.gen(function* () {
      const id = unit.ask.installationId;
      const asks = [unit.ask, ...unit.covered];
      const found = yield* Effect.result(run.gh.installation(id));
      if (Result.isFailure(found)) {
        const e: GitHubError = found.failure;
        if (b.retireOn5xx && e._tag === "GitHubFailed" && !isBudgetExceeded(e)) {
          yield* run.d1.call(run.retention.forgetInstallation(id, run.now, FORGET_LIMIT));
          yield* run.d1.call(run.store.settle(asks, run.now));
          return { _tag: "Forgotten" } as const;
        }
        return yield* failed(run, asks, e);
      }
      if (Option.isNone(found.success)) {
        while (true) {
          if (run.d1.left < UNIT_D1) return { _tag: "Stop", until: Option.none() } as const;
          const swept = yield* run.d1.call(
            run.retention.forgetInstallation(id, run.now, FORGET_LIMIT),
          );
          if (swept.remaining === 0) break;
        }
        yield* run.d1.call(run.store.settle(asks, run.now));
        return { _tag: "Forgotten" } as const;
      }
      const info = found.success.value;
      if (info.suspended) {
        const listing = b.suspendedEmpty ? Option.some([]) : Option.none();
        yield* run.d1.call(run.store.writeInstallation(workspace(info), listing, asks, run.now));
        return { _tag: "Written" } as const;
      }
      const repos = yield* Effect.result(run.gh.repositories(id));
      if (Result.isFailure(repos)) return yield* failed(run, asks, repos.failure);
      const configured = yield* Effect.result(run.gh.configured(id, repos.success));
      if (Result.isFailure(configured)) return yield* failed(run, asks, configured.failure);
      const listing = repos.success.map((r) => ({
        repoId: r.repoId,
        name: r.name,
        private: r.private,
        hasConfig: configured.success.withConfig.has(r.repoId),
      }));
      if (b.settleFirst) {
        yield* run.d1.call(run.store.settle(asks, run.now));
        yield* run.d1.call(
          run.store.writeInstallation(workspace(info), Option.some(listing), [], run.now),
        );
        return { _tag: "Written" } as const;
      }
      yield* run.d1.call(
        run.store.writeInstallation(workspace(info), Option.some(listing), asks, run.now),
      );
      return { _tag: "Written" } as const;
    });

const brokenRepository =
  (b: Breaks) =>
  (run: Run, unit: Unit): Effect.Effect<Served, StoreError> =>
    Effect.gen(function* () {
      const { installationId, repoId } = unit.ask;
      const escalate = Effect.as(run.d1.call(run.store.escalate(unit.ask, run.now)), {
        _tag: "Escalated",
      } as const);
      const stopOrEscalate = (e: GitHubError) =>
        e._tag === "GitHubRateLimited" || isBudgetExceeded(e)
          ? failed(run, [unit.ask], e)
          : escalate;
      if (!b.noMembership) {
        const owner = yield* Effect.result(run.gh.installationOf(repoId));
        if (Result.isFailure(owner)) return yield* stopOrEscalate(owner.failure);
        if (Option.getOrUndefined(owner.success) !== installationId) return yield* escalate;
      }
      const repo = yield* Effect.result(run.gh.repository(installationId, repoId));
      if (Result.isFailure(repo)) return yield* stopOrEscalate(repo.failure);
      const configured = yield* Effect.result(run.gh.configured(installationId, [repo.success]));
      if (Result.isFailure(configured)) return yield* stopOrEscalate(configured.failure);
      if (configured.success.missing.has(repoId)) return yield* escalate;
      const payload = b.payloadName?.get(`${installationId}/${repoId}`);
      const name =
        payload === undefined
          ? repo.success.name
          : Option.getOrElse(RepoName.parse(payload), () => repo.success.name);
      const shown: Shown = {
        repoId,
        name,
        private: repo.success.private,
        hasConfig: configured.success.withConfig.has(repoId),
      };
      const wrote = yield* run.d1.call(
        run.store.writeRepository(installationId, shown, unit.ask, run.now),
      );
      return { _tag: wrote ? "Written" : "Escalated" } as const;
    });

const serve = (b: Breaks): Serve => ({
  installation: brokenInstallation(b),
  repository: brokenRepository(b),
});

/** The store with each served ask's generation read anew: an ask asked mid-read is settled too. */
const swallowInFlight = (d: Discovered["Service"]) =>
  Effect.map(SqlClient.SqlClient, (sql) => {
    const current = <A extends { installationId: number; repoId: number; gen: number }>(
      asks: ReadonlyArray<A>,
    ) =>
      Effect.forEach(asks, (a) =>
        Effect.map(
          sql<{ gen: number }>`SELECT gen FROM reread_asks
            WHERE installation = ${a.installationId} AND repository = ${a.repoId}`.pipe(
            Effect.orDie,
          ),
          (rows) => {
            // The fixture's own read: not one of the drain's calls.
            probe.calls--;
            return { ...a, gen: rows[0]?.gen ?? a.gen };
          },
        ),
      );
    return Discovered.of({
      ...d,
      writeInstallation: (w, l, served, now) =>
        Effect.flatMap(current(served), (s) => d.writeInstallation(w, l, s, now)),
      writeRepository: (i, r, served, now) =>
        Effect.flatMap(current([served]), ([s]) => d.writeRepository(i, r, s ?? served, now)),
      settle: (served, now) => Effect.flatMap(current(served), (s) => d.settle(s, now)),
      escalate: (served, now) =>
        Effect.flatMap(current([served]), ([s]) => d.escalate(s ?? served, now)),
    });
  });

/** `ask` with its `ON CONFLICT ... gen = gen + 1` gone: a repeat changes nothing. */
const askNoBump = (d: Discovered["Service"]) =>
  Effect.map(SqlClient.SqlClient, (sql) =>
    Discovered.of({
      ...d,
      ask: (asks, now) =>
        Effect.forEach(
          asks,
          (a) =>
            sql`INSERT OR IGNORE INTO reread_asks (installation, repository, due_at)
              VALUES (${a.installationId}, ${a.repoId}, ${now})`,
          { discard: true },
        ).pipe(Effect.orDie),
    }),
  );

/** Each broken drain, by name. */
export const BREAKS: Readonly<Record<string, () => Variant>> = {
  retireOn5xx: () => ({ serve: serve({ retireOn5xx: true }) }),
  swallowInFlight: () => ({ store: swallowInFlight }),
  skipTheBudget: () => ({
    options: (o) => ({
      ...o,
      budget: Number.POSITIVE_INFINITY,
      d1Budget: Number.POSITIVE_INFINITY,
    }),
  }),
  payloadName: () => {
    const payloadNames = new Map<string, string>();
    return { serve: serve({ payloadName: payloadNames }), payloadNames };
  },
  noMembership: () => ({ serve: serve({ noMembership: true }) }),
  suspendedEmpty: () => ({ serve: serve({ suspendedEmpty: true }) }),
  askNoBump: () => ({ store: askNoBump }),
  settleFirst: () => ({ serve: serve({ settleFirst: true }) }),
};

/** The real drain, through the same fixture: what the model must find nothing wrong with. */
export const unbroken = (): Variant => ({ serve: serve({}) });
