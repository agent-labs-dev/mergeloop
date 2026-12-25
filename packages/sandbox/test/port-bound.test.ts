// No port holds the drain: a call that never answers is `Unknown` once it has taken `PORT_MS`,
// and not a moment before, whichever port it is; the command stays owed, and the drain goes on.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as C from "../src/custody.ts";
import * as JR from "../src/JobRunner.ts";
import type * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";
import { requestOf } from "../src/testing.ts";
import { commitOf } from "./support/custody.ts";
import { memoryWorld } from "./support/doneOnce.ts";

const never = () => Effect.never;
const intent = { ref: "feat", expectedOld: "a", newSha: "b" } as unknown as R.Intent;

/** Each command, and the ports that never answer it. */
const COMMANDS: ReadonlyArray<[O.Action, (p: JR.Ports) => JR.Ports]> = [
  [
    { _tag: "AcquireLease", attempt: 1, acceptedAt: 0 },
    (p) => ({ ...p, slots: { ...p.slots, acquire: never } }),
  ],
  [
    { _tag: "ReleaseLease", attempt: 1 } as O.Action,
    (p) => ({ ...p, slots: { ...p.slots, release: never } }),
  ],
  [{ _tag: "ReadPr", attempt: 1 }, (p) => ({ ...p, github: { ...p.github, readPr: never } })],
  [
    { _tag: "UpdateBranch", attempt: 1, intent, update: 1 },
    (p) => ({ ...p, github: { ...p.github, updateBranch: never } }),
  ],
  [
    { _tag: "ReadBranch", attempt: 1, ref: "refs/heads/feat", read: 1 },
    (p) => ({ ...p, github: { ...p.github, branchSha: never } }),
  ],
  [
    { _tag: "Revoke", attempt: 1 },
    (p) => ({ ...p, credentials: { ...p.credentials, revoke: never } }),
  ],
  [{ _tag: "Deliver", attempt: 1, delivery: 1 }, (p) => ({ ...p, deliver: never })],
  [
    { _tag: "StopContainer", attempt: 1, run: 1, check: 1 } as O.Action,
    (p) => ({ ...p, containers: { ...p.containers, stop: never } }),
  ],
  [
    { _tag: "CheckContainer", attempt: 1, run: 1, check: 1 },
    (p) => ({ ...p, containers: { ...p.containers, status: never } }),
  ],
  [
    { _tag: "DestroyRuns", attempt: 1, run: 1 } as O.Action,
    (p) => ({ ...p, containers: { ...p.containers, destroy: never } }),
  ],
];

describe("a port that never answers", () => {
  it.effect("is Unknown once its call has taken PORT_MS, and not before, for every command", () =>
    Effect.gen(function* () {
      const w = memoryWorld();
      const runner = yield* JR.make(w.storage, w.alarm, w.ports);
      yield* runner.start(requestOf());
      const job = w.s.job as R.Job;
      // A token owed a revoke, so the revoke has a call to make.
      yield* w.storage.putCustody({
        ...C.EMPTY,
        runs: [],
        loose: [{ token: "fake-read-0", expiresAt: Number.MAX_SAFE_INTEGER }],
      });
      const wrong: Array<string> = [];
      for (const [c, silence] of COMMANDS) {
        // A GitHub call runs only while the record owes it, in its phase: the record put there.
        const now = yield* Clock.currentTimeMillis;
        const moving = (awaiting: "updating" | "reading") =>
          ({
            ...job,
            phase: {
              _tag: "Moving",
              intent,
              deadline: now + R.MOVE_MS,
              awaiting,
              reads: 1,
              updates: 1,
              unanswered: [],
            },
          }) as R.Job;
        w.s.job =
          c._tag === "ReadPr"
            ? ({ ...job, acceptedAt: now, phase: { _tag: "Accepting", leased: true } } as R.Job)
            : c._tag === "UpdateBranch"
              ? moving("updating")
              : c._tag === "ReadBranch"
                ? moving("reading")
                : job;
        const world = JR.world(silence(w.ports), w.storage);
        const call = yield* Effect.forkChild(Effect.exit(world.run(c, job, commitOf(w.storage))));
        yield* TestClock.adjust(JR.PORT_MS - 1);
        if (call.pollUnsafe() !== undefined) wrong.push(`${c._tag}: over before PORT_MS`);
        yield* TestClock.adjust(1);
        const exit = call.pollUnsafe();
        if (exit === undefined) {
          wrong.push(`${c._tag}: still waiting at PORT_MS`);
          yield* Fiber.interrupt(call);
        } else if (exit._tag === "Success" && exit.value._tag === "Success" && c._tag !== "ReadPr")
          wrong.push(`${c._tag}: an answer from a port that gave none`);
      }
      expect(wrong).toEqual([]);
    }),
  );
});
