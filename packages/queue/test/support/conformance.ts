// What every conformance file shares: a test on its own run and store, and a Rust test this
// slice has not ported yet, declared with the feature it needs.
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { Env, Run } from "./Run.ts";

/**
 * `body` against `make()`'s run, on its own in-memory store. A test ends with no merge GitHub
 * still has pending: a loop that asks for a merge and never sees it through is wrong.
 */
export const test = (
  name: string,
  make: () => Run,
  body: (run: Run) => Effect.Effect<void, unknown, Env>,
) =>
  it.effect(name, () => {
    const run = make();
    return Effect.provide(
      Effect.andThen(
        body(run),
        Effect.sync(() => expect(run.gh.pendingLeft, "pending merges left").toBe(0)),
      ),
      run.layer,
    );
  });

/**
 * The Rust features this slice leaves out. A test that needs one is declared under its own name,
 * with the feature, for the slice that ports it to write its body and run it.
 */
export type Missing =
  | "prep"
  | "reviews"
  | "batches"
  | "stacks"
  | "forks"
  | "fixes"
  | "reruns"
  | "billing"
  | "a push that stops a running job"
  | "repo status"
  | "a runner's publish that asks the queue";

export const todo = (name: string, needs: Missing) => it.todo(`${name} [needs ${needs}]`);
