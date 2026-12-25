// The start run (`Runs.ts`): with the switch on, the queues of the repos that are on are asked to
// start, on from where the last run stopped, at most `START_BUDGET` a run and
// `START_PER_INSTALLATION` of one installation, each installation's first alarms spaced out. With
// the switch off, nothing.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { type RepoState, Workspaces } from "@mergeloop/workspace";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { QueueUnavailable, RepoQueues } from "../src/RepoQueues.ts";
import {
  CRONS,
  START,
  START_BUDGET,
  START_EVERY_MS,
  START_PER_INSTALLATION,
  START_SPACING_MS,
  startQueues,
} from "../src/Runs.ts";

const repo = (installationId: number, repoId: number): RepoState => ({
  repoId,
  repo: Option.getOrThrow(RepoName.parse(`o${installationId}/r${String(repoId).padStart(5, "0")}`)),
  installationId,
  enabled: Option.none(),
  hasConfig: true,
  configError: Option.none(),
  private: Option.none(),
  agent: [],
  suspended: false,
});

/**
 * Repos on, as `installations` gives their counts, in `reposOn`'s order; the starts asked, with
 * their delays; the rows each run read; `failing` objects unreachable.
 */
const world = (
  installations: ReadonlyArray<number>,
  on: string,
  failing: ReadonlyArray<number> = [],
) => {
  const repos = installations.flatMap((count, i) =>
    Array.from({ length: count }, (_, k) => repo(i + 1, (i + 1) * 100_000 + k)),
  );
  const asked: Array<readonly [number, number]> = [];
  const state = { cursor: "", rowsRead: 0 };
  const key = (r: RepoState) => `${String(r.installationId).padStart(9, "0")}/${r.repo}`;
  const layer = Layer.mergeAll(
    Layer.succeed(Workspaces, {
      reposOn: (limit: number, after: Option.Option<{ installationId: number; name: string }>) =>
        Effect.sync(() => {
          const from = Option.match(after, {
            onNone: () => 0,
            onSome: (c) =>
              repos.findIndex(
                (r) => key(r) > `${String(c.installationId).padStart(9, "0")}/${c.name}`,
              ),
          });
          const start = from < 0 ? repos.length : from;
          const rows = repos.slice(start, start + limit);
          state.rowsRead += rows.length;
          const last = rows.at(-1);
          return {
            rows,
            next:
              start + limit < repos.length && last !== undefined
                ? Option.some({ installationId: last.installationId, name: `${last.repo}` })
                : Option.none(),
          };
        }),
    } as unknown as Workspaces["Service"]),
    Layer.succeed(RepoQueues, {
      start: (repoId: number, delayMs: number) =>
        Effect.suspend(() => {
          asked.push([repoId, delayMs]);
          return failing.includes(repoId)
            ? Effect.fail(new QueueUnavailable({ key: `repo:${repoId}`, cause: "down" }))
            : Effect.succeed("started" as const);
        }),
      startCursor: Effect.sync(() => state.cursor),
      setStartCursor: (c: string) =>
        Effect.sync(() => {
          state.cursor = c;
        }),
    } as unknown as RepoQueues["Service"]),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: { MERGELOOP_QUEUE: on } })),
  );
  return { asked, layer, repos, state };
};

describe("the start run", () => {
  it("isOnAScheduleOfItsOwnAndStopsBeforeTheNext", () => {
    expect(CRONS.map((c) => c.cron)).toContain(START.cron);
    expect(new Set(CRONS.map((c) => c.cron)).size).toBe(CRONS.length);
    expect(START.cron).toBe("3-59/10 * * * *");
    expect(START_EVERY_MS).toBe(10 * 60_000);
    // An installation's first alarms: at most ten a minute.
    expect(60_000 / START_SPACING_MS).toBeLessThanOrEqual(10);
  });

  it.effect("asksNothingWithTheSwitchOff", () => {
    const w = world([3], "false");
    return Effect.gen(function* () {
      yield* startQueues;
      expect(w.asked).toEqual([]);
      expect(w.state.rowsRead).toBe(0);
    }).pipe(Effect.provide(w.layer));
  });

  it.effect("asksEveryRepoOnAndGoesOnPastOneUnreachable", () => {
    const w = world([2, 3], "true", [200_001]);
    return Effect.gen(function* () {
      const done = yield* startQueues;
      expect(w.asked.map(([id]) => id)).toEqual(w.repos.map((r) => r.repoId));
      expect(done).toMatchObject({ asked: 5, started: 4, failed: 1 });
      // Past the last repo: the next run starts from the first.
      expect(w.state.cursor).toBe("");
    }).pipe(Effect.provide(w.layer));
  });

  it.effect("spacesOneInstallationsFirstAlarmsAndStartsEachInstallationAtOnce", () => {
    const w = world([3, 2], "true");
    return Effect.gen(function* () {
      yield* startQueues;
      expect(w.asked.map(([, d]) => d)).toEqual([
        0,
        START_SPACING_MS,
        2 * START_SPACING_MS,
        0,
        START_SPACING_MS,
      ]);
    }).pipe(Effect.provide(w.layer));
  });

  it.effect("asksAtMostItsShareOfOneInstallationAndGoesOnFromThereNextRun", () => {
    const big = START_PER_INSTALLATION * 2 + 7;
    const w = world([big, 3], "true");
    return Effect.gen(function* () {
      const runs: Array<number> = [];
      const read: Array<number> = [];
      for (let run = 0; run < 4; run++) {
        const before = w.asked.length;
        w.state.rowsRead = 0;
        yield* startQueues;
        runs.push(w.asked.length - before);
        read.push(w.state.rowsRead);
      }
      // Each run at most its share of the big installation; all of it, once, within three.
      expect(runs.slice(0, 3)).toEqual([START_PER_INSTALLATION, START_PER_INSTALLATION, 7 + 3]);
      const ids = w.asked.slice(0, big + 3).map(([id]) => id);
      expect(ids).toEqual(w.repos.map((r) => r.repoId));
      // A run reads on from its cursor: never the whole list again.
      expect(Math.max(...read)).toBeLessThanOrEqual(START_BUDGET + 1);
    }).pipe(Effect.provide(w.layer));
  });

  it.effect("asksAtMostItsBudgetARun", () => {
    const w = world(
      Array.from({ length: 10 }, () => 90),
      "true",
    );
    return Effect.gen(function* () {
      yield* startQueues;
      expect(w.asked.length).toBe(START_BUDGET);
      yield* startQueues;
      expect(new Set(w.asked.map(([id]) => id)).size).toBe(w.asked.length);
    }).pipe(Effect.provide(w.layer));
  });
});
