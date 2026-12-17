// The walks can fail: for each group, a port that does nothing and one that ignores the caller,
// and three that store a model key subtly wrong, each in place of the group's real port; the
// caller walk names what each breaks.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { GROUPS } from "../../src/index.ts";
import {
  adminFromCache,
  anyBotIsOurs,
  asksNoPush,
  authorOnly,
  bodyElsewhere,
  countsUnreadable,
  cursorDropsItsFilters,
  doEverything,
  doNothing,
  downIsInvalid,
  forcedPush,
  forgetsOnRefusal,
  holdsTheWholePoll,
  labelsAsTheApp,
  looksOnce,
  noSlowerOn429,
  pageWithoutCursor,
  passesTheProviderBody,
  queuesHeadItDidNotMake,
  readsAllTenants,
  refusesItsLeftovers,
  secondPullRequest,
  showsGitHubsText,
  signsInWhateverIsThere,
  statsOverTheWrongWindow,
  storesBeforeTheAdminCheck,
  storesLoginTwice,
  writesAnyBranch,
  writesBeforeRefusing,
  writesBeforeTheCallerCheck,
  writesBeforeTheProviderCheck,
  writesTheStoredRow,
  writesToTheBodysWorkspace,
} from "../fixtures/ports.ts";
import { compare, verdicts } from "../fixtures/stats/compare.ts";
import {
  createsWithoutKey,
  createsWithoutKeyOnALaggingList,
  fiveHundredIsNo,
  parsesBeforeVerifying,
  storesThePayload,
} from "../fixtures/stripePorts.ts";
import { ROUTES } from "../routes.ts";
import { signInTests } from "../signIn.ts";
import { breaches, cuts, providerCuts, walk, walkIn } from "../walk.ts";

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

  // Neither webhook reads a caller or a browser, nor does the changelog, which is public: there is
  // no caller to ignore.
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

describe("a model provider called subtly wrong", () => {
  it.effect("the walk rejects a port that stores the key before the provider took it", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: writesBeforeTheProviderCheck }));
      for (const v of ["refused", "echoed", "down", "limited", "timeout", "redirect"]) {
        expect(found).toContain(
          `settings.setApiKey/${v} as user: refused ${v === "refused" || v === "echoed" ? 422 : 502}, yet changed secrets`,
        );
      }
    }),
  );

  it.effect("the walk rejects a port that passes the provider's error body on", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: passesTheProviderBody }));
      expect(
        found.some((b) => b.startsWith("settings.setApiKey/echoed as user: shows a secret")),
      ).toBe(true);
      expect(
        found.some((b) => b.startsWith("settings.setApiKey/down as user: shows a secret")),
      ).toBe(true);
      expect(found.filter((b) => !b.startsWith("settings.setApiKey/"))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a port that takes a provider down for a key refused", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ settings: downIsInvalid }));
      for (const v of ["down", "limited", "timeout", "redirect"]) {
        expect(found).toContain(`settings.setApiKey/${v} as user: 422, the Rust's rule says 502`);
      }
      expect(found.filter((b) => !b.startsWith("settings.setApiKey/"))).toEqual([]);
    }),
  );

  it.effect("the cut walk rejects a port that stores a finished sign-in's login twice", () =>
    Effect.gen(function* () {
      const { found } = yield* providerCuts({ settings: storesLoginTwice });
      expect(
        found.some(
          (b) => b.startsWith("settings.pollChatgptLogin/done") && b.endsWith("written 2 times"),
        ),
      ).toBe(true);
    }),
  );

  it.effect("the walks reject the settings port that does nothing, and the one that does all", () =>
    Effect.gen(function* () {
      const endpoints = ROUTES.filter((r) => r.group === "settings").map((r) => r.endpoint);
      for (const port of [doNothing("settings", endpoints), doEverything("settings")]) {
        const found = breaches(yield* walk({ settings: port }));
        for (const e of ["setApiKey", "startChatgptLogin", "pollChatgptLogin"]) {
          expect(found.some((b) => b.startsWith(`settings.${e}`))).toBe(true);
        }
      }
      const { found } = yield* providerCuts({ settings: doNothing("settings", endpoints) });
      expect(found.length).toBeGreaterThan(0);
    }),
  );
});

describe("the sign-in run subtly wrong: each fails the tests that name its rule", () => {
  describe("a refusal removes the sign-in it read", () =>
    signInTests({
      ports: { settings: forgetsOnRefusal },
      fails: [
        "another tab refused the spent code before this tab wrote: this tab's login is stored",
        "OpenAI said no: 422, the sign-in kept but not shown, and the next poll asks nothing",
      ],
    }));
  describe("a write that finds the sign-in changed gives up", () =>
    signInTests({
      ports: { settings: looksOnce },
      fails: [
        "another tab refused the spent code before this tab wrote: this tab's login is stored",
        "the sign-in re-sealed during the exchange, as a key rotation does: the login is stored",
      ],
    }));
  describe("a 429 asks nothing more of the client", () =>
    signInTests({
      ports: { settings: noSlowerOn429 },
      fails: ["the answer's interval is longer than the one given; the stored one is not"],
    }));
  describe("the login written, and the sign-in removed, whatever is there", () =>
    signInTests({
      ports: { settings: signsInWhateverIsThere },
      fails: [
        "the code exchanged while another tab signed out: the workspace stays signed out",
        "the code exchanged while another tab started again: neither stored over",
        "another sign-in started during the exchange, of another device: not written over",
        // Its refusal's write in place of the sign-in removes it, and a new one started since.
        "denied, while another tab started a sign-in: the new one is kept",
        "OpenAI said no: 422, the sign-in kept but not shown, and the next poll asks nothing",
        "the poll's login written after its second delete: no login, no sign-in",
      ],
    }));
  describe("a client gone stops nothing of the poll", () =>
    signInTests({
      ports: { settings: holdsTheWholePoll },
      fails: ["gone while OpenAI has yet to answer whether the code was entered: stops at once"],
    }));
});

describe("billing subtly wrong", () => {
  it.effect("the walk rejects a webhook that reads its body before its signature", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ webhooks: parsesBeforeVerifying }));
      expect(found).toContain("webhooks.stripe/unsigned as user: 400, the Rust's rule says 401");
      expect(found.filter((b) => !b.startsWith("webhooks.stripe/unsigned"))).toEqual([]);
    }),
  );

  it.effect("the walk rejects a webhook that stores the event's payload", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ webhooks: storesThePayload }));
      expect(found.some((b) => b.startsWith("webhooks.stripe as user: stored"))).toBe(true);
      expect(found.filter((b) => !b.startsWith("webhooks.stripe"))).toEqual([]);
    }),
  );

  it.effect("a create sent again with no key that holds still leaves one session open", () =>
    Effect.gen(function* () {
      // The read after each make expires the newer: the key spares a session, not a payment.
      const { steps } = yield* walkIn({ stripeWith: createsWithoutKey });
      expect(breaches(steps)).toEqual([]);
    }),
  );

  it.effect("the walk rejects a create sent again with no key, on a list that lags it", () =>
    Effect.gen(function* () {
      const { steps } = yield* walkIn({ stripeWith: createsWithoutKeyOnALaggingList });
      const found = breaches(steps);
      expect(found).toContain(
        "billing.checkout/lostReply as user: 2 checkout sessions open, not 1",
      );
      expect(found.filter((b) => !b.startsWith("billing.checkout"))).toEqual([]);
    }),
  );

  it.effect("the walk rejects Stripe failing taken for Stripe saying no", () =>
    Effect.gen(function* () {
      const { steps } = yield* walkIn({ stripeWith: fiveHundredIsNo });
      const found = breaches(steps);
      expect(found).toContain("billing.checkout/blip as user: 502, the Rust's rule says 200");
      expect(found.some((b) => b.startsWith("webhooks.stripe/blip as user: 500"))).toBe(true);
    }),
  );
});
