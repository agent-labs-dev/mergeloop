// What every conformance file shares: a test on its own run and store, and a Rust test this
// slice has not ported yet, declared with the feature it needs.
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { Env, Run } from "./Run.ts";

/** `body` against `make()`'s run, on its own in-memory store. */
export const test = (
  name: string,
  make: () => Run,
  body: (run: Run) => Effect.Effect<void, unknown, Env>,
) =>
  it.effect(name, () => {
    const run = make();
    return Effect.provide(body(run), run.layer);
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
  | "job slots"
  | "git cache"
  | "repo status";

export const todo = (name: string, needs: Missing) => it.todo(`${name} [needs ${needs}]`);
