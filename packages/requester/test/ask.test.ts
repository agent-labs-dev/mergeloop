// How the queue's requests read the runner's answer to a start (`ask`): a replayed start the
// runner already holds, under the same name, is the job asked for, as the Rust's replayed job of
// one id was the one job.
import { describe, expect, it } from "@effect/vitest";
import { SandboxError, SandboxNotYet } from "@mergeloop/queue";
import type { Runner } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { ask, REFUSED } from "../src/ask.ts";
import type { RunnerPort } from "../src/contract.ts";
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
});
