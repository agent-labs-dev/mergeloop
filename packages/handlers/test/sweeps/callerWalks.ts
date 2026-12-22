// The walks can fail, by group: for each group, a port that does nothing and one that ignores the
// caller, each in place of the group's real port; the caller walk names what each breaks. The
// groups are walked in two files, a half each, so the sweep's walks run side by side.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { GROUPS } from "../../src/index.ts";
import { doEverything, doNothing } from "../fixtures/ports.ts";
import { ROUTES } from "../routes.ts";
import { breaches, walk } from "../walk.ts";

type Group = (typeof GROUPS)[number];

const HALF = Math.ceil(GROUPS.length / 2);
/** The groups' first half and their second: every group is in exactly one. */
export const FIRST: ReadonlyArray<Group> = GROUPS.slice(0, HALF);
export const SECOND: ReadonlyArray<Group> = GROUPS.slice(HALF);

const endpointsOf = (g: Group) => ROUTES.filter((r) => r.group === g).map((r) => r.endpoint);

/** The caller walk over each of `groups`, its port swapped for a wrong one. */
export const callerWalks = (groups: ReadonlyArray<Group>) =>
  describe.each(groups)("the caller walk, with %s's port swapped", (group) => {
    it.effect("rejects a port that does nothing", () =>
      Effect.gen(function* () {
        const found = breaches(yield* walk({ [group]: doNothing(group, endpointsOf(group)) }));
        expect(found.length).toBeGreaterThan(0);
        // Only the swapped group breaks: the walk tells the groups apart.
        expect(found.filter((b) => !b.startsWith(`${group}.`))).toEqual([]);
      }),
    );

    // Neither webhook reads a caller or a browser, nor does the changelog, which is public: there
    // is no caller to ignore.
    it.effect.skipIf(group === "webhooks" || group === "changelog")(
      "rejects a port that ignores the caller",
      () =>
        Effect.gen(function* () {
          const found = breaches(yield* walk({ [group]: doEverything(group) }));
          expect(found.length).toBeGreaterThan(0);
          expect(found.filter((b) => !b.startsWith(`${group}.`))).toEqual([]);
        }),
    );
  });
