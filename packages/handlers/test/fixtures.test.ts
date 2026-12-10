// The walks can fail: for each group, a port that does nothing and one that ignores the caller,
// and three that store a model key subtly wrong, each in place of the group's real port; the
// caller walk names what each breaks.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { GROUPS } from "../src/index.ts";
import {
  doEverything,
  doNothing,
  writesBeforeTheCallerCheck,
  writesBeforeTheProviderCheck,
  writesToTheBodysWorkspace,
} from "./fixtures/ports.ts";
import { ROUTES } from "./routes.ts";
import { breaches, walk } from "./walk.ts";

const endpointsOf = (g: (typeof GROUPS)[number]) =>
  ROUTES.filter((r) => r.group === g).map((r) => r.endpoint);

describe.each(GROUPS)("the caller walk, with %s's port swapped", (group) => {
  it.effect("rejects a port that does nothing", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ [group]: doNothing(group, endpointsOf(group)) }));
      expect(found.length).toBeGreaterThan(0);
      // Only the swapped group breaks: the walk tells the groups apart.
      expect(found.filter((b) => !b.startsWith(`${group}.`))).toEqual([]);
    }),
  );

  it.effect("rejects a port that ignores the caller", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ [group]: doEverything(group) }));
      expect(found.length).toBeGreaterThan(0);
      expect(found.filter((b) => !b.startsWith(`${group}.`))).toEqual([]);
    }),
  );
});

describe("the caller walk, with a model key stored subtly wrong", () => {
  it.effect.each([
    ["in the workspace the body names", writesToTheBodysWorkspace, "changed the other workspace's"],
    ["before the caller is checked", writesBeforeTheCallerCheck, "yet changed secrets"],
    ["before the provider takes it", writesBeforeTheProviderCheck, "yet changed secrets"],
  ] as const)("rejects a port that stores it %s", ([, port, why]) =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: port }));
      expect(found.some((b) => b.startsWith("settings.setApiKey") && b.includes(why))).toBe(true);
      expect(found.filter((b) => !b.startsWith("settings.setApiKey"))).toEqual([]);
    }),
  );
});
