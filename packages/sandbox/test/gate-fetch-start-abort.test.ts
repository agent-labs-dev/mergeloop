// A signal can abort synchronously while a dependency starts, before runFork returns.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as GateFetch from "../src/gateFetch.ts";

describe("a hang-up while dependency work starts", () => {
  for (const stage of ["runner", "models"] as const) {
    it(`stops ${stage} work even if the signal aborts before its listener is attached`, async () => {
      const hungUp = new AbortController();
      let finalized = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const work = Effect.andThen(
        Effect.sync(() => hungUp.abort()),
        Effect.promise(() => held),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            finalized = true;
          }),
        ),
      );
      const unexpected = () => Effect.die("unexpected runner call");
      const gate = GateFetch.make({
        runner: () =>
          Effect.succeed<GateFetch.Runner<never>>({
            grant: () =>
              stage === "runner"
                ? Effect.as(work, { _tag: "Pass" } as const)
                : Effect.succeed({ _tag: "Pass" }),
            responseBytes: unexpected,
            denied: unexpected,
            spec: unexpected,
            uploadStream: unexpected,
            done: unexpected,
            publisher: unexpected,
            publisherMay: unexpected,
            readStream: unexpected,
          }),
        models: () => Effect.as(work, new Response(null)),
        fetch: async () => {
          throw new Error("unexpected internet request");
        },
        stopWaitMs: 20,
      });
      const result = Effect.runPromise(
        gate(
          {
            role: "job",
            key: "runner",
            nonce: "1/1",
            host: "models.mergeloop.internal",
            repo: "owner/repo",
            agent: true,
          },
          new Request("http://models.mergeloop.internal/anthropic/api/hello", {
            method: "HEAD",
            signal: hungUp.signal,
          }),
        ),
      );
      const ended = await Promise.race([
        result.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      const stopped = finalized;
      // Release leaked work even when the assertion fails.
      release();
      await result;
      expect({ ended, finalized: stopped }).toEqual({ ended: true, finalized: true });
    });
  }
});
