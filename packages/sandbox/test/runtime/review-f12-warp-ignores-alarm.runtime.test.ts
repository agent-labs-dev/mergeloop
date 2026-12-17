import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import type * as J from "../../src/job.ts";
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
  "warp(ms, true) does not fire the alarm when the runner's scheduled alarm is not yet due",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const call = <A>(c: string, ...args: Array<unknown>) =>
      Effect.gen(function* () {
        const res = yield* HttpClient.post(`${url}/runner/warp-alarm-check/${c}`, {
          body: HttpBody.text(JSON.stringify(args), "application/json"),
        });
        const text = yield* res.text;
        if (res.status !== 200) return yield* Effect.die(new Error(`${c}: ${text}`));
        return JSON.parse(text) as A;
      });
    yield* call("start", request);
    yield* call("spec", { attempt: 1, run: 1 });
    // Next scheduled alarm is TICK_MS (30,000 ms) away; warping by 1 ms must not fire it.
    yield* call("warp", 1, true);
    yield* Effect.promise(() => new Promise((r) => setTimeout(r, 500)));
    const w = yield* call<World>("world");
    expect(w.log.filter((l) => l === "status 1/1")).toEqual([]);
  }),
);
