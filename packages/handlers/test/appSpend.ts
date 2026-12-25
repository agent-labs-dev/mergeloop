// What the App's credential spends, as `appBudget.test.ts` counts it; and its walk of a caller who
// repeats a call, over each route in the sweeps (`sweeps/appBudget.test.ts`), over a sample here.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { POLICIES } from "../src/index.ts";
import { keyOf, type Route } from "./routes.ts";
import { type Answer, type AppOptions, app, type Call, github } from "./support.ts";
import { httpRequest, passingTime, seed, seedStripe, signInAs } from "./walk.ts";

/** A request with the App's JWT: the App asking as itself. */
export const isJwt = (c: Call) => c.token.startsWith("eyJ");
/** A request with an installation's token. */
export const isInstallation = (c: Call) => c.token.startsWith("ghs_");
/** Either: the App's credential spent. */
export const isApp = (c: Call) => isJwt(c) || isInstallation(c);
export const isMint = (c: Call) => /^\/app\/installations\/\d+\/access_tokens$/.test(c.path);
export const isLookup = (c: Call) =>
  isJwt(c) && /^\/repos\/[^/]+\/[^/]+\/installation$/.test(c.path);

/** The fixed windows a span of the clock touches, as the limiter counts them. */
export const windows = (from: number, to: number, periodSecs: number) =>
  Math.floor(to / (periodSecs * 1000)) - Math.floor(from / (periodSecs * 1000)) + 1;

/** A token that reads `p/q`, a repo MergeLoop is not on; GitHub otherwise as the walk's. */
export const strangerGitHub = (call: Call) => {
  // `p/q`, and `p/q1`, `p/q2`…: repos anyone reads, which the App is not on.
  const q = /^\/repos\/p\/q(\d*)(\/installation)?$/.exec(call.path);
  if (q !== null && q[2] !== undefined) return [404, "", "{}"] as const;
  if (q !== null) {
    return [
      200,
      "",
      JSON.stringify({
        id: 900 + Number(q[1] === "" ? 0 : q[1]),
        full_name: `p/q${q[1]}`,
        private: false,
        permissions: { pull: true, push: false, admin: false },
      }),
    ] as const;
  }
  return github(call);
};

/**
 * `request` sent `times`, each answer with the calls to GitHub it made. `tick`: the clock passing
 * as each waits (`passingTime`), for a walk of routes that wait on it; else it stands still, so
 * every request falls in one window.
 */
export const repeat = (
  a: ReturnType<typeof app>,
  times: number,
  request: () => Request,
  tick = false,
): Effect.Effect<Array<{ answer: Answer; calls: Array<Call> }>, unknown, never> =>
  Effect.gen(function* () {
    const out: Array<{ answer: Answer; calls: Array<Call> }> = [];
    for (let i = 0; i < times; i++) {
      const from = a.calls.length;
      const answer = yield* tick ? passingTime(a.fetch(request())) : a.fetch(request());
      out.push({ answer, calls: a.calls.slice(from) });
    }
    return out;
    // biome-ignore lint/suspicious/noExplicitAny: the world's services.
  }) as any;

/** Each of `routes`, as each caller with a credential, sent past every allowance. */
export const repeatsPastTheAllowance = (routes: ReadonlyArray<Route>) =>
  describe("a caller who repeats a call", () => {
    // Every route, as each caller with a credential, sent past every allowance: what the App's
    // credential spent stays within the allowance of each window the run spanned.
    const REPEATS = POLICIES.app.limit + POLICIES.lookups.limit + 5;
    for (const route of routes) {
      it.effect(
        `${keyOf(route)}: the App's credential within its allowance, a token minted once`,
        () =>
          Effect.gen(function* () {
            const out: Array<string> = [];
            for (const kind of ["user", "other", "token"] as const) {
              const options: AppOptions = route.github?.seed ? { seed: route.github.seed } : {};
              const a = app(options);
              yield* a.run(
                Effect.gen(function* () {
                  const request = yield* seed;
                  yield* signInAs(route);
                  a.repo.fault = route.github?.fault;
                  seedStripe(a.stripe);
                  const start = yield* Clock.currentTimeMillis;
                  const from = a.calls.length;
                  const steps = yield* repeat(
                    a,
                    REPEATS,
                    () => httpRequest(route, kind, request),
                    true,
                  );
                  const end = yield* Clock.currentTimeMillis;
                  const calls = a.calls.slice(from);
                  // Each call that asks the App takes one of `app` or of `lookups` first: no more
                  // calls can reach it than both allow in each window the run spanned.
                  const touched = steps.filter((s) => s.calls.some(isApp)).length;
                  const allowed = POLICIES.app.limit + POLICIES.lookups.limit;
                  const bound = allowed * windows(start, end, POLICIES.app.periodSecs);
                  if (touched > bound) {
                    out.push(
                      `as ${kind}: ${touched} of ${REPEATS} calls used the App, past ${bound}`,
                    );
                  }
                  const mints = calls.filter(isMint).map((c) => c.path);
                  if (mints.length > new Set(mints).size) {
                    out.push(`as ${kind}: minted ${mints.length} tokens: ${[...new Set(mints)]}`);
                  }
                }),
              );
            }
            expect(out).toEqual([]);
          }),
        120_000,
      );
    }
  });
