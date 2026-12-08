import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { Health, MergeLoopApi, type QueueStatus } from "@mergeloop/api";
import * as Effect from "effect/Effect";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Schedule from "effect/Schedule";
import Stack from "../../../alchemy.run.ts";
import pkg from "../package.json" with { type: "json" };
import { TICK_AFTER_MS } from "../src/RepoQueue.ts";

// `dev: true` runs the stack in local workerd with emulated D1 and Durable Objects.
const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
});

const stack = beforeAll(deploy(Stack), { timeout: 300_000 });
afterAll(destroy(Stack));

test(
  "health reads D1, wake arms the repo's alarm, and the alarm ticks",
  Effect.gen(function* () {
    const { url } = yield* stack;
    expect(url).toMatch(/^http:\/\/(localhost|127\.0\.0\.1)/);

    const ready = yield* Test.getWhenReady(`${url}/api/health`);
    expect(ready.status).toBe(200);

    const api = yield* HttpApiClient.make(MergeLoopApi, { baseUrl: url });
    const health = yield* api.system.health();
    expect(health).toEqual(new Health({ version: pkg.version, workspaces: 0 }));

    const params = { installation: 1, owner: "acme", name: "widgets" };
    const woken = yield* api.dev.wake({ params });
    expect(woken.key).toBe("1/acme/widgets");
    expect(woken.ticks).toBe(0);
    expect(woken.alarm_at).toBe((woken.woke_at ?? 0) + TICK_AFTER_MS);

    const ticked = yield* api.dev.queue({ params }).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("250 millis"),
        until: (s: QueueStatus) => s.ticks > 0,
        times: 40,
      }),
    );
    expect(ticked).toMatchObject({ key: "1/acme/widgets", ticks: 1, alarm_at: null });
    expect(ticked.woke_at).toBe(woken.woke_at);

    const other = yield* api.dev.queue({ params: { ...params, installation: 2 } });
    expect(other).toMatchObject({ key: "2/acme/widgets", woke_at: null, ticks: 0 });
  }),
  { timeout: 120_000 },
);
