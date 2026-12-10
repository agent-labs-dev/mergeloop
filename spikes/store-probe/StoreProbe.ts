import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as cf from "@cloudflare/workers-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { alarmChecks, buildStore } from "../../apps/server/src/QueueStore.ts";
import * as Store from "../../packages/store/src/index.ts";
import { type ProbeReport, probe } from "../../packages/store/src/Probe.ts";

/** A SQLite-backed object that builds the store as `RepoQueue` does and runs the probe in it. */
export default class StoreProbe extends Cloudflare.DurableObject<StoreProbe>()(
  "StoreProbe",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      // Before the store migrates, whose first step turns foreign keys on if they are off.
      const native = state.raw as unknown as cf.DurableObjectState;
      const atActivation = Effect.try(
        () =>
          native.storage.sql.exec<{ foreign_keys: number }>("PRAGMA foreign_keys").one()
            .foreign_keys,
      ).pipe(
        Effect.match({ onFailure: (e) => `refused: ${String(e)}`, onSuccess: String }),
        Effect.runSync,
      );
      const context = yield* buildStore(state);
      const store = Context.get(context, Store.RepoStore);
      return {
        probe: () =>
          Effect.gen(function* () {
            const report = yield* Effect.provide(probe, context);
            const alarm = yield* alarmChecks(store, state.storage);
            return {
              ...report,
              checks: [
                {
                  name: "foreign keys: on at activation, before the store migrates",
                  ok: atActivation === "1",
                  detail: `PRAGMA foreign_keys = ${atActivation}`,
                },
                ...report.checks,
                ...alarm,
              ],
            } satisfies ProbeReport;
          }),
      };
    }).pipe(Effect.orDie);
  }),
) {}
