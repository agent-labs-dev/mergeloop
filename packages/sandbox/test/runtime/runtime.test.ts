// What only the Workers runtime can show, shown in local workerd: the probe object (`Probe.ts`),
// built as the job runner's and the job slots' objects are, deployed by Alchemy with `dev: true`,
// as `apps/server/test/integ.test.ts` deploys the server. Each test uses an object of its own.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import type { Fired } from "./Probe.ts";
import Stack from "./stack.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
});
const stack = beforeAll(deploy(Stack), { timeout: 300_000 });
afterAll(destroy(Stack));

const sleep = (ms: number) => Effect.promise(() => new Promise((r) => setTimeout(r, ms)));

/** Calls `call` on the probe object `name` with `args`; what it answered. */
const probe = (name: string) =>
  Effect.gen(function* () {
    const { url } = yield* stack;
    return <A>(call: string, ...args: Array<unknown>) =>
      Effect.gen(function* () {
        const res = yield* HttpClient.post(`${url}/${name}/${call}`, {
          body: HttpBody.text(JSON.stringify(args), "application/json"),
        });
        const text = yield* res.text;
        if (res.status !== 200) return yield* Effect.die(new Error(`${call}: ${text}`));
        return JSON.parse(text) as A;
      });
  });

type Call = Effect.Success<ReturnType<typeof probe>>;

/** Polls `fired` until it holds `n` alarms or `ms` pass. */
const firedAfter = (call: Call, n: number, ms: number) =>
  Effect.gen(function* () {
    const until = Date.now() + ms;
    let fired = yield* call<ReadonlyArray<Fired>>("fired");
    while (fired.length < n && Date.now() < until) {
      yield* sleep(50);
      fired = yield* call<ReadonlyArray<Fired>>("fired");
    }
    return fired;
  });

test(
  "an alarm set inside a transaction commits and rolls back with its rows",
  Effect.gen(function* () {
    const call = yield* probe("transaction");
    yield* call("reset");
    const at = Date.now() + 3_600_000;
    expect(yield* call("alarmInTransaction", at, true)).toEqual({ alarm: null, row: null });
    expect(yield* call("alarmInTransaction", at, false)).toEqual({ alarm: at, row: "committed" });
    yield* call("reset");
  }),
);

test(
  "an alarm in the past fires at once, and one its handler sets at its own now fires again",
  Effect.gen(function* () {
    const call = yield* probe("same-millisecond");
    yield* call("reset");
    // A time of 0 or less is refused, a past one is not.
    expect((yield* Effect.exit(call("arm", 0, 0)))._tag).toBe("Failure");
    const { now } = yield* call<{ now: number }>("arm", Date.now() - 60_000, 0);
    const once = yield* firedAfter(call, 1, 5_000);
    expect(once.length).toBe(1);
    expect(once[0]?.at).toBeGreaterThanOrEqual(now);
    // The handler sets the alarm to the millisecond it runs at, twice: each fires.
    yield* call("reset");
    yield* call("arm", Date.now(), 2);
    const thrice = yield* firedAfter(call, 3, 5_000);
    expect(thrice.length).toBe(3);
    // And no more: a third time was not asked for.
    yield* sleep(500);
    expect((yield* call<ReadonlyArray<Fired>>("fired")).length).toBe(3);
    yield* call("reset");
  }),
);

test(
  "a transaction that awaits a timer holds every other call until it ends, and rolls back whole",
  Effect.gen(function* () {
    const call = yield* probe("awaiting");
    yield* call("reset");
    const slow = yield* Effect.forkChild(
      call<{ began: number; ended: number }>("slowTransaction", 400, false),
    );
    yield* sleep(100);
    const read = yield* call<{ value: string | null; at: number }>("read", "slow");
    const { ended } = yield* Fiber.join(slow);
    // Asked mid-transaction, the read was answered after it, with what it committed.
    expect(read.value).toBe("done");
    expect(read.at).toBeGreaterThanOrEqual(ended);
    yield* call("reset");
    yield* call("slowTransaction", 200, true);
    expect((yield* call<{ value: string | null }>("read", "slow")).value).toBe(null);
  }),
);

test(
  "an object is activated before it serves, and an eviction rebuilds it over the same storage",
  Effect.gen(function* () {
    const call = yield* probe("lifecycle");
    const first = yield* call<{ id: string; count: number }>("activation");
    yield* call("reset");
    yield* call("alarmInTransaction", Date.now() + 3_600_000, false);
    yield* Effect.exit(call("evict"));
    const second = yield* call<{ id: string; count: number }>("activation");
    expect(second.id).not.toBe(first.id);
    expect(second.count).toBe(first.count + 1);
    // Its rows and its alarm outlive the eviction.
    expect((yield* call<{ value: string | null }>("read", "row")).value).toBe("committed");
    // An alarm due while the object is evicted activates it, and fires.
    yield* call("arm", Date.now() + 300, 0);
    yield* Effect.exit(call("evict"));
    // Nothing calls it meanwhile: only the alarm can activate it.
    yield* sleep(1_500);
    expect((yield* call<ReadonlyArray<Fired>>("fired")).length).toBe(1);
    expect((yield* call<{ count: number }>("activation")).count).toBe(second.count + 1);
    yield* call("reset");
  }),
);

// What the job objects rely on besides: each a fact of the runtime, pinned so a change of it shows.
test(
  "inside the alarm handler no alarm is set, so the handler's own schedule is what is left",
  Effect.gen(function* () {
    const call = yield* probe("inside");
    yield* call("reset");
    yield* call("arm", Date.now() + 100, 0);
    const fired = yield* firedAfter(call, 1, 5_000);
    expect(fired.map((f) => f.alarmInside)).toEqual([null]);
    yield* call("reset");
  }),
);

test(
  "deleting the alarm in a transaction that fails leaves it set",
  Effect.gen(function* () {
    const call = yield* probe("delete-rollback");
    yield* call("reset");
    const at = Date.now() + 3_600_000;
    expect(yield* call("deleteInFailedTransaction", at)).toEqual({ alarm: at });
    yield* call("reset");
  }),
);

test(
  "an AUTOINCREMENT id is never taken again, though every row is deleted and the object evicted",
  Effect.gen(function* () {
    const call = yield* probe("autoincrement");
    const first = yield* call<{ id: number }>("autoincrement");
    yield* Effect.exit(call("evict"));
    const second = yield* call<{ id: number }>("autoincrement");
    expect(second.id).toBeGreaterThan(first.id);
  }),
);

test(
  "a write the object answered after is there once it is evicted",
  Effect.gen(function* () {
    const call = yield* probe("answered");
    yield* call("reset");
    const value = String(Date.now());
    yield* call("write", "answered", value);
    yield* Effect.exit(call("evict"));
    expect((yield* call<{ value: string | null }>("read", "answered")).value).toBe(value);
    yield* call("reset");
  }),
);
