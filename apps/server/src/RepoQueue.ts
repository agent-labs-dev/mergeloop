import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Store from "@mergeloop/store";
import { type ProbeReport, probe } from "@mergeloop/store/probe";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { deliver, view } from "./Delivery.ts";
import { devRoutesAtRuntime } from "./DevRoutes.ts";
import {
  alarmChecks,
  buildStore,
  mayProbe,
  nextAlarm,
  QUEUE_KEY,
  TICK_AFTER_MS,
  TICKS,
  WOKE_AT,
} from "./QueueStore.ts";

export { nextAlarm, TICK_AFTER_MS } from "./QueueStore.ts";

export interface RepoQueueState {
  readonly key: string;
  readonly wokeAt: number | null;
  readonly alarmAt: number | null;
  readonly ticks: number;
}

/** The name of the object the store probe runs in: no repo's, as a `RepoKey` holds slashes. */
export const PROBE_OBJECT = "mergeloop-store-probe";

/**
 * One repo's queue actor: the single writer of that repo's queue, kept in the object's own SQLite
 * through `@mergeloop/store`, addressed by GitHub's id of the repository (`RepoQueues`). It applies
 * the webhooks' door messages (`deliver`, `Delivery.ts`); for the rest, it only records wakes and
 * counts alarm ticks.
 */
export default class RepoQueue extends Cloudflare.DurableObject<RepoQueue>()(
  "RepoQueue",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    // Runs on activation, inside the object's `blockConcurrencyWhile`: no call is served before
    // the database is migrated. A migration that fails fails every call.
    return Effect.gen(function* () {
      const queueStore = yield* buildStore(state);
      const { store, alarms, context } = queueStore;
      const number = (o: Option.Option<string>) => Option.map(o, Number);
      const read = (key: string) =>
        Effect.gen(function* () {
          const wokeAt = number(yield* store.meta(WOKE_AT));
          const ticks = number(yield* store.meta(TICKS));
          return {
            key: Option.getOrElse(yield* store.meta(QUEUE_KEY), () => key),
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
              yield* store.setMeta(QUEUE_KEY, key);
              yield* store.setMeta(WOKE_AT, String(now));
              const pending = yield* alarms.get;
              const alarmAt = nextAlarm(pending, now + TICK_AFTER_MS);
              if (alarmAt !== pending) yield* alarms.set(alarmAt);
              return { ...(yield* read(key)), alarmAt } satisfies RepoQueueState;
            }),
          ),
        status: (key: string) =>
          store.transaction(
            Effect.gen(function* () {
              const alarmAt = yield* alarms.get;
              return { ...(yield* read(key)), alarmAt } satisfies RepoQueueState;
            }),
          ),
        /** A webhook delivery's message, as `QueueDoor` sends it: `Delivery.deliver`. */
        deliver: (message: unknown) => provideStore(deliver(store, alarms, message)),
        /** What the door's messages left here. Read only; the dev route serves it. */
        door: () => provideStore(store.transaction(view(alarms))),
        alarm: () =>
          store.transaction(
            Effect.gen(function* () {
              if (Option.isNone(yield* store.meta(QUEUE_KEY))) return;
              const ticks = Option.getOrElse(number(yield* store.meta(TICKS)), () => 0);
              // Cloudflare delivers an alarm at least once: a crash between this commit and the
              // alarm's acknowledgement counts a tick twice. Fine for this skeleton; real queue
              // work must be idempotent instead (an effect key), never a bare counter.
              yield* store.setMeta(TICKS, String(ticks + 1));
            }),
          ),
        /** The store probe and the alarm's checks. Refused unless `mayProbe` allows it. */
        probe: () =>
          Effect.gen(function* () {
            const refusal = yield* provideStore(mayProbe(store, yield* devRoutesAtRuntime));
            if (refusal !== undefined) {
              return yield* new Store.StoreError({ message: `no probe: ${refusal}` });
            }
            const report = yield* provideStore(probe);
            const alarm = yield* alarmChecks(queueStore);
            return { ...report, checks: [...report.checks, ...alarm] } satisfies ProbeReport;
          }),
      };

      function provideStore<A, E, R>(effect: Effect.Effect<A, E, R>) {
        return Effect.provide(effect, context);
      }
    }).pipe(Effect.orDie);
  }),
) {}
