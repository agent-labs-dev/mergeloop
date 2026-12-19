// How the queue's requests read the runner's answer to a start (`ask`): a replayed start the
// runner already holds, under the same name, is the job asked for, as the Rust's replayed job of
// one id was the one job.
import { describe, expect, it } from "@effect/vitest";
import { SandboxError, SandboxNotYet } from "@mergeloop/queue";
import { JobRunner, type Runner } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { ask, REFUSED, UNANSWERED } from "../src/ask.ts";
import { type RunnerPort, RunnerUnavailable, StartUnanswered } from "../src/contract.ts";
import { FIRST, rebaseRequest } from "../src/request.ts";
import { PLACE, rebaseJob, TRUNK_SHA } from "./support.ts";

/** A front whose every start is answered `reply`. */
const answering = (reply: Runner.Reply): RunnerPort => ({
  tag: "queue",
  start: () => Effect.succeed(reply),
  status: () => Effect.succeed(undefined),
  cancel: () => Effect.void,
  ack: () => Effect.void,
  result: () => Effect.succeed({ _tag: "None" }),
});

const request = rebaseRequest(PLACE, rebaseJob(), FIRST, false, TRUNK_SHA, false);

describe("a start's answer, as the queue reads it", () => {
  it.effect("taken, or a reused id the runner already holds: the job asked for", () =>
    Effect.gen(function* () {
      for (const reply of [{ _tag: "Accepted", acceptedAt: 0 }, { _tag: "IdReused" }] as const)
        expect(yield* Effect.exit(ask(answering(reply), request))).toEqual(Exit.succeed(undefined));
    }),
  );

  it.effect("still being taken: not yet; refused for now: transient, saying why", () =>
    Effect.gen(function* () {
      const exit = (reason: "Accepting" | "AtCapacity" | "GitHubUnavailable") =>
        Effect.exit(ask(answering({ _tag: "Refused", reason }), request));
      expect(yield* exit("Accepting")).toEqual(
        Exit.fail(new SandboxNotYet({ reason: REFUSED.Accepting })),
      );
      expect(yield* exit("AtCapacity")).toEqual(
        Exit.fail(new SandboxError({ reason: REFUSED.AtCapacity })),
      );
    }),
  );

  it.effect(
    "sent and never answered: not yet, as it may have been taken; unreached: as it is",
    () =>
      Effect.gen(function* () {
        const failing = (e: StartUnanswered | RunnerUnavailable): RunnerPort => ({
          ...answering({ _tag: "IdReused" }),
          start: () => Effect.fail(e),
        });
        expect(
          yield* Effect.exit(ask(failing(new StartUnanswered({ reason: "reset" })), request)),
        ).toEqual(Exit.fail(new SandboxNotYet({ reason: UNANSWERED })));
        const unreached = new RunnerUnavailable({ reason: "no binding" });
        expect(yield* Effect.exit(ask(failing(unreached), request))).toEqual(Exit.fail(unreached));
      }),
  );

  it.effect("runs its take-back where the start certainly never began, and only there", () =>
    Effect.gen(function* () {
      const startsWith = (e: unknown): RunnerPort => ({
        ...answering({ _tag: "IdReused" }),
        start: () => Effect.fail(e as never),
      });
      for (const [e, back] of [
        [new JobRunner.InvalidRequest({ reason: "x" }), true],
        [new RunnerUnavailable({ reason: "not found" }), true],
        [new StartUnanswered({ reason: "reset" }), false],
      ] as const) {
        let taken = 0;
        yield* Effect.exit(
          ask(
            startsWith(e),
            request,
            Effect.sync(() => void taken++),
          ),
        );
        expect(taken, e._tag).toBe(back ? 1 : 0);
      }
      for (const [reply, back] of [
        [{ _tag: "Refused", reason: "AtCapacity" }, true],
        [{ _tag: "Refused", reason: "Accepting" }, false],
        [{ _tag: "Accepted", acceptedAt: 0 }, false],
      ] as const) {
        let taken = 0;
        yield* Effect.exit(
          ask(
            answering(reply),
            request,
            Effect.sync(() => void taken++),
          ),
        );
        expect(taken, JSON.stringify(reply)).toBe(back ? 1 : 0);
      }
    }),
  );
});
