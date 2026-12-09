import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { Health } from "@mergeloop/api";
import { MergeLoopDevApi, type QueueStatus } from "@mergeloop/api/dev";
import { RoutesApi } from "@mergeloop/api/routes";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Schedule from "effect/Schedule";
import Stack from "../../../alchemy.run.ts";
import pkg from "../package.json" with { type: "json" };
import { TICK_AFTER_MS } from "../src/RepoQueue.ts";

// `dev: true` runs the stack in local workerd with emulated D1 and Durable Objects, keeping
// its state in a fresh directory per run (`dev-setup.ts`).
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

    const prod = yield* HttpApiClient.make(RoutesApi, { baseUrl: url });
    const health = yield* prod.system.health();
    expect(health).toEqual(new Health({ version: pkg.version, workspaces: 0 }));

    // The plan bound the dev stack's public URL, and the running Worker reads it: MCP's sign-in.
    const mcp = yield* HttpClient.post(`${url}/mcp`, {
      headers: { "content-type": "application/json" },
      body: HttpBody.text('{"jsonrpc":"2.0","id":1,"method":"ping"}', "application/json"),
    });
    expect(mcp.status).toBe(401);
    expect(mcp.headers["www-authenticate"]).toBe(
      'Bearer resource_metadata="http://localhost:8080/.well-known/oauth-protected-resource/mcp"',
    );

    // A route of the handlers answers from D1, its session view a fresh deployment's: setup is
    // needed, no one is signed in, no App exists. Nothing is signed in to see it.
    const session = yield* HttpClient.get(`${url}/api/session`);
    expect(session.status).toBe(200);
    expect(yield* session.text).toBe(
      '{"status":"needs_setup","setup_unlocked":false,"user":null,"app":null,"workspaces":[],"analytics":null,"pricing":null}',
    );
    const settings = yield* HttpClient.get(`${url}/api/w/1/settings`);
    expect(settings.status).toBe(401);
    expect(yield* settings.text).toBe("sign in first");
    const history = yield* HttpClient.get(`${url}/api/w/1/history?days=30`);
    expect([history.status, yield* history.text]).toEqual([401, "sign in first"]);
    // Billing is off: the dev stack sets none of Stripe's bindings.
    const stripe = yield* HttpClient.post(`${url}/webhooks/stripe`, {
      headers: { "stripe-signature": "t=1,v1=00" },
      body: HttpBody.text("{}", "application/json"),
    });
    expect([stripe.status, yield* stripe.text]).toEqual([404, "billing is off"]);

    // A dev stack serves the dev routes.
    const api = yield* HttpApiClient.make(MergeLoopDevApi, { baseUrl: url });
    const params = { installation: 1, owner: "acme", name: "widgets" };
    const woken = yield* api.dev.wake({ params });
    expect(woken.key).toBe("1/acme/widgets");
    expect(woken.ticks).toBe(0);
    expect(woken.alarm_at).toBe((woken.woke_at ?? 0) + TICK_AFTER_MS);

    // A wake's answer is one transaction's view: while the first alarm is pending (no tick
    // yet), it stands.
    const again = yield* api.dev.wake({ params });
    if (again.ticks === 0) expect(again.alarm_at).toBe(woken.alarm_at);

    const ticked = yield* api.dev.queue({ params }).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("250 millis"),
        until: (s: QueueStatus) => s.ticks > 0 && s.alarm_at === null,
        times: 40,
      }),
    );
    expect(ticked).toMatchObject({ key: "1/acme/widgets", alarm_at: null });
    expect(ticked.ticks).toBeGreaterThan(0);
    expect(ticked.woke_at).toBe(again.woke_at);

    const other = yield* api.dev.queue({ params: { ...params, installation: 2 } });
    expect(other).toMatchObject({ key: "2/acme/widgets", woke_at: null, ticks: 0 });

    // An owner holding `%2F` would alias another repo's actor: refused.
    const aliased = yield* HttpClient.get(
      `${url}/api/dev/installations/1/repos/acme%2Fwidgets/x/queue`,
    );
    expect(aliased.status).toBe(400);
  }),
  { timeout: 120_000 },
);

test(
  "the store passes its probe inside the queue's Durable Object",
  Effect.gen(function* () {
    const { url } = yield* stack;
    yield* Test.getWhenReady(`${url}/api/health`);
    const api = yield* HttpApiClient.make(MergeLoopDevApi, { baseUrl: url });
    // Twice: a run leaves nothing a second run would trip on.
    for (const run of [1, 2]) {
      const report = yield* api.dev.storeProbe();
      for (const c of report.checks) {
        console.log(`${run} ${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail.slice(0, 200)}`);
      }
      console.log(JSON.stringify(report.limits));
      expect(report.checks.filter((c) => !c.ok)).toEqual([]);
      expect(report.checks.length).toBeGreaterThan(25);
    }
  }),
  { timeout: 300_000 },
);
