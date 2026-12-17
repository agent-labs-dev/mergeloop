import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { Health } from "@mergeloop/api";
import type { QueueStatus } from "@mergeloop/api/dev";
import { RoutesApi } from "@mergeloop/api/routes";
import { sign } from "@mergeloop/webhooks";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import Stack from "../../../alchemy.run.ts";
import pkg from "../package.json" with { type: "json" };
import { ServerDevApi } from "../src/DevApi.ts";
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

    // A dev stack serves the dev routes, by repository id: an object this case alone uses.
    const api = yield* HttpApiClient.make(ServerDevApi, { baseUrl: url });
    const params = { repo_id: 4101 };
    const woken = yield* api.dev.wake({ params });
    expect(woken.key).toBe("repo:4101");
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
    expect(ticked).toMatchObject({ key: "repo:4101", alarm_at: null });
    expect(ticked.ticks).toBeGreaterThan(0);
    expect(ticked.woke_at).toBe(again.woke_at);

    const other = yield* api.dev.queue({ params: { repo_id: 4102 } });
    expect(other).toMatchObject({ key: "repo:4102", woke_at: null, ticks: 0 });

    // No repository has id 0, or a name: refused, no object addressed.
    for (const id of ["0", "acme", "1.5"]) {
      expect((yield* HttpClient.get(`${url}/api/dev/repos/${id}/queue`)).status).toBe(400);
    }
  }),
  { timeout: 120_000 },
);

// This stack binds no test's fakes (`MERGELOOP_DEV_SEAMS`): its objects refuse every call of the
// dev driver, as a deployment's would, dev routes or not.
test(
  "an object with no test's fakes refuses the dev driver",
  Effect.gen(function* () {
    const { url } = yield* stack;
    yield* Test.getWhenReady(`${url}/api/health`);
    const post = (path: string, body?: unknown) =>
      HttpClient.post(`${url}/api/dev/repos/4103/${path}`, {
        headers: { "content-type": "application/json" },
        body: HttpBody.text(JSON.stringify(body ?? {}), "application/json"),
      });
    for (const [path, body] of [
      ["alarm", undefined],
      ["advance", { ms: 1000 }],
      ["set", { queue: "off", sandbox: "none" }],
      ["job-finished", { id: "j", result: null }],
    ] as const) {
      expect([path, (yield* post(path, body)).status]).toEqual([path, 503]);
    }
  }),
  { timeout: 120_000 },
);

test(
  "the store passes its probe inside the queue's Durable Object",
  Effect.gen(function* () {
    const { url } = yield* stack;
    yield* Test.getWhenReady(`${url}/api/health`);
    const api = yield* HttpApiClient.make(ServerDevApi, { baseUrl: url });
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

test(
  "a signed delivery leaves its change mark in its repository's object",
  Effect.gen(function* () {
    const { url } = yield* stack;
    yield* Test.getWhenReady(`${url}/api/health`);
    const api = yield* HttpApiClient.make(ServerDevApi, { baseUrl: url });
    const post = (body: Uint8Array, signature: string, delivery: string) =>
      HttpClient.post(`${url}/webhooks/github`, {
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-github-delivery": delivery,
          "x-hub-signature-256": signature,
        },
        body: HttpBody.uint8Array(body, "application/json"),
      });
    const body = new TextEncoder().encode(
      JSON.stringify({
        ref: "refs/heads/main",
        installation: { id: 7 },
        repository: { id: 4242, full_name: "acme/widgets", default_branch: "main" },
      }),
    );

    // No webhook secret yet: webhooks are off.
    const off = yield* post(body, yield* sign(Redacted.make("hush"), body), "d-0");
    expect(off.status).toBe(404);

    // This case's App, taken away however the case ends: no other case sees it.
    yield* api.dev.webhookSecret({ payload: { secret: "hush" } });
    yield* Effect.addFinalizer(() =>
      Effect.ignore(api.dev.webhookSecret({ payload: { secret: null } })),
    );
    const forged = yield* post(body, yield* sign(Redacted.make("guess"), body), "d-1");
    expect(forged.status).toBe(401);

    // To the default branch: it marks the branch and the repo, and asks for the repository again,
    // so the drain after it runs in `waitUntil` (and, the dev App's key being no key, logs that
    // it could not start).
    const heard = yield* post(body, yield* sign(Redacted.make("hush"), body), "d-2");
    expect(heard.status).toBe(204);
    const door = (yield* api.dev.door({ params: { repo_id: 4242 } })) as {
      repoId: string;
      installation: string;
      marks: { repo: number; values: ReadonlyArray<readonly [string, number]> };
    };
    expect(door.repoId).toBe("4242");
    expect(door.installation).toBe("7");
    expect(door.marks.repo).toBe(1);
    expect(door.marks.values).toEqual([["ref:main", 1]]);

    // The same delivery again: applied once.
    const again = yield* post(body, yield* sign(Redacted.make("hush"), body), "d-2");
    expect(again.status).toBe(204);
    const after = (yield* api.dev.door({ params: { repo_id: 4242 } })) as typeof door;
    expect(after.marks).toEqual(door.marks);
  }).pipe(Effect.scoped),
  { timeout: 120_000 },
);
