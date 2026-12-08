import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Store from "@mergeloop/store";
import { type ProbeReport, probe } from "@mergeloop/store/probe";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { alarmChecks, buildStore } from "./QueueStore.ts";

/** How long after a wake the alarm fires. */
export const TICK_AFTER_MS = 1_000;

export interface RepoQueueState {
  readonly key: string;
  readonly wokeAt: number | null;
  readonly alarmAt: number | null;
  readonly ticks: number;
}

/** The name of the object the store probe runs in: no repo's, as a `RepoKey` holds slashes. */
export const PROBE_OBJECT = "mergeloop-store-probe";

/** The `meta` rows the queue keeps: its repo's key, its last wake, its alarm ticks. */
const KEY = "queue.key";
const WOKE_AT = "queue.woke_at";
const TICKS = "queue.ticks";

/** The next alarm after a wake that wants one at `wanted`: an earlier pending alarm stands. */
export const nextAlarm = (pending: number | null, wanted: number): number =>
  pending === null ? wanted : Math.min(pending, wanted);

/**
 * One repo's queue actor, addressed by `RepoKey.toString()`: the single writer of that repo's
 * queue, kept in the object's own SQLite through `@mergeloop/store`. For now it only records
 * wakes and counts alarm ticks.
 */
export default class RepoQueue extends Cloudflare.DurableObject<RepoQueue>()(
  "RepoQueue",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    // Runs on activation, inside the object's `blockConcurrencyWhile`: no call is served before
    // the database is migrated. A migration that fails fails every call.
    return Effect.gen(function* () {
      const context = yield* buildStore(state);
      const store = Context.get(context, Store.RepoStore);
      const storage = state.storage;
      const provide = Effect.provide(context);

      const number = (o: Option.Option<string>) => Option.map(o, Number);
      const read = (key: string) =>
        Effect.gen(function* () {
          const wokeAt = number(yield* store.meta(WOKE_AT));
          const ticks = number(yield* store.meta(TICKS));
          return {
            key: Option.getOrElse(yield* store.meta(KEY), () => key),
            wokeAt: Option.getOrNull(wokeAt),
            ticks: Option.getOrElse(ticks, () => 0),
          };
        });

      return {
        // One transaction each: the rows and the alarm commit together or not at all, and no
        // other call lands between them (it closes the input gate), so the state returned is
        // the state stored.
        wake: (key: string) =>
          store.transaction(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* store.setMeta(KEY, key);
              yield* store.setMeta(WOKE_AT, String(now));
              const pending = yield* storage.getAlarm();
              const alarmAt = nextAlarm(pending, now + TICK_AFTER_MS);
              if (alarmAt !== pending) yield* storage.setAlarm(alarmAt);
              return { ...(yield* read(key)), alarmAt } satisfies RepoQueueState;
            }),
          ),
        status: (key: string) =>
          store.transaction(
            Effect.gen(function* () {
              const alarmAt = yield* storage.getAlarm();
              return { ...(yield* read(key)), alarmAt } satisfies RepoQueueState;
            }),
          ),
        alarm: () =>
          store.transaction(
            Effect.gen(function* () {
              if (Option.isNone(yield* store.meta(KEY))) return;
              const ticks = Option.getOrElse(number(yield* store.meta(TICKS)), () => 0);
              yield* store.setMeta(TICKS, String(ticks + 1));
            }),
          ),
        /** The store probe, and the alarm's part in a transaction. Writes: dev only, on `PROBE_OBJECT`. */
        probe: () =>
          Effect.gen(function* () {
            const report = yield* provide(probe);
            const alarm = yield* alarmChecks(store, storage);
            return { ...report, checks: [...report.checks, ...alarm] } satisfies ProbeReport;
          }),
      };
    }).pipe(Effect.orDie);
  }),
) {}
