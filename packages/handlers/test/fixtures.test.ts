// The walks can fail: for each group, a port that does nothing and one that ignores the caller,
// each in place of the group's real port, and the caller walk names what each breaks.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { GROUPS } from "../src/index.ts";
import { doEverything, doNothing } from "./fixtures/ports.ts";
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
