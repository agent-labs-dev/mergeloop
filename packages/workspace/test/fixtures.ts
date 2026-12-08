import { Lane, RepoName, Steps } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { EventRow, ExitRow } from "../src/Projection.ts";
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
