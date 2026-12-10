// `Installations` over the model of GitHub, as GitHub answers: each read as of the moment it is
// made, a public repository readable by any installation's token, a suspended installation's
// token refused, a deleted one's not found. It writes down everything it showed, in call order
// (the ledger), and does what the run's faults say at the call they name.

import { RepoName } from "@mergeloop/core";
import {
  type Configured,
  GitHubBudgetExceeded,
  type GitHubError,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  type InstallationInfo,
  Installations,
  type ListedRepo,
  RequestCount,
} from "@mergeloop/github";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { Crash, probe } from "../support/db.ts";
import type { Delivery, Inst, Repo, World } from "./world.ts";

/** What GitHub showed a run. `at` is the call's index in the run. */
export type Fact =
  | {
      readonly kind: "installation";
      readonly at: number;
      readonly installationId: number;
      readonly account: string | undefined;
      readonly suspended: boolean;
    }
  | {
      readonly kind: "listing";
      readonly at: number;
      readonly installationId: number;
      readonly repos: ReadonlyArray<{
        readonly repoId: number;
        readonly name: string;
        readonly private: boolean;
      }>;
    }
  | {
      readonly kind: "owner";
      readonly at: number;
      readonly repoId: number;
      readonly installationId: number | undefined;
    }
  | {
      readonly kind: "repository";
      readonly at: number;
      readonly installationId: number;
      readonly repoId: number;
      readonly name: string;
      readonly private: boolean;
    }
  | {
      readonly kind: "configured";
      readonly at: number;
      readonly installationId: number;
      readonly repoId: number;
      readonly has: boolean | "missing";
    };

/** Where the run breaks, by the index of the call, counted from 0. */
export interface Faults {
  /** A 5xx after its retries. */
  readonly failAt?: number;
  /** A 404 for a moment, on a read that can say it of a repository or a token. */
  readonly notFoundAt?: number;
  readonly rateLimitAt?: number;
  /** The Worker dies at this call. */
  readonly crashAt?: number;
  /** Right after answering this call, GitHub changes, and its deliveries ask at once. */
  readonly changeAt?: number;
  /** For an example test: run after answering each call, as GitHub or a delivery would act. */
  readonly onCall?: (at: number) => Effect.Effect<void>;
}

export interface Ledger {
  calls: number;
  requests: number;
  readonly facts: Array<Fact>;
  /** Asks made during the run: the call they came after, and their keys. */
  readonly injected: Array<{ readonly at: number; readonly key: string }>;
  /** Every call made, whatever it answered. */
  readonly attempts: Array<Attempt>;
  rateLimited: boolean;
}

export interface Attempt {
  readonly at: number;
  readonly kind: string;
  readonly installationId?: number;
  readonly repoId?: number;
}

export const newLedger = (): Ledger => ({
  calls: 0,
  requests: 0,
  facts: [],
  injected: [],
  attempts: [],
  rateLimited: false,
});

const PAGE = 2;

/**
 * The fake, over `world`; `onChange` asks for a change's deliveries during a run, and says which
 * were kept.
 */
export const fakeGitHub = (
  world: World,
  state: { ledger: Ledger; faults: Faults },
  onChange: (deliveries: ReadonlyArray<Delivery>) => Effect.Effect<ReadonlyArray<Delivery>>,
) => {
  const charge = (n: number) =>
    RequestCount.use((c) => {
      if (c.limit !== undefined && c.count + n > c.limit) {
        state.ledger.requests += c.limit - c.count;
        const limit = c.limit;
        c.count = limit;
        return Effect.fail(new GitHubBudgetExceeded(limit));
      }
      c.count += n;
      state.ledger.requests += n;
      return Effect.void;
    });

  /** One call: its faults, its cost, its answer as of now, then any change the run's faults make. */
  const call = <A>(
    attempt: Omit<Attempt, "at">,
    cost: number,
    answer: (at: number) => Effect.Effect<A, GitHubError>,
    canNotFind: boolean,
  ): Effect.Effect<A, GitHubError> =>
    Effect.gen(function* () {
      const at = state.ledger.calls++;
      const f = state.faults;
      if (probe.dead || f.crashAt === at) {
        probe.dead = true;
        return yield* Effect.die(new Crash());
      }
      state.ledger.attempts.push({ ...attempt, at });
      yield* charge(cost);
      if (f.rateLimitAt === at) {
        state.ledger.rateLimited = true;
        return yield* new GitHubRateLimited({ until: DateTime.makeUnsafe(4_000_000_000_000) });
      }
      if (f.failAt === at) return yield* new GitHubFailed({ reason: "502 after its retries" });
      if (f.notFoundAt === at && canNotFind)
        return yield* new GitHubNotFound({ what: "a moment's 404" });
      const result = yield* Effect.result(answer(at));
      if (f.changeAt === at) {
        const { deliveries } = world.change();
        for (const d of yield* onChange(deliveries)) {
          state.ledger.injected.push({ at, key: `${d.installationId}/${d.repoId}` });
        }
      }
      if (f.onCall !== undefined) yield* f.onCall(at);
      if (Result.isFailure(result)) return yield* Effect.fail(result.failure);
      return result.success;
    });

  const fact = (f: Fact) => state.ledger.facts.push(f);

  const info = (i: Inst): InstallationInfo => ({
    id: i.id,
    account: world.login(i.account),
    accountType: "Organization",
    avatarUrl: `https://a/${i.account}`,
    suspended: i.suspended,
  });

  const listed = (r: Repo): ListedRepo => ({
    repoId: r.id,
    nodeId: `N_${r.id}`,
    name: Option.getOrThrow(RepoName.parse(world.fullName(r))),
    private: r.private,
  });

  /** The installation's token: refused when suspended, not found when it is gone. */
  const token = (installationId: number): Effect.Effect<Inst, GitHubError> => {
    const i = world.inst(installationId);
    if (i === undefined || i.deleted) {
      return Effect.fail(new GitHubNotFound({ what: `installation ${installationId}` }));
    }
    if (i.suspended) return Effect.fail(new GitHubFailed({ reason: "403 suspended" }));
    return Effect.succeed(i);
  };

  const readable = (i: Inst, r: Repo | undefined): r is Repo =>
    r !== undefined && !r.deleted && (world.has(i, r) || !r.private);

  return Layer.succeed(
    Installations,
    Installations.of({
      page: (page) =>
        call(
          { kind: "page" },
          1,
          () => {
            const live = world.insts.filter((i) => !i.deleted).sort((a, b) => a.id - b.id);
            const rows = live.slice((page - 1) * PAGE, page * PAGE);
            return Effect.succeed({ installations: rows.map(info), last: rows.length < PAGE });
          },
          false,
        ),
      installation: (installationId) =>
        call(
          { kind: "installation", installationId },
          1,
          (at) => {
            const i = world.inst(installationId);
            if (i === undefined || i.deleted) {
              fact({
                kind: "installation",
                at,
                installationId,
                account: undefined,
                suspended: false,
              });
              return Effect.succeed(Option.none());
            }
            fact({
              kind: "installation",
              at,
              installationId,
              account: world.login(i.account),
              suspended: i.suspended,
            });
            return Effect.succeed(Option.some(info(i)));
          },
          false,
        ),
      installationOf: (repoId) =>
        call(
          { kind: "owner", repoId },
          1,
          (at) => {
            const r = world.repo(repoId);
            const i = r === undefined ? undefined : world.installationOf(r);
            fact({ kind: "owner", at, repoId, installationId: i?.id });
            return Effect.succeed(i === undefined ? Option.none() : Option.some(i.id));
          },
          true,
        ),
      repositories: (installationId) => {
        const i = world.inst(installationId);
        const n = i === undefined ? 0 : world.reposOf(i).length;
        return call(
          { kind: "listing", installationId },
          Math.max(1, Math.ceil(n / 100)),
          (at) =>
            Effect.map(token(installationId), (i) => {
              const repos = world.reposOf(i);
              fact({
                kind: "listing",
                at,
                installationId,
                repos: repos.map((r) => ({
                  repoId: r.id,
                  name: world.fullName(r),
                  private: r.private,
                })),
              });
              return repos.map(listed);
            }),
          true,
        );
      },
      repository: (installationId, repoId) =>
        call(
          { kind: "repository", installationId, repoId },
          1,
          (at) =>
            Effect.flatMap(token(installationId), (i) => {
              const r = world.repo(repoId);
              if (!readable(i, r))
                return Effect.fail(new GitHubNotFound({ what: `repo ${repoId}` }));
              fact({
                kind: "repository",
                at,
                installationId,
                repoId,
                name: world.fullName(r),
                private: r.private,
              });
              return Effect.succeed(listed(r));
            }),
          true,
        ),
      configured: (installationId, repos) =>
        repos.length === 0
          ? Effect.succeed({ withConfig: new Set<number>(), missing: new Set<number>() })
          : call(
              { kind: "configured", installationId },
              Math.ceil(repos.length / 50),
              (at) =>
                Effect.map(token(installationId), (i): Configured => {
                  const withConfig = new Set<number>();
                  const missing = new Set<number>();
                  for (const l of repos) {
                    const r = world.repo(l.repoId);
                    if (!readable(i, r)) {
                      missing.add(l.repoId);
                      fact({
                        kind: "configured",
                        at,
                        installationId,
                        repoId: l.repoId,
                        has: "missing",
                      });
                      continue;
                    }
                    if (r.config) withConfig.add(r.id);
                    fact({ kind: "configured", at, installationId, repoId: r.id, has: r.config });
                  }
                  return { withConfig, missing };
                }),
              true,
            ),
    }),
  );
};
