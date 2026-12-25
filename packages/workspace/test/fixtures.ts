import { Lane, type Metered, RepoName, Spend, Steps } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { EventRow, ExitRow, RunRow } from "../src/Projection.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { HOUR, T0 } from "./support.ts";

export const name = (s: string): RepoName => Option.getOrThrow(RepoName.parse(s));

/** Repo `owner/name` as `repoId` in the installation, with the config file. */
export const repo = (installationId: number, repoId: number, s: string) =>
  Effect.gen(function* () {
    const w = yield* Workspaces;
    yield* w.setHasConfig(installationId, { repoId, name: name(s) }, true, T0);
  });

/** The installation the fixtures' rows are written under, unless they say otherwise. */
export const INSTALLATION = 1;

export const summary = (overrides: Partial<Lane.PrSummary> = {}): Lane.PrSummary => ({
  ...Lane.emptyPrSummary,
  ...overrides,
});

export const by = (login: string, avatarUrl = "") =>
  summary({ author: Option.some({ login, avatarUrl, bot: false }) });

/** An hour in the queue, all of it waiting: Rust's test's events, `enqueued` an hour back. */
export const anHourWaiting = (at: number) =>
  Steps.stepTimes([
    [(at - HOUR) / 1000, "enqueued"],
    [at / 1000, "rebasing"],
    [at / 1000, "published"],
  ]);

export const exit = (
  repoId: number,
  seq: number,
  pr: number,
  outcome: string,
  o: {
    readonly detail?: string;
    readonly summary?: Lane.PrSummary;
    readonly enqueuedAt?: number;
    readonly steps?: Steps.StepTimes;
    readonly head?: string;
    readonly at?: number;
    readonly trunk?: string;
    readonly installationId?: number;
  } = {},
): ExitRow => ({
  _tag: "Exit",
  installationId: o.installationId ?? INSTALLATION,
  repoId,
  seq,
  trunk: o.trunk ?? "main",
  pr,
  outcome,
  detail: o.detail ?? "",
  summary: o.summary ?? summary(),
  enqueuedAt: Option.fromNullishOr(o.enqueuedAt),
  steps: Option.fromNullishOr(o.steps),
  head: Option.fromNullishOr(o.head),
  at: o.at ?? T0,
});

export const event = (
  repoId: number,
  seq: number,
  pr: number,
  kind: string,
  message: string,
  at = T0,
  installationId = INSTALLATION,
): EventRow => ({ _tag: "Event", installationId, repoId, seq, pr, at, kind, message });

/** A priced job's metered spend: $`amount` over one model call, answered. */
export const metered = (overrides: Partial<Metered.Summary> = {}): Metered.Summary => ({
  unit: "usd",
  amount: 0.5,
  tokens: { input: 100, cacheRead: 2000, cacheWrite: 50, cacheWriteLong: 25, output: 40 },
  model: "m",
  refusals: 0,
  responses: 1,
  cut: 0,
  ...overrides,
});

/** Attempt `attempt` of job `jobKey`, on PR `pr` of `repoId`, as its requester writes it. */
export const run = (
  repoId: number,
  jobKey: string,
  pr: number,
  o: Partial<Omit<RunRow, "_tag" | "repoId" | "jobKey" | "pr">> = {},
): RunRow => ({
  _tag: "Run",
  installationId: o.installationId ?? INSTALLATION,
  repoId,
  jobKey,
  attempt: o.attempt ?? 1,
  pr,
  at: o.at ?? T0,
  task: o.task ?? "fix",
  effort: o.effort ?? Option.some("high"),
  metered: o.metered ?? metered(),
  shown: o.shown ?? { runs: 1, failed: 0, turns: 3 },
});

/**
 * The run a job's event tells of, as the Rust read its history from it, written as that job's
 * metered spend: its cost in dollars, or tokens for a run with none; the grant's model, or
 * `unnamed` for an event from before the job named one.
 */
export const spent = (
  repoId: number,
  seq: number,
  pr: number,
  kind: string,
  message: string,
  at = T0,
  installationId = INSTALLATION,
): RunRow => {
  const s = Option.getOrThrow(Spend.parse(kind, message));
  const cost = Option.getOrNull(s.costUsd);
  return run(repoId, `job-${repoId}-${seq}`, pr, {
    installationId,
    at,
    task: s.task,
    effort: s.effort,
    metered: metered({
      unit: cost === null ? "tokens" : "usd",
      amount: cost ?? 1000,
      model: Option.getOrElse(s.model, () => "unnamed"),
    }),
    shown: { runs: 1, failed: s.done ? 0 : 1, turns: s.turns },
  });
};
