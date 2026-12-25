// The owner rule, walked: every route of `WRITES` as every kind of caller the rule tells apart
// (`ownerWalk.ts`), the workspace's reads as the kinds it refuses, and the callers who cannot see
// the workspace as they were.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { WRITES } from "../src/index.ts";
import {
  isOwnerRead,
  OWNER_KINDS,
  OWNER_ROUTES,
  type OwnerKind,
  ownerBreaches,
  ownerStep,
  READ_ROUTES,
  sameAnswer,
} from "./ownerWalk.ts";

const LONG = { timeout: 600_000 };

describe("the owner rule, walked", () => {
  it("walks every route of WRITES", () => {
    expect(OWNER_ROUTES.map((r) => `${r.group}.${r.endpoint}`).sort()).toEqual(
      Object.keys(WRITES).sort(),
    );
  });

  for (const route of OWNER_ROUTES) {
    it.effect(
      `${route.group}.${route.endpoint}: as each kind, as the rule says`,
      () =>
        Effect.gen(function* () {
          const baseline = yield* ownerStep(route, undefined);
          const found: Array<string> = [];
          for (const kind of OWNER_KINDS) {
            const step = yield* ownerStep(route, kind);
            found.push(...ownerBreaches(step, baseline).map((b) => `${kind}: ${b}`));
          }
          expect(found).toEqual([]);
        }),
      LONG,
    );
  }

  // Reads stay open to every member, and ask GitHub nothing new.
  const REFUSED_KINDS: ReadonlyArray<OwnerKind> = ["member", "forbidden", "installationDown"];
  for (const route of READ_ROUTES) {
    it.effect(
      `${route.group}.${route.endpoint}: read as before, whoever owns the workspace`,
      () =>
        Effect.gen(function* () {
          const baseline = yield* ownerStep(route, undefined);
          for (const kind of REFUSED_KINDS) {
            const step = yield* ownerStep(route, kind);
            expect([kind, sameAnswer(step.answer, baseline.answer)]).toEqual([kind, undefined]);
            expect(step.github.filter(isOwnerRead)).toEqual([]);
          }
        }),
      LONG,
    );
  }

  // Who cannot see workspace 1 gets what they got under the rule before, every header and cookie
  // too, and GitHub hears what it heard: no question of the rule's.
  for (const route of OWNER_ROUTES) {
    it.effect(
      `${route.group}.${route.endpoint}: one who cannot see the workspace, as before`,
      () =>
        Effect.gen(function* () {
          for (const as of ["none", "setup", "other", "token"] as const) {
            const baseline = yield* ownerStep(route, undefined, {}, as);
            for (const kind of [
              "member",
              "owner",
              "pastTheBound",
              "limiterDown",
              "noToken",
              "tooMany",
            ] as const) {
              const step = yield* ownerStep(route, kind, {}, as);
              expect([as, kind, sameAnswer(step.answer, baseline.answer)]).toEqual([
                as,
                kind,
                undefined,
              ]);
              expect(step.github.map((c) => `${c.method} ${c.path}`)).toEqual(
                baseline.github.map((c) => `${c.method} ${c.path}`),
              );
            }
          }
        }),
      LONG,
    );
  }
});
