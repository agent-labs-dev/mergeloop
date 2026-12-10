// What a delivery costs before it is authenticated, and what its body costs at all.
import { describe, expect, it } from "vitest";
import { bodyBeforeSecret } from "./fixtures/wrongMounts.ts";
import { makeWorld, type Options, type World } from "./mount/harness.ts";
import { body, TARGETS } from "./mount/walk.ts";

const withWorld = async <A>(options: Options, f: (world: World) => Promise<A>) => {
  const world = await makeWorld(options);
  try {
    return await f(world);
  } finally {
    await world.dispose();
  }
};

const MiB = 1024 * 1024;

/** A stream of `chunks` chunks of 1 MiB, counting what is pulled, and never ending if `stall`. */
const counted = (chunks: number, stall = false) => {
  const seen = { pulled: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull: (controller) => {
        if (seen.pulled >= chunks) {
          if (!stall) controller.close();
          return stall ? new Promise(() => {}) : undefined;
        }
        seen.pulled++;
        controller.enqueue(new Uint8Array(MiB).fill(0x20));
        return undefined;
      },
    },
    { highWaterMark: 0 },
  );
  return { seen, stream };
};

const within = <A>(ms: number, p: Promise<A>) =>
  Promise.race([p, new Promise<"late">((r) => setTimeout(() => r("late"), ms))]);

/** What a deployment with no webhook secret reads of a 25 MiB body: its answer, and the chunks. */
const unsecured = (options: Options) =>
  withWorld({ ...options, app: null }, async (w) => {
    const { seen, stream } = counted(25);
    const sent = await w.post("push", new Uint8Array(25 * MiB), { stream });
    return { status: sent.status, pulled: seen.pulled };
  });

describe("a delivery's body", () => {
  it("is not read at all by a deployment with no webhook secret", async () => {
    expect(await unsecured({})).toEqual({ status: 404, pulled: 0 });
  });

  it("rejects a mount that reads the body before it looks up the secret", async () => {
    const read = await unsecured({ webhooks: bodyBeforeSecret });
    expect(read.status).toBe(404);
    expect(read.pulled).toBe(25);
  });

  it(
    "that stalls is cut at the request's deadline and answered",
    () =>
      withWorld({}, async (w) => {
        const { seen, stream } = counted(1, true);
        const sent = await within(
          12_000,
          w.post("push", new Uint8Array(2 * MiB), { stream, contentLength: 2 * MiB }),
        );
        expect(sent === "late" ? "late" : sent.status).toBe(408);
        expect(seen.pulled).toBe(1);
        expect(w.seen.delivered).toEqual([]);
      }),
    20_000,
  );

  it("with a Content-Length past 25 MiB is refused unread", () =>
    withWorld({}, async (w) => {
      const { seen, stream } = counted(26);
      const sent = await w.post("push", new Uint8Array(0), {
        stream,
        contentLength: 25 * MiB + 1,
        signature: `sha256=${"0".repeat(64)}`,
      });
      expect(sent.status).toBe(413);
      expect(seen.pulled).toBe(0);
    }));

  it("longer or shorter than its Content-Length is refused", () =>
    withWorld({}, async (w) => {
      const longer = counted(3);
      expect(
        (
          await w.post("push", new Uint8Array(2 * MiB), {
            stream: longer.stream,
            contentLength: 2 * MiB,
          })
        ).status,
      ).toBe(400);
      const shorter = counted(1);
      expect(
        (
          await w.post("push", new Uint8Array(2 * MiB), {
            stream: shorter.stream,
            contentLength: 2 * MiB,
          })
        ).status,
      ).toBe(400);
      expect(w.seen.delivered).toEqual([]);
    }));
});

/** A stream of `bytes`, in one chunk, or failing after it if `fail`. */
const once = (bytes: Uint8Array, fail = false) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(bytes);
      if (fail) controller.error(new Error("the connection broke"));
      else controller.close();
    },
  });

describe("a delivery's length", () => {
  it("one byte past its Content-Length is refused", () =>
    withWorld({}, async (w) => {
      const sent = await w.post("push", new Uint8Array(11), {
        stream: once(new Uint8Array(11)),
        contentLength: 10,
      });
      expect(sent.status).toBe(400);
    }));

  it("a Content-Length that is no length is refused unread", () =>
    withWorld({}, async (w) => {
      for (const given of ["abc", "1e3", "+5", "-1", "0x5"]) {
        const { seen, stream } = counted(1);
        const req = await w.handler(
          new Request("http://test/webhooks/github", {
            method: "POST",
            headers: { "content-length": given, "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
            body: stream,
            duplex: "half",
          } as RequestInit),
        );
        expect([given, req.status, seen.pulled]).toEqual([given, 400, 0]);
      }
    }));

  it("a body whose connection breaks is a failure, not the client's 400", () =>
    withWorld({}, async (w) => {
      const sent = await w.post("push", new Uint8Array(10), {
        stream: once(new Uint8Array(4), true),
        contentLength: 10,
      });
      expect(sent.status).toBe(500);
    }));

  it("a webhook secret that cannot be read is a 500, the body untouched", () =>
    withWorld({ app: "not the App's JSON" }, async (w) => {
      const { seen, stream } = counted(3);
      const sent = await w.post("push", new Uint8Array(3 * MiB), { stream });
      expect([sent.status, seen.pulled]).toEqual([500, 0]);
    }));
});

describe("the drain after a delivery", () => {
  it("is started once at a time in an isolate, and not for a duplicate", () =>
    withWorld({}, async (w) => {
      const push = body("other", TARGETS[0]);
      for (let i = 0; i < 10; i++)
        expect((await w.post("push", push, { delivery: "same" })).status).toBe(204);
      expect(w.seen.background.length).toBe(1);
    }));
});
