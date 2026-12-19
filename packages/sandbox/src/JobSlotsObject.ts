// The job slots' Durable Object: one, named `global`, the single writer of every lease. Declared
// here with what it answers; its implementation needs the runners' namespace, so the Worker that
// hosts both provides it (`implementation`) once the runner's object exists.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as cf from "@cloudflare/workers-types";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type * as JobSlots from "./JobSlots.ts";
import * as SlotRows from "./SlotRows.ts";
import * as SlotsObject from "./SlotsObject.ts";
import type * as Slots from "./slots.ts";

/** The one object's name. */
export const NAME = "global";

export interface JobSlotsShape {
  readonly acquire: (req: Slots.AcquireRequest) => Effect.Effect<JobSlots.Acquire>;
  /** With the stamp the attempt's acquire carries: without it, the release is remembered for ever. */
  readonly release: (key: string, attempt: number, acceptedAt?: number) => Effect.Effect<boolean>;
  /** A reconcile round, for the Worker's cron. */
  readonly reconcile: () => Effect.Effect<JobSlots.Report>;
  readonly alarm: () => Effect.Effect<void>;
}

/** A reconcile round of the one object, as the Worker's cron runs it: its report. */
export const round = (slots: {
  readonly getByName: (name: string) => Pick<JobSlotsShape, "reconcile">;
}): Effect.Effect<JobSlots.Report> => Effect.suspend(() => slots.getByName(NAME).reconcile());

export class JobSlotsObject extends Cloudflare.DurableObject<JobSlotsObject, JobSlotsShape>()(
  "JobSlots",
) {}

/**
 * The object over its own SQLite and alarm, given the runners' namespace. On activation, inside
 * the object's `blockConcurrencyWhile`, it migrates its tables and sets its alarm from its rows
 * before it serves a call. The SQLite client is given the whole native storage, so a transaction
 * is the storage's own. The alarm is set inside one, meant to commit or roll back with the rows;
 * that the runtime does so for an alarm set through the storage, not the transaction's handle, is
 * not shown here. Should it not, the next call, round, activation or the Worker's cron corrects
 * the alarm.
 */
export const implementation = <R>(runners: Effect.Effect<SlotsObject.RunnerNamespace, never, R>) =>
  JobSlotsObject.make(
    Effect.gen(function* () {
      const namespace = yield* runners;
      const state = yield* Cloudflare.DurableObjectState;
      return Effect.gen(function* () {
        const runtime = yield* RuntimeContext;
        const native = state.raw as unknown as cf.DurableObjectState;
        const sql = yield* Layer.buildWithScope(
          SqliteClient.layer({ storage: native.storage }),
          Scope.makeUnsafe(),
        );
        const rows = yield* Effect.provide(Effect.andThen(SlotRows.migrate, SlotRows.storage), sql);
        const inRuntime = <A>(e: Effect.Effect<A, never, RuntimeContext>) =>
          Effect.provideService(e, RuntimeContext, runtime);
        const alarm: SlotsObject.Alarm = {
          get: inRuntime(state.storage.getAlarm()),
          set: (at) => inRuntime(state.storage.setAlarm(at)),
          delete: inRuntime(state.storage.deleteAlarm()),
        };
        const slots = yield* SlotsObject.serve(rows, SlotsObject.runnersOf(namespace), alarm);
        return {
          acquire: slots.acquire,
          release: slots.release,
          reconcile: () => slots.reconcile,
          alarm: () => Effect.asVoid(slots.alarm),
        } satisfies JobSlotsShape;
      }).pipe(Effect.orDie);
    }),
  );
