// Cancelling an upload must not let a slow source bypass the interrupted handler's stop bound.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as GateFetch from "../src/gateFetch.ts";

describe("the interrupted handler's stop bound", () => {
  it("ends even when cancelling the request body does not settle", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finishCancel!: () => void;
    const cancelling = new Promise<void>((resolve) => {
      finishCancel = resolve;
    });
    const body = new ReadableStream<Uint8Array>({ cancel: () => cancelling });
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
      models: () => Effect.never,
      fetch: async (_url, init) => {
        started();
        return new Promise<Response>((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
        });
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
          host: "github.com",
          repo: "owner/repo",
          agent: true,
        },
        new Request("https://github.com/owner/repo.git/git-upload-pack", {
          method: "POST",
          body,
          duplex: "half",
        } as RequestInit),
      ),
      { signal: interrupted.signal },
    );
    await ready;
    interrupted.abort();
    const ended = await Promise.race([
      result.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 150)),
    ]);
    // Release the source even on failure, so the test itself leaves no handler running.
    finishCancel();
    await result;
    expect(ended).toBe(true);
  });
});
