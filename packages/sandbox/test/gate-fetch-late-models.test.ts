// A proxy answer that arrives as the request is interrupted must be let go of too.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as GateFetch from "../src/gateFetch.ts";

describe("an internal answer arriving during interruption", () => {
  it("cancels the proxy's late response body", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let cancelled = false;
    const unexpected = () => Effect.die("unexpected runner call");
    const gate = GateFetch.make({
      runner: () =>
        Effect.succeed<GateFetch.Runner<never>>({
          grant: () => Effect.succeed({ _tag: "Pass" }),
          responseBytes: unexpected,
          denied: unexpected,
          spec: unexpected,
          uploadStream: unexpected,
          done: unexpected,
          publisher: unexpected,
          publisherMay: unexpected,
          readStream: unexpected,
        }),
      models: (_props, request) =>
        Effect.uninterruptible(
          Effect.promise(() => {
            started();
            return new Promise<Response>((resolve) => {
              request.signal.addEventListener(
                "abort",
                () =>
                  resolve(
                    new Response(
                      new ReadableStream<Uint8Array>({
                        cancel() {
                          cancelled = true;
                        },
                      }),
                    ),
                  ),
                { once: true },
              );
            });
          }),
        ),
      fetch: async () => {
        throw new Error("unexpected internet request");
      },
      stopWaitMs: 20,
    });
    const interrupted = new AbortController();
    const result = Effect.runPromiseExit(
      gate(
        {
          role: "job",
          key: "runner",
          nonce: "1/1",
          host: "models.mergeloop.internal",
          repo: "owner/repo",
          agent: true,
        },
        new Request("http://models.mergeloop.internal/anthropic/api/hello", { method: "HEAD" }),
      ),
      {
        signal: interrupted.signal,
      },
    );
    await ready;
    interrupted.abort();
    await result;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancelled).toBe(true);
  });
});
