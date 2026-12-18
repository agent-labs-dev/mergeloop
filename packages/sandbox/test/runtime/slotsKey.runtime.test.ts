// The slots port's key in the job runner's own rows, in local workerd (`Runner.ts`, the real port
// over the real rows, the slots object faked in the object's world): an acquire writes the key; a
// release owed once the record is gone reads it there, after an eviction, and frees the lease; and
// a purge keeps it.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as J from "../../src/job.ts";
import * as R from "../../src/runner.ts";
import { requestOf } from "../../src/testing.ts";
import type { World } from "./Runner.ts";
import Stack from "./stack.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
});
const stack = beforeAll(deploy(Stack), { timeout: 300_000 });
afterAll(destroy(Stack));

const sleep = (ms: number) => Effect.promise(() => new Promise((r) => setTimeout(r, ms)));

/** The test runner `name`'s calls, each asked again while the object is evicted under it. */
const runner = (name: string) =>
  Effect.gen(function* () {
    const { url } = yield* stack;
    const attempt = <A>(call: string, ...args: Array<unknown>) =>
      Effect.gen(function* () {
        const res = yield* HttpClient.post(`${url}/runner/${name}/${call}`, {
          body: HttpBody.text(JSON.stringify(args), "application/json"),
        });
        const text = yield* res.text;
        if (res.status !== 200) return yield* Effect.fail(`${call}: ${text}`);
        return JSON.parse(text) as A;
      });
    const call = <A>(c: string, ...args: Array<unknown>) =>
      attempt<A>(c, ...args).pipe(
        Effect.tapError(() => sleep(200)),
        Effect.retry({ times: 40 }),
        Effect.mapError((e) => new Error(String(e))),
        Effect.orDie,
      );
    const world = call<World>("world");
    /** Polls `read` until `done` holds of it, or `ms` pass: its last value. */
    const until = <A, Rq>(
      read: Effect.Effect<A, never, Rq>,
      done: (a: A) => boolean,
      ms = 20_000,
    ) =>
      Effect.gen(function* () {
        const end = Date.now() + ms;
        let a = yield* read;
        while (!done(a) && Date.now() < end) {
          yield* sleep(100);
          a = yield* read;
        }
        return a;
      });
    return { call, world, until };
  });

const KEY = Effect.promise(() => Effect.runPromise(J.keyOf(requestOf("review"))));

test(
  "a release owed once the record is gone reads the key in the rows, after an eviction, and frees the lease",
  Effect.gen(function* () {
    const r = yield* runner("slots-key-release");
    const key = yield* KEY;
    // GitHub does not answer the start: the record goes, and its release answers nothing.
    yield* r.call("setWorld", { unknown: ["readPr", "release"] });
    expect(yield* r.call("start", requestOf("review"))).toEqual({
      _tag: "Refused",
      reason: "GitHubUnavailable",
    });
    expect(yield* r.call("job")).toBeNull();
    expect(yield* r.call("slotsKey")).toBe(key);
    expect((yield* r.world).leases).toEqual([`${key} 1`]);
    expect(yield* r.call("owed")).toContain("ReleaseLease");
    // Evicted: the object is made again over the same storage, and only its rows are left.
    const before = (yield* r.world).log.length;
    yield* Effect.exit(r.call("evict"));
    yield* r.call("setWorld", { unknown: [] });
    yield* r.call("warp", R.STOP_TICK_MS * 64, true);
    const owed = yield* r.until(r.call<Array<string>>("owed"), (o) => o.length === 0);
    expect(owed).toEqual([]);
    expect((yield* r.world).leases).toEqual([]);
    // Asked again by the object made anew, which holds no record: the key came from the rows.
    expect((yield* r.world).log.slice(before)).toContain("release 1");
    expect(yield* r.call("job")).toBeNull();
    expect(yield* r.call("slotsKey")).toBe(key);
  }),
  { timeout: 120_000 },
);

test(
  "a finished job's purge keeps the key, and the release it owes frees nothing more and owes nothing",
  Effect.gen(function* () {
    const r = yield* runner("slots-key-purge");
    const key = yield* KEY;
    const first = { attempt: 1, run: 1 };
    expect(yield* r.call("start", requestOf("review"))).toMatchObject({ _tag: "Accepted" });
    yield* r.call("spec", first);
    yield* r.call("done", first);
    yield* r.until(r.call<{ state: R.State } | null>("status"), (s) => s?.state === "Notifying");
    yield* r.call("ack", 1);
    const delivered = yield* r.until(
      r.call<{ state: R.State } | null>("status"),
      (s) => s?.state === "Delivered",
    );
    expect(delivered?.state).toBe("Delivered");
    expect((yield* r.world).leases).toEqual([]);
    yield* r.call("warp", R.PURGE_AFTER_MS, true);
    const gone = yield* r.until(r.call("job"), (j) => j === null);
    expect(gone).toBeNull();
    expect(yield* r.call("slotsKey")).toBe(key);
    const owed = yield* r.until(r.call<Array<string>>("owed"), (o) => o.length === 0);
    expect(owed).toEqual([]);
    expect((yield* r.world).leases).toEqual([]);
  }),
  { timeout: 120_000 },
);
