// What GitHub says is left of an installation's hourly allowance, from the headers it sends on
// every answer (`x-ratelimit-limit`, `-remaining`, `-reset`, `-resource`), for its two pools:
// REST's (`core`) and GraphQL's (`graphql`). Read only from answers to the installation's own
// token (`Api.ts`), never from the App's, nor from a hop that no longer carried the token.
//
// Held in memory, one reading a pool for each installation, shared by every client of it in the
// isolate: the queue's and the review's alike, for at most `TOKENS_CAP` installations, as the
// tokens are, the least recently used dropped first. A reading is only a hint. One lost (a new
// isolate, or dropped) is no reading yet, and the next answer of that pool gives one; one past its
// reset is none.
//
// Where a caller asks for the floor (`AllowanceFloor`), a request is refused before it is sent
// while its pool's reading says less than `ALLOWANCE_FLOOR` of the allowance is left
// (`GitHubFloored`). Nothing else is floored.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { TOKENS_CAP } from "../auth/Tokens.ts";
import { GitHubFloored } from "../errors.ts";
import type { HeaderValues } from "./rateLimit.ts";

/** An allowance's pool: REST's, or GraphQL's. */
export type Pool = "core" | "graphql";

/** What GitHub last said of a pool: what is left, of how much, until when (ms). */
export interface Reading {
  readonly remaining: number;
  readonly limit: number;
  readonly reset: number;
}

/** The share of a pool's allowance the floor keeps: below it, a floored request is refused. */
export const ALLOWANCE_FLOOR = 1 / 4;

const readings = new Map<number, Map<Pool, Reading>>();

/** Whether a request asks for the floor: the replies step's do, nothing else's. */
export const AllowanceFloor = Context.Reference<boolean>("@mergeloop/github/AllowanceFloor", {
  defaultValue: () => false,
});

/** An unsigned decimal header, nothing else. */
const natural = (headers: HeaderValues, name: string): number | undefined => {
  const v = headers[name]?.trim();
  if (v === undefined || !/^[0-9]+$/.test(v)) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : undefined;
};

/** Keeps what `headers` say of `installationId`'s pool, where they say it whole. */
export const record = (installationId: number, headers: HeaderValues): void => {
  const pool = headers["x-ratelimit-resource"]?.trim();
  if (pool !== "core" && pool !== "graphql") return;
  const [remaining, limit, reset] = [
    natural(headers, "x-ratelimit-remaining"),
    natural(headers, "x-ratelimit-limit"),
    natural(headers, "x-ratelimit-reset"),
  ];
  if (remaining === undefined || limit === undefined || reset === undefined) return;
  if (!Number.isSafeInteger(reset * 1000)) return;
  const of = used(installationId) ?? new Map<Pool, Reading>();
  of.set(pool, { remaining, limit, reset: reset * 1000 });
  readings.set(installationId, of);
  // Past the cap, the least recently used installation's readings go.
  for (const id of readings.keys()) {
    if (readings.size <= TOKENS_CAP) break;
    readings.delete(id);
  }
};

/** `installationId`'s readings, kept as the most recently used. */
const used = (installationId: number): Map<Pool, Reading> | undefined => {
  const of = readings.get(installationId);
  if (of !== undefined) {
    readings.delete(installationId);
    readings.set(installationId, of);
  }
  return of;
};

/** What is kept of `installationId`'s pool, as `now` reads it: none past its reset. */
export const reading = (installationId: number, pool: Pool, now: number): Reading | undefined => {
  const r = used(installationId)?.get(pool);
  return r !== undefined && r.reset > now ? r : undefined;
};

/** Forgets what is kept of `installationId`, as a new isolate holds nothing. */
export const forget = (installationId: number): void => {
  readings.delete(installationId);
};

/**
 * Refuses a request of `pool` where the caller asks for the floor and the pool's reading says
 * less than `ALLOWANCE_FLOOR` of its allowance is left. No reading: let through.
 */
export const floor = (installationId: number, pool: Pool): Effect.Effect<void, GitHubFloored> =>
  Effect.gen(function* () {
    if (!(yield* AllowanceFloor)) return;
    const r = reading(installationId, pool, yield* Clock.currentTimeMillis);
    if (r !== undefined && r.remaining < r.limit * ALLOWANCE_FLOOR)
      return yield* Effect.fail(new GitHubFloored({ pool, ...r }));
  });
