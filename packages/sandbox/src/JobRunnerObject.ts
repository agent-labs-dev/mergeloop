// The job runner's Durable Object, as Alchemy's Effect-native object builds it: its rows in the
// object's SQLite (`JobRunnerRows.ts`), its alarm in the object's storage, and the runner
// (`JobRunner.ts`) over them, given the ports the object reaches the world through.
//
// Time: the machine judges every event by the object's clock when the event arrives, never by
// anything a caller says.
import type * as Cloudflare from "@alchemy.run/cloudflare";
import type * as cf from "@cloudflare/workers-types";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as CheckPorts from "./checkPorts.ts";
import * as JR from "./JobRunner.ts";
import * as Rows from "./JobRunnerRows.ts";
import type * as Mailbox from "./mailbox.ts";
import type * as O from "./RunnerObject.ts";

/**
 * The ports the object is given: the part store is its own rows, and done's check, unless given,
 * is the job program's own over them (`checkPorts.ts`).
 */
export type Ports = Omit<JR.Ports<Rows.StreamBody>, "parts" | "check" | "handed"> &
  Partial<Pick<JR.Ports, "check" | "handed">>;

/** The object's ports: `ports`, its own check over its rows where `ports` gives none. */
export const withOwnCheck = (
  ports: Ports,
  rows: {
    readonly storage: Pick<JR.Storage, "transaction">;
    readonly parts: Pick<JR.Ports<Rows.StreamBody>["parts"], "read">;
  },
): Omit<JR.Ports<Rows.StreamBody>, "parts"> => {
  const own = CheckPorts.make({ transaction: rows.storage.transaction, read: rows.parts.read });
  return { ...ports, check: ports.check ?? own.check, handed: ports.handed ?? own.handed };
};

/**
 * Activates the object: its rows, its alarm and its runner. Run inside the object's
 * activation, with its `RuntimeContext`.
 */
export const activate = (state: Cloudflare.DurableObjectState["Service"], ports: Ports) =>
  Effect.gen(function* () {
    const runtime = yield* RuntimeContext;
    const native = state.raw as unknown as cf.DurableObjectState;
    const context = yield* Layer.buildWithScope(
      SqliteClient.layer({ storage: native.storage }),
      Scope.makeUnsafe(),
    );
    const rows = yield* Effect.provide(Rows.make, context);
    const inRuntime = <A>(e: Effect.Effect<A, never, RuntimeContext>) =>
      Effect.provideService(e, RuntimeContext, runtime);
    const alarm: O.Alarm = {
      get: Effect.map(inRuntime(state.storage.getAlarm()), (at) => at ?? null),
      set: (at) => inRuntime(state.storage.setAlarm(at)),
      delete: inRuntime(state.storage.deleteAlarm()),
    };
    const runner = yield* JR.make(rows.storage, alarm, {
      ...withOwnCheck(ports, rows),
      parts: rows.parts,
    });
    return {
      ...runner,
      /** A part streamed from a request body, into this object's rows. */
      uploadStream: (
        caller: Mailbox.Caller,
        name: string,
        length: number | undefined,
        stream: ReadableStream<Uint8Array>,
      ) => runner.upload(caller, name, length, Rows.streamBody(stream)),
      /** A stored part's bytes, streamed a chunk at a time. */
      readStream: rows.readStream,
    };
  });
