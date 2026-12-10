// What a delivery holds of its body, and for how long: measured after forced collections, in a
// process of its own (the `memory` project, `--expose-gc`). A body or a request still reachable
// is never collected, whatever the load, so neither test can flake on a busy machine.
import { sign } from "@mergeloop/webhooks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Background, Drain } from "../src/Webhooks.ts";
import { requestToBackground } from "./fixtures/wrongMounts.ts";
import { makeWorld, type Options, SECRET } from "./mount/harness.ts";

const MiB = 1024 * 1024;
const gc = (globalThis as { gc?: () => void }).gc;

const collect = async () => {
  for (let i = 0; i < 6; i++) {
    gc?.();
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** A push to repository 42's default branch, padded to `size` bytes: it asks for a reread. */
const padded = (size: number) => {
  const head = new TextEncoder().encode(
    '{"ref":"refs/heads/main","installation":{"id":7},"repository":{"id":42,"full_name":"o/r","default_branch":"main"},"pad":"',
  );
  const bytes = new Uint8Array(size).fill(0x78);
  bytes.set(head, 0);
  bytes[size - 2] = 0x22;
  bytes[size - 1] = 0x7d;
  return bytes;
};

/** A stream of `bytes` in 1 MiB chunks, each a copy, so the stream holds what it has not sent. */
const streamOf = (bytes: Uint8Array) => {
  let at = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull: (controller) => {
        if (at >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(at, at + MiB));
        at += MiB;
      },
    },
    { highWaterMark: 0 },
  );
};

/** Three 10 MiB deliveries whose drains never end, the work held as `waitUntil` holds it. */
const threeHung = async (
  background: (held: Array<Promise<unknown>>) => Layer.Layer<Background>,
) => {
  const held: Array<Promise<unknown>> = [];
  // A drain waiting on what the test holds, as one waiting on GitHub is held by its socket: a
  // bare `Effect.never` is referenced by nothing, and collected with all it holds.
  const finish = Effect.runSync(Deferred.make<void>());
  const options: Options = {
    background: background(held),
    drain: Layer.succeed(Drain, Drain.of({ once: Deferred.await(finish) })),
  };
  const world = await makeWorld(options);
  try {
    // The first request to reach an object stays reachable from the test's own simulated
    // object, which is built on that request's fiber, background or none (measured): one that
    // asks for nothing goes first, and only the three are counted.
    await world.post(
      "push",
      new TextEncoder().encode(
        '{"ref":"refs/heads/feature","installation":{"id":7},"repository":{"id":42,"full_name":"o/r","default_branch":"main"}}',
      ),
      { delivery: "warm" },
    );
    await collect();
    const before = process.memoryUsage().arrayBuffers;
    const statuses: Array<number> = [];
    for (let i = 0; i < 3; i++) {
      // In a scope of its own, so the test holds nothing of the body once posted.
      statuses.push(
        await (async () => {
          const bytes = padded(10 * MiB);
          const signature = await Effect.runPromise(sign(Redacted.make(SECRET), bytes));
          const sent = await world.post("push", bytes.subarray(0, 0), {
            delivery: `d-${i}`,
            signature,
            stream: streamOf(bytes),
            contentLength: bytes.length,
          });
          return sent.status;
        })(),
      );
    }
    await collect();
    return {
      statuses,
      hung: held.length,
      // The three as the server held them: the first, the warm-up's, is the object's own.
      alive: world.seen.served.slice(1).filter((r) => r.deref() !== undefined).length,
      reached: world.seen.served.length,
      retained: process.memoryUsage().arrayBuffers - before,
    };
  } finally {
    Effect.runSync(Deferred.succeed(finish, undefined));
    await Promise.all(held);
    await world.dispose();
  }
};

/** `Background.make`, as the Worker's: its promises held, as `waitUntil` holds them. */
const holding = (held: Array<Promise<unknown>>) =>
  Background.make(Effect.succeed((promise: Promise<unknown>) => void held.push(promise)));

describe("what outlives a delivery's answer", () => {
  it("holds nothing of the request or its body while three drains hang", async () => {
    const out = await threeHung(holding);
    expect(out.statuses).toEqual([204, 204, 204]);
    // Each drain hangs (this drain is no isolate's one at a time): three held.
    expect(out.hung).toBe(3);
    expect(out.reached).toBe(4);
    expect(out.alive).toBe(0);
    expect(out.retained).toBeLessThan(2 * MiB);
  });

  it("rejects work that is handed the request's context", async () => {
    const out = await threeHung(requestToBackground);
    expect(out.statuses).toEqual([204, 204, 204]);
    expect(out.alive).toBeGreaterThan(0);
  });
});

describe("one 25 MiB delivery", () => {
  it("holds at its peak the body's one buffer and what the HMAC holds of it", async () => {
    const world = await makeWorld({});
    const subtle = crypto.subtle;
    const sign0 = subtle.sign.bind(subtle);
    let peak = 0;
    try {
      const bytes = padded(25 * MiB);
      const signature = await Effect.runPromise(sign(Redacted.make(SECRET), bytes));
      await collect();
      const before = process.memoryUsage().arrayBuffers;
      const sample = () => {
        peak = Math.max(peak, process.memoryUsage().arrayBuffers - before);
      };
      subtle.sign = (async (...args: Parameters<typeof sign0>) => {
        sample();
        const out = await sign0(...args);
        sample();
        return out;
      }) as typeof subtle.sign;
      const sent = await world.post("push", bytes.subarray(0, 0), {
        delivery: "big",
        signature,
        stream: streamOf(bytes),
        contentLength: bytes.length,
      });
      expect(sent.status).toBe(204);
      console.log(`peak over the test's own 25 MiB: ${(peak / MiB).toFixed(1)} MiB`);
      expect(peak).toBeGreaterThanOrEqual(25 * MiB);
      expect(peak).toBeLessThan(52 * MiB);
    } finally {
      subtle.sign = sign0;
      await world.dispose();
    }
  });
});

describe("before authentication", () => {
  it("five requests that claim 25 MiB and send nothing hold nothing", async () => {
    const world = await makeWorld({});
    try {
      await collect();
      const before = process.memoryUsage().arrayBuffers;
      const answers = Array.from({ length: 5 }, () =>
        world.handler(
          new Request("http://test/webhooks/github", {
            method: "POST",
            headers: {
              "content-length": String(25 * MiB),
              "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
            },
            body: new ReadableStream({ pull: () => new Promise(() => {}) }),
            duplex: "half",
          } as RequestInit),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      await collect();
      const held = process.memoryUsage().arrayBuffers - before;
      expect(held).toBeLessThan(MiB);
      expect((await Promise.all(answers)).map((r) => r.status)).toEqual(Array(5).fill(408));
    } finally {
      await world.dispose();
    }
  }, 30_000);

  it("concurrent 25 MiB bodies under a well-formed signature stay within the isolate's bound", async () => {
    const { BODY_BYTES_IN_FLIGHT } = await import("../src/Webhooks.ts");
    const world = await makeWorld({});
    let peak = 0;
    try {
      await collect();
      const before = process.memoryUsage().arrayBuffers;
      const timer = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().arrayBuffers - before);
      }, 1);
      const statuses = await Promise.all(
        [0, 1, 2].map((i) =>
          world.post("push", new Uint8Array(0), {
            delivery: `d-${i}`,
            signature: `sha256=${"0".repeat(64)}`,
            contentLength: 25 * MiB,
            // Each chunk made as it is pulled: the stream holds nothing it has not sent.
            stream: (() => {
              let sent = 0;
              return new ReadableStream<Uint8Array>(
                {
                  pull: (controller) => {
                    if (sent >= 25) return controller.close();
                    sent++;
                    controller.enqueue(new Uint8Array(MiB).fill(0x20));
                  },
                },
                { highWaterMark: 0 },
              );
            })(),
          }),
        ),
      );
      clearInterval(timer);
      const codes = statuses.map((s) => s.status).sort();
      console.log(`statuses ${codes.join(",")}; peak ${(peak / MiB).toFixed(1)} MiB`);
      // One is read whole and its signature refused; the rest find the isolate's bound taken.
      expect(codes).toContain(401);
      expect(codes).toContain(503);
      expect(peak).toBeLessThan(2 * BODY_BYTES_IN_FLIGHT + 26 * MiB);
    } finally {
      await world.dispose();
    }
  }, 60_000);
});
