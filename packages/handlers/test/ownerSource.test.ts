// Where the owner rule reads the installation, and how long its reads may take: one `Approval`,
// switched in one place; and every read within `RULE_DEADLINE_MS`.
import { describe, expect, it } from "@effect/vitest";
import { AuthConfig } from "@mergeloop/auth";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import {
  asTheApp,
  countWrites,
  decideWith,
  GitHubAccess,
  Limiter,
  OWNER_ONLY,
  OWNER_STEP,
  Owners,
  RULE_DEADLINE_MS,
} from "../src/index.ts";
import { githubAs, isOwnerRead } from "./ownerWalk.ts";
import {
  app,
  type Call,
  github,
  installationJson,
  req,
  type Scripted,
  session,
} from "./support.ts";

const COOKIE = "PLANTED0owner0source0session0g7";
const headers = { cookie: `mp_session=${COOKIE}`, origin: "http://localhost:8080" };
const remove = () => req("DELETE", "/api/w/1/settings/api-keys/openai", { headers });
const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];

/** The rule with the installation read as the App reads it: the other source. */
const fromTheApp = Layer.effect(
  Owners,
  Effect.gen(function* () {
    const access = yield* GitHubAccess;
    const limiter = yield* Limiter;
    const { publicUrl } = yield* AuthConfig;
    return Owners.with(access.http, decideWith(asTheApp(access)), countWrites(limiter, publicUrl));
  }),
);

describe("the installation's source, switched in one place", () => {
  for (const [role, status] of [
    ["admin", 200],
    ["member", 403],
  ] as const) {
    it.effect(`as the App reads it: an organization that approved, its ${role}`, () =>
      Effect.gen(function* () {
        const calls: Array<Call> = [];
        const a = app({
          owners: fromTheApp,
          github: (call) => {
            calls.push(call);
            if (call.path === "/app/installations/1") {
              return ok(installationJson(1, { members: "read" }));
            }
            if (call.path === "/user/memberships/orgs/o") {
              return ok({ state: "active", role, organization: { login: "o", id: 7001 } });
            }
            return github(call);
          },
        });
        yield* a.run(
          Effect.gen(function* () {
            yield* session(COOKIE);
            const answer = yield* a.fetch(remove());
            expect(answer.status).toBe(status);
            if (status === 403) expect(answer.text).toBe(OWNER_ONLY);
            // The App was asked; the caller's listing was not.
            expect(calls.filter((c) => c.path === "/app/installations/1").length).toBe(1);
            expect(calls.some((c) => c.path.startsWith("/user/installations?"))).toBe(false);
          }),
        );
      }),
    );
  }
});

describe("the rule's reads within RULE_DEADLINE_MS", () => {
  it.effect("pages each slower than nothing, together past 30 seconds: 502, nothing written", () =>
    Effect.gen(function* () {
      // Two pages of 20 seconds each: neither past a request's own limit, both past the rule's.
      const page = (n: number) =>
        n === 1
          ? ok({
              total_count: 150,
              installations: Array.from({ length: 100 }, (_, i) => installationJson(100 + i)),
            })
          : ok({ total_count: 150, installations: [installationJson(1, { members: "read" })] });
      // When the rule's first read began, on the test's clock.
      let firstRead: number | undefined;
      const a = app({
        before: (_, url) =>
          url.includes("/user/installations?")
            ? Effect.flatMap(Clock.currentTimeMillis, (now) => {
                firstRead ??= now;
                return Effect.sleep("20 seconds");
              })
            : Effect.void,
        github: (call) => {
          const m = /^\/user\/installations\?per_page=100&page=(\d+)$/.exec(call.path);
          return m === null ? githubAs("owner")(call) : page(Number(m[1]));
        },
      });
      yield* a.run(
        Effect.gen(function* () {
          yield* session(COOKIE);
          const fiber = yield* Effect.forkChild(a.fetch(remove()));
          // The request runs in real time, the rule's deadline on the test's clock. So the clock
          // moves only twice, and how long the request takes to be scheduled decides nothing.
          const real = (ms: number) =>
            Effect.promise(() => new Promise<void>((r) => setTimeout(r, ms)));
          for (let i = 0; i < 5_000 && firstRead === undefined; i++) yield* real(1);
          const began = firstRead;
          if (began === undefined) throw new Error("the rule never read the installations");
          // A millisecond short of the deadline, with time to answer if it were going to: nothing.
          yield* TestClock.adjust(RULE_DEADLINE_MS - 1);
          yield* real(50);
          expect(fiber.pollUnsafe()).toBeUndefined();
          // At the deadline it answers, and the clock moves no further: so never at the pages' own
          // 40 seconds, which this clock does not reach.
          yield* TestClock.adjust(1);
          const answer = yield* Fiber.join(fiber);
          expect((yield* Clock.currentTimeMillis) - began).toBe(RULE_DEADLINE_MS);
          expect([answer.status, answer.text]).toEqual([
            502,
            `GitHub failed while MergeLoop ${OWNER_STEP}.`,
          ]);
          // Within the deadline, the same pages answer: the rule's own answer.
          const quick = app({
            github: (call) => {
              const m = /^\/user\/installations\?per_page=100&page=(\d+)$/.exec(call.path);
              return m === null ? githubAs("owner")(call) : page(Number(m[1]));
            },
          });
          yield* quick.run(
            Effect.gen(function* () {
              yield* session(COOKIE);
              const done = yield* quick.fetch(remove());
              expect(done.status).toBe(200);
              expect(quick.calls.filter(isOwnerRead).length).toBe(3);
            }),
          );
        }),
      );
    }),
  );
});
