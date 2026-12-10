// The walks can fail: for each group, a port that does nothing and one that ignores the caller,
// and three that store a model key subtly wrong, each in place of the group's real port; the
// caller walk names what each breaks.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { GROUPS } from "../src/index.ts";
import {
  cursorDropsItsFilters,
  doEverything,
  doNothing,
  pageWithoutCursor,
  readsAllTenants,
  statsOverTheWrongWindow,
  writesBeforeTheCallerCheck,
  writesBeforeTheProviderCheck,
  writesToTheBodysWorkspace,
} from "./fixtures/ports.ts";
import { compare, verdicts } from "./fixtures/stats/compare.ts";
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

  // Neither webhook reads a caller or a browser: there is no caller to ignore.
  it.effect.skipIf(group === "webhooks")("rejects a port that ignores the caller", () =>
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

describe("history read subtly wrong", () => {
  it.effect("the walk rejects a port that reads every tenant's rows", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ queue: readsAllTenants }));
      // Workspace 2's history of the repo that moved: its marks in workspace 1's answers.
      expect(found.some((b) => b.startsWith("queue.history as user: holds planted0ws2"))).toBe(
        true,
      );
      expect(found.filter((b) => !b.startsWith("queue."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port whose cursor drops its filters", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ queue: cursorDropsItsFilters }));
      for (const f of ["outcome", "author"]) {
        expect(found).toContain(`queue.history/cursor+${f} as user: a row the filter would drop`);
      }
      expect(found).toContain("queue.history/cursor+repo as user: another repo's exits");
      expect(found.filter((b) => !b.startsWith("queue.history/cursor+"))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that answers a page without its cursor", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ queue: pageWithoutCursor }));
      expect(found).toContain("queue.history as user: next null, not the page's last id");
      expect(found.filter((b) => !b.startsWith("queue.history"))).toEqual([]);
    }),
  );

  it.effect("the comparison with the Rust rejects statistics over the wrong window", () =>
    Effect.gen(function* () {
      const wrong = verdicts(yield* compare({ queue: statsOverTheWrongWindow }));
      const paths = new Set(wrong.map((d) => d.path.replace(/\/\d+/g, "/#")));
      // Counts move, not just a sum's last digit.
      expect(paths.has("/current/#/merged")).toBe(true);
      expect(paths.has("/developers/#/merged") || paths.has("/developers/#/author")).toBe(true);
      // The walk alone does not see it: every status and shape is right.
      expect(breaches(yield* walk({ queue: statsOverTheWrongWindow }))).toEqual([]);
    }),
  );
});
