import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import type * as J from "../../src/job.ts";
import type * as R from "../../src/runner.ts";
import type { World } from "./Runner.ts";
import Stack from "./stack.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
});
const stack = beforeAll(deploy(Stack), { timeout: 300_000 });
afterAll(destroy(Stack));

const request: J.Request = {
  requesterTag: "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  task: "review",
  // Changed: params added, as a review now requires (R3-F5).
  params: {
    answered: [],
    sent_back: [],
    since: null,
    reviewed: null,
    depth: "standard",
    max_turns: 100,
  },
  agent: true,
  publishMode: "move",
  trunk: "main",
  trunkSha: "7".repeat(40),
  base: null,
  upstream: null,
  update: "rebase",
  settings: {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "medium",
    verify: [],
    settingsUrl: null,
    onPlan: false,
  },
};

test(
  "a 5.5s container start must not cause an alarm spin loop in workerd",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const call = <A>(c: string, ...args: Array<unknown>) =>
      Effect.gen(function* () {
        const res = yield* HttpClient.post(`${url}/runner/spin-check/${c}`, {
          body: HttpBody.text(JSON.stringify(args), "application/json"),
        });
        const text = yield* res.text;
        if (res.status !== 200) return yield* Effect.die(new Error(`${c}: ${text}`));
        return JSON.parse(text) as A;
      });

    // Hold StartContainer for 5.5 real seconds (typical container cold start > retryAfter(0) = 5s).
    yield* call("setWorld", { hold: ["start"] });
    const startFiber = yield* Effect.forkChild(call("start", request));
    yield* Effect.promise(() => new Promise((r) => setTimeout(r, 5_500)));
    yield* call("setWorld", { hold: [] });
    yield* Fiber.join(startFiber);

    const job = yield* call<R.Job>("job");
    const w = yield* call<World>("world");
    const statusCalls = w.log.filter((l) => l.startsWith("status 1/1")).length;
    console.log(`spin-check: job.checks=${job.checks}, statusCalls=${statusCalls}`);
    // At most 1 alarm check should have been issued during a 5.5s start, not dozens/hundreds!
    expect(job.checks).toBeLessThanOrEqual(2);
  }),
  { timeout: 60_000 },
);
