// The platform's edge: what a request costs before it is authenticated, its one budget, what
// stalls, named for what stalled, and a drain after a delivery that cannot stick.
import { generateKeyPairSync } from "node:crypto";
import { RELEASE_MS } from "@mergeloop/discovery";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { devApp } from "../src/DevApi.ts";
import { oneAtATime } from "../src/Mount.ts";
import { AFTER_DELIVERY } from "../src/Runs.ts";
import {
  BODY_BYTES_IN_FLIGHT,
  Drain,
  REQUEST_BUDGET,
  Refused,
  readBody,
  SMALL_CHUNK,
} from "../src/Webhooks.ts";
import { makeWorld, type Options, SECRET, T0, type World } from "./mount/harness.ts";
import { body, TARGETS } from "./mount/walk.ts";

const MiB = 1024 * 1024;
const withWorld = async <A>(options: Options, f: (world: World) => Promise<A>) => {
  const world = await makeWorld(options);
  try {
    return await f(world);
  } finally {
    await world.dispose();
  }
};

/** A stream of `chunks` chunks of 1 MiB, counting what is pulled and whether it was cancelled. */
const counted = (chunks: number) => {
  const seen = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull: (controller) => {
        if (seen.pulled >= chunks) return controller.close();
        seen.pulled++;
        controller.enqueue(new Uint8Array(MiB).fill(0x20));
      },
      cancel: () => {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { seen, stream };
};

/** `bytes` sent after `ms`, as a slow client sends them. */
const late = (bytes: Uint8Array, ms: number) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      setTimeout(() => {
        controller.enqueue(bytes);
        controller.close();
      }, ms);
    },
  });

const post = (w: World, headers: Record<string, string>, stream: ReadableStream<Uint8Array>) =>
  w.handler(
    new Request("http://test/webhooks/github", {
      method: "POST",
      headers: { "x-github-event": "push", ...headers },
      body: stream,
      duplex: "half",
    } as RequestInit),
  );

describe("before the body is touched", () => {
  it("a delivery with no signature, or none of its form, is a 401: no byte read, no secret read", () =>
    withWorld({}, async (w) => {
      for (const signature of [
        undefined,
        "",
        "sha256=",
        `sha1=${"0".repeat(40)}`,
        `sha256=${"0".repeat(63)}`,
        `sha256=${"0".repeat(65)}`,
        `sha256=${"g".repeat(64)}`,
        ` sha256=${"0".repeat(64)}x`,
      ]) {
        await w.reset();
        const { seen, stream } = counted(25);
        const res = await post(
          w,
          {
            "content-length": String(25 * MiB),
            ...(signature === undefined ? {} : { "x-hub-signature-256": signature }),
          },
          stream,
        );
        expect([signature, res.status, seen.pulled, w.seen.d1Statements]).toEqual([
          signature,
          401,
          0,
          0,
        ]);
      }
    }));

  it("a Content-Length of ten digits or more is past the limit: 413, unread", () =>
    withWorld({}, async (w) => {
      for (const given of ["1000000000", "99999999999999999999"]) {
        const { seen, stream } = counted(2);
        const res = await post(
          w,
          { "content-length": given, "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
          stream,
        );
        expect([given, res.status, seen.pulled, seen.cancelled]).toEqual([given, 413, 0, false]);
      }
    }));
});

describe("a body", () => {
  it("with no Content-Length is read as it comes, and heard", () =>
    withWorld({}, async (w) => {
      const bytes = body("other", TARGETS[0], "refs/heads/feature");
      const sent = await w.post("push", bytes, {
        delivery: "a",
        contentLength: null,
        stream: late(bytes, 0),
      });
      expect(sent.status).toBe(204);
      expect((await w.doorOf("repo:42"))?.marks.values).toEqual([["ref:feature", 1]]);
    }));

  it("past 25 MiB as it comes is refused, and its stream cancelled", () =>
    withWorld({}, async (w) => {
      const { seen, stream } = counted(30);
      const res = await post(w, { "x-hub-signature-256": `sha256=${"0".repeat(64)}` }, stream);
      expect(res.status).toBe(413);
      expect(seen.cancelled).toBe(true);
      expect(seen.pulled).toBeLessThanOrEqual(26);
    }));
});

describe("the limits, at their edges", () => {
  it(
    "25 MiB and one byte, as it comes, is refused; 25 MiB is not",
    () =>
      withWorld({}, async (w) => {
        const stream = (bytes: number) => {
          let sent = 0;
          return new ReadableStream<Uint8Array>(
            {
              pull: (controller) => {
                if (sent >= bytes) return controller.close();
                const n = Math.min(MiB, bytes - sent);
                sent += n;
                controller.enqueue(new Uint8Array(n).fill(0x20));
              },
            },
            { highWaterMark: 0 },
          );
        };
        const sig = { "x-hub-signature-256": `sha256=${"0".repeat(64)}` };
        expect((await post(w, sig, stream(25 * MiB + 1))).status).toBe(413);
        expect((await post(w, sig, stream(25 * MiB))).status).toBe(401);
      }),
    30_000,
  );

  it("a body one byte past its Content-Length is refused as it comes, its stream cancelled", () =>
    withWorld({}, async (w) => {
      const seen = { cancelled: false };
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new Uint8Array(11)),
        cancel: () => {
          seen.cancelled = true;
        },
      });
      const res = await post(
        w,
        { "content-length": "10", "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
        stream,
      );
      expect([res.status, seen.cancelled]).toEqual([400, true]);
    }));

  it(
    "a request answered gives its bytes back: two 25 MiB bodies, one after the other",
    () =>
      withWorld({}, async (w) => {
        const sig = {
          "content-length": String(25 * MiB),
          "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
        };
        expect((await post(w, sig, counted(25).stream)).status).toBe(401);
        expect((await post(w, sig, counted(25).stream)).status).toBe(401);
      }),
    30_000,
  );
});

describe("the request's one budget", () => {
  it("is under the ten seconds GitHub waits", () => {
    expect(Duration.toMillis(REQUEST_BUDGET)).toBeLessThan(10_000);
    expect(Duration.toMillis(REQUEST_BUDGET)).toBeGreaterThanOrEqual(8_000);
  });

  it(
    "a body slower than four seconds is still read, and the whole answered within it",
    () =>
      withWorld({ hang: true }, async (w) => {
        const bytes = body("other", TARGETS[0], "refs/heads/feature");
        const started = performance.now();
        const sent = await w.post("push", bytes, { delivery: "a", stream: late(bytes, 5_000) });
        const took = performance.now() - started;
        // Read at five seconds; the object never answers; the budget ends it, not receive's own 5.
        expect(sent.status).toBe(503);
        expect(took).toBeGreaterThan(5_000);
        expect(took).toBeLessThan(Duration.toMillis(REQUEST_BUDGET) + 500);
        expect(w.seen.delivered).toEqual(["repo:42"]);
        expect(w.seen.logs.map((l) => [l.level, l.message])).toContainEqual([
          "Warn",
          "a delivery ran out of the request's budget",
        ]);
      }),
    20_000,
  );
});

describe("what the route says of what it refused", () => {
  it("a secret that cannot be read, the isolate's bound reached, the budget run out", async () => {
    await withWorld({ app: "not the App's JSON" }, async (w) => {
      await w.reset();
      const { stream } = counted(1);
      const res = await post(
        w,
        { "content-length": String(MiB), "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
        stream,
      );
      expect(res.status).toBe(500);
      expect(w.seen.logs.map((l) => [l.level, l.message])).toContainEqual([
        "Warn",
        "the webhook secret could not be read",
      ]);
    });
    await withWorld({}, async (w) => {
      await w.reset();
      const { stream } = counted(33);
      const res = await post(w, { "x-hub-signature-256": `sha256=${"0".repeat(64)}` }, stream);
      // 33 MiB, without a length: the isolate's 32 MiB is reached before the 25 MiB limit is not.
      expect([413, 503]).toContain(res.status);
    });
  }, 30_000);

  it(
    "past the isolate's bound: 503, logged",
    () =>
      withWorld({}, async (w) => {
        await w.reset();
        // One body holds exactly 25 MiB, and does not end, while the next comes.
        let held = 0;
        const holding = post(
          w,
          { "content-length": String(25 * MiB), "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
          new ReadableStream<Uint8Array>(
            {
              pull: async (controller) => {
                if (held < 25) {
                  held++;
                  controller.enqueue(new Uint8Array(MiB));
                  return;
                }
                await new Promise((resolve) => setTimeout(resolve, 300));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        const { stream } = counted(10);
        const next = await post(
          w,
          { "content-length": String(10 * MiB), "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
          stream,
        );
        expect(next.status).toBe(503);
        expect(w.seen.logs.map((l) => [l.level, l.message])).toContainEqual([
          "Warn",
          "the isolate holds as many bodies as it may",
        ]);
        expect((await holding).status).toBe(401);
      }),
    30_000,
  );
});

describe("a stall is named for what stalled", () => {
  it(
    "the webhook secret's read: 503, said to be the store's",
    () =>
      withWorld({ stall: /FROM secrets/ }, async (w) => {
        await w.reset();
        const { seen, stream } = counted(1);
        const res = await post(
          w,
          { "content-length": String(MiB), "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
          stream,
        );
        expect([res.status, seen.pulled]).toEqual([503, 0]);
        const said = w.seen.logs.map((l) => l.message);
        expect(said).toContain("the webhook secret did not answer in time");
        expect(said).not.toContain("a delivery's body did not come in time");
      }),
    20_000,
  );

  it(
    "the body: 408, said to be the body's, and its stream cancelled",
    () =>
      withWorld({}, async (w) => {
        await w.reset();
        const seen = { cancelled: false };
        const stream = new ReadableStream<Uint8Array>({
          pull: () => new Promise(() => {}),
          cancel: () => {
            seen.cancelled = true;
          },
        });
        const res = await post(
          w,
          { "content-length": String(MiB), "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
          stream,
        );
        expect(res.status).toBe(408);
        expect(seen.cancelled).toBe(true);
        const said = w.seen.logs.map((l) => l.message);
        expect(said).toContain("a delivery's body did not come in time");
        expect(said).not.toContain("the webhook secret did not answer in time");
      }),
    20_000,
  );
});

describe("the drain after a delivery", () => {
  it("whose release never answers still ends, and the next starts", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const silent = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.never),
    );
    await withWorld(
      {
        realDrain: true,
        http: silent,
        app: JSON.stringify({ ...devApp(SECRET), pem: privateKey }),
        stall: /UPDATE reread_runs SET held_until = 0/,
      },
      async (w) => {
        await w.run(
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) =>
              sql`INSERT INTO reread_asks (installation, repository, due_at) VALUES (7, 0, 0)`,
          ),
        );
        const holding = () =>
          w.run(
            Effect.flatMap(
              SqlClient.SqlClient,
              (sql) => sql<{ held_until: number }>`SELECT held_until FROM reread_runs`,
            ),
          );
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const first = w.run(Effect.flatMap(Drain, (d) => d.once));
          for (let i = 0; i < 2_000 && (await holding()).length === 0; i++) {
            await new Promise((resolve) => setImmediate(resolve));
          }
          expect((await holding()).map((r) => r.held_until)).toEqual([T0 + 30_000]);
          // Its limit, then its release's own bound: the release never answers.
          await vi.advanceTimersByTimeAsync(Duration.toMillis(AFTER_DELIVERY) + RELEASE_MS + 1);
          await first;
          w.seen.logs = [];
          const next = w.run(Effect.flatMap(Drain, (d) => d.once));
          await vi.advanceTimersByTimeAsync(Duration.toMillis(AFTER_DELIVERY) + RELEASE_MS + 1);
          await next;
          const said = w.seen.logs.map((l) => l.message);
          expect(said).not.toContain("a drain after a delivery is running already");
          expect(said.some((m) => m.startsWith("the drain after a delivery:"))).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      },
    );
  }, 60_000);
});

describe("one at a time", () => {
  it("keeps the next out until its deadline though the work never ends", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const single = oneAtATime(Duration.seconds(30), "a run");
        let started = 0;
        const stuck = Effect.sync(() => {
          started++;
        }).pipe(Effect.andThen(Effect.never), Effect.uninterruptible);
        yield* Effect.forkDetach(single(stuck));
        yield* Effect.yieldNow;
        yield* single(stuck).pipe(Effect.forkDetach);
        yield* Effect.yieldNow;
        expect(started).toBe(1);
        yield* TestClock.adjust("29999 millis");
        yield* single(stuck).pipe(Effect.forkDetach);
        yield* Effect.yieldNow;
        expect(started).toBe(1);
        yield* TestClock.adjust("1 millis");
        yield* single(stuck).pipe(Effect.forkDetach);
        yield* Effect.yieldNow;
        expect(started).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
    ));

  it("lets the next start at once when the work ends", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const single = oneAtATime(Duration.seconds(30), "a run");
        let started = 0;
        const work = Effect.sync(() => {
          started++;
        });
        yield* single(work);
        yield* single(work);
        expect(started).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
    ));
});

describe("readBody, at the isolate's bound", () => {
  const chunks = (...sizes: Array<number>) =>
    new Request("http://test/", {
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        start: (controller) => {
          for (const n of sizes) controller.enqueue(new Uint8Array(n));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);

  it("takes a body that reaches the bound, and refuses the byte past it", async () => {
    const at = { bytes: BODY_BYTES_IN_FLIGHT - MiB };
    const whole = await Effect.runPromise(readBody(chunks(MiB), undefined, at, { bytes: 0 }));
    expect(whole.length).toBe(MiB);
    expect(at.bytes).toBe(BODY_BYTES_IN_FLIGHT);
    const past = { bytes: BODY_BYTES_IN_FLIGHT - MiB };
    const refused = await Effect.runPromise(
      Effect.flip(readBody(chunks(MiB, 1), undefined, past, { bytes: 0 })),
    );
    expect(refused instanceof Refused && refused.status).toBe(503);
  });

  it("takes 25 MiB, and refuses the byte past it itself, not leaving it to receive", async () => {
    const roomy = () => ({ bytes: -64 * MiB });
    const whole = await Effect.runPromise(
      readBody(chunks(...Array(25).fill(MiB)), undefined, roomy(), { bytes: 0 }),
    );
    expect(whole.length).toBe(25 * MiB);
    const refused = await Effect.runPromise(
      Effect.flip(readBody(chunks(...Array(25).fill(MiB), 1), undefined, roomy(), { bytes: 0 })),
    );
    expect(refused instanceof Refused && refused.status).toBe(413);
  });

  it("gives back the bytes in the order they came, whatever sizes they came in", async () => {
    // Small chunks are copied into blocks and large ones kept: the two kinds interleaved, a
    // block filled and passed, a small chunk last, and a body of small chunks alone.
    for (const sizes of [
      [1, SMALL_CHUNK, 3, SMALL_CHUNK + 7, 2],
      [...Array<number>(3000).fill(1), SMALL_CHUNK, 500, 500, 500],
      [SMALL_CHUNK - 1, SMALL_CHUNK - 1, 1],
      [5],
    ]) {
      let next = 0;
      const parts = sizes.map((n) => Uint8Array.from({ length: n }, () => next++ % 251));
      const sent = new Request("http://test/", {
        method: "POST",
        body: new ReadableStream<Uint8Array>({
          start: (controller) => {
            for (const p of parts) controller.enqueue(p);
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit);
      const total = sizes.reduce((a, b) => a + b, 0);
      const taken = { bytes: 0 };
      const body = await Effect.runPromise(readBody(sent, total, { bytes: 0 }, taken));
      expect(taken.bytes).toBe(total);
      expect(body.length).toBe(total);
      expect(body.every((b, i) => b === i % 251)).toBe(true);
    }
  });
});
