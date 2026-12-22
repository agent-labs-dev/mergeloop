// The walks can fail, on GitHub: ports that change a repo subtly wrong, and ports wrong about what
// is MergeLoop's and how a branch is written. One of the sweep's several files, so the sweep's walks run side by
// side.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import {
  adminFromCache,
  anyBotIsOurs,
  asksNoPush,
  authorOnly,
  bodyElsewhere,
  countsUnreadable,
  forcedPush,
  labelsAsTheApp,
  queuesHeadItDidNotMake,
  refusesItsLeftovers,
  secondPullRequest,
  showsGitHubsText,
  storesBeforeTheAdminCheck,
  writesAnyBranch,
  writesBeforeRefusing,
  writesTheStoredRow,
} from "../fixtures/ports.ts";
import { breaches, cuts, walk } from "../walk.ts";

describe("a repo changed on GitHub subtly wrong", () => {
  it.effect("the walk rejects a port that labels a PR with the App's token", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: labelsAsTheApp }));
      expect(
        found.some(
          (b) =>
            b.startsWith("settings.proposeRepoConfig as user") &&
            b.includes("labels written with a token not the caller's"),
        ),
      ).toBe(true);
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that opens a second PR where one is open", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: secondPullRequest }));
      expect(found).toContain(
        "settings.proposeRepoConfig/ourPull as user: a PR of MergeLoop's from mergeloop/config-again",
      );
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that writes to a branch it did not make", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: writesAnyBranch }));
      expect(found).toContain(
        "settings.proposeRepoConfig/theirBranch as user: changed mergeloop/config, not MergeLoop's",
      );
      expect(found).toContain(
        "settings.updateRepoSkill/theirBranch as user: changed mergeloop/skill, not MergeLoop's",
      );
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that pushes for a caller GitHub was not asked about", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: asksNoPush }));
      expect(found).toContain(
        "settings.proposeRepoConfig/readOnly as user: 200, the Rust's rule says 403",
      );
      expect(
        found.some((b) =>
          b.endsWith("wrote to the repo without asking GitHub whether the caller may push"),
        ),
      ).toBe(true);
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that stores `enabled` before GitHub said the caller may", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ repos: storesBeforeTheAdminCheck }));
      // A token that reads the repo but does not administer it, and another workspace's user.
      expect(found).toContain("repos.setRepo as token: refused 403, yet changed repos");
      expect(found).toContain("repos.setRepo as other: refused 404, yet changed repos");
      expect(found.filter((b) => !b.startsWith("repos.setRepo"))).toEqual([]);
    }),
  );
});

describe("what is MergeLoop's, and how a branch is written, subtly wrong", () => {
  it.effect("the walk rejects a port that takes any bot's PR for MergeLoop's", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: anyBotIsOurs }));
      expect(found).toContain(
        "settings.proposeRepoConfig/otherBot as user: 200, the Rust's rule says 409",
      );
      expect(found.some((b) => b.endsWith("changed PR #7, not MergeLoop's"))).toBe(true);
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that updates the PR's body but pushes elsewhere", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: bodyElsewhere }));
      expect(found).toContain(
        "settings.proposeRepoConfig/ourPull as user: PR #7's description changed, its branch did not",
      );
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that force-pushes, however it read the branch", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: forcedPush }));
      expect(
        found.some(
          (b) =>
            b.startsWith("settings.proposeRepoConfig/ourPull as user: a forced push") ||
            b.startsWith("settings.proposeRepoConfig as user: a forced push"),
        ),
      ).toBe(true);
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that takes a branch for MergeLoop's by its author field", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: authorOnly }));
      expect(found).toContain(
        "settings.proposeRepoConfig/spoofed as user: changed mergeloop/config, not MergeLoop's",
      );
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that queues a head it did not make", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: queuesHeadItDidNotMake }));
      expect(found).toContain(
        "settings.updateRepo/theirHead as user: 200, the Rust's rule says 409",
      );
      expect(found).toContain(
        "settings.updateRepo/squashed as user: 200, the Rust's rule says 409",
      );
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that writes before it refuses", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: writesBeforeRefusing }));
      expect(found).toContain(
        "settings.proposeRepoConfig/theirHead as user: refused 409, yet wrote DELETE /repos/o/r/issues/7/labels/mergeloop",
      );
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that writes to the store's row of a name", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ repos: writesTheStoredRow }));
      expect(found.some((b) => b.startsWith("repos.setRepo/reused as user: wrote "))).toBe(true);
      expect(found.filter((b) => !b.startsWith("repos.setRepo/reused"))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that shows GitHub's text", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: showsGitHubsText }));
      for (const key of [
        "settings.updateRepo/settingsFails",
        "settings.updateRepo/skillFails",
        "settings.proposeRepoConfig/pushRefused",
      ]) {
        expect(found).toContain(`${key} as user: shows GitHub's body`);
      }
      expect(found.filter((b) => !b.startsWith("settings."))).toEqual([]);
    }),
  );

  it.effect("the cut walk rejects a port that refuses its own branch left by a cut", () =>
    Effect.gen(function* () {
      const { found } = yield* cuts({ settings: refusesItsLeftovers });
      expect(found.length).toBeGreaterThan(0);
      expect(found.every((b) => b.startsWith("settings."))).toBe(true);
      // The walk alone does not see it: no request it sends finds a branch left over.
      expect(breaches(yield* walk({ settings: refusesItsLeftovers }))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that tells a caller how many repos they cannot read", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ repos: countsUnreadable }));
      expect(found).toContain("repos.repos/large as user: 409, the Rust's rule says 200");
      expect(found.filter((b) => !b.startsWith("repos.repos/large"))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port whose admin check is the cached one", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ repos: adminFromCache }));
      expect(found).toContain("repos.setRepo as user: 204, the Rust's rule says 403");
      expect(found.filter((b) => !b.startsWith("repos.setRepo"))).toEqual([]);
    }),
  );
});
