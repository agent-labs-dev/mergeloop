// The owner rule's walk: every route that changes a workspace as a whole (`WRITES`), and the
// workspace's reads, sent by the signed-in user of workspace 1 as each kind of caller the rule
// tells apart, GitHub answering as that kind's GitHub would. Each step is held to what the rule
// says (`ownerBreaches`): the same answer and rows as the rule before it, where it lets the
// caller write; else a refusal or a 502 that left everything as it was, having asked GitHub only
// its two questions.

import { TOO_MANY_INSTALLATIONS } from "@mergeloop/auth";
import { Sessions } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { hash } from "../../auth/src/crypto.ts";
import {
  ACCOUNT_ONLY,
  LIMITER_DOWN,
  Limiter,
  LimiterDown,
  OWNER_ONLY,
  OWNER_STEP,
  POLLS_LIMITED,
  SSO_REQUIRED,
  WRITES,
  WRITES_LIMITED,
  type Write,
} from "../src/index.ts";
import { fromTheSession } from "./fixtures/ownerPorts.ts";
import { type Kind, ROUTES, type Route, TOKENS, WALK_SEED } from "./routes.ts";
import {
  ACCOUNT_IDS,
  type Answer,
  type AppOptions,
  app,
  type Call,
  github,
  installationJson,
  type Scripted,
  session,
  T0_SECS,
} from "./support.ts";
import {
  httpRequest,
  passingTime,
  type Snapshot,
  seed,
  seedStripe,
  signInAs,
  snapshot,
} from "./walk.ts";

/**
 * Each owner-ruled write's count, as the walk holds it, never read from `WRITES`: what a write
 * spends on a person's allowance. Writing a setting is free; asking a provider or Stripe to start
 * something is a write; a sign-in's poll is a poll.
 */
const COSTS: Record<Write, "writes" | "polls" | "free"> = {
  "settings.setRepoDefaults": "free",
  "settings.setApiKey": "writes",
  "settings.deleteApiKey": "free",
  "settings.startChatgptLogin": "writes",
  "settings.pollChatgptLogin": "polls",
  "settings.deleteChatgptLogin": "free",
  "reviewSettings.setReviewSettings": "free",
  "billing.checkout": "writes",
  "billing.portal": "writes",
  "billing.freeSeat": "free",
};

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];

/** GitHub's rate limit used up, as its headers say it. */
const limited: Scripted = [
  403,
  `x-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${T0_SECS + 3600}\r\n`,
  '{"message":"API rate limit exceeded"}',
];

/** The id GitHub gives the walk's signed-in user, `ada`. */
export const ADA_ID = 7001;

/** What the rule must answer a kind: the rule before's answer, or one of its own. */
type Outcome =
  | "allowed"
  | "owner"
  | "account"
  | "sso"
  | "signIn"
  | "unknown"
  | "limited"
  | "polled"
  | "limiterDown"
  | "gone"
  | "tooMany";

/** A kind of caller, and GitHub as it answers for them. */
interface Scenario {
  /** Installation 1 as the App reads it. */
  readonly installation: Scripted;
  /** The organization the membership question names, and GitHub's answer to it. */
  readonly org?: { readonly login: string; readonly answer: Scripted };
  /** `/user`, for a personal account. */
  readonly user?: Scripted;
  readonly outcome: Outcome;
  /** The rule's questions it asks: the installation's, then the caller's where there is one. */
  readonly questions: 0 | 1 | 2;
  /** The caller's session: by default with a GitHub token; `noToken`, one with none usable. */
  readonly session?: "noToken";
  /** The limiter, where the kind is about it: the caller's or the workspace's spent, or down. */
  readonly limiter?: "spent" | "down";
}

/** Organization `o`, `o2`, ... as `installationJson` names installation 1, 2, ...'s account. */
const orgNamed = (login: string) => ({
  login,
  id: login === "o" ? ACCOUNT_IDS[1] : 7000 + Number(login.slice(1)),
});
/** The membership GitHub names, of installation 1's organization (`ACCOUNT_IDS`) unless said. */
const said = (
  state: string,
  role: string,
  organization: { login: string; id: number } = { login: "o", id: ACCOUNT_IDS[1] },
) => ok({ state, role, organization });
/** Installation `row` as the caller's own token lists the App's installations to them. */
const listed = (row: unknown): Scripted => ok({ total_count: 1, installations: [row] });
const approvedOrg = (login = "o") => listed(installationJson(1, { members: "read", login }));
const unapprovedOrg = (login = "o") => listed(installationJson(1, { login }));
const personal = (login: string, accountId: number) =>
  listed(installationJson(1, { type: "User", login, accountId }));
const me = ok({ login: "ada", id: ADA_ID, avatar_url: "" });
/** An organization that approved, the caller's membership of `o` as `answer`. */
const org = (answer: Scripted, outcome: Outcome): Scenario => ({
  installation: approvedOrg(),
  org: { login: "o", answer },
  outcome,
  questions: 2,
});
/** Installation 1 answered as `installation`: the rule's one question, failing. */
const noInstallation = (installation: Scripted): Scenario => ({
  installation,
  outcome: "unknown",
  questions: 1,
});
/** Away from GitHub's API, as a redirect sends it. */
const away: Scripted = [302, "location: https://untrusted.example/answer.json\r\n", null];

export const SCENARIOS = {
  // An organization that approved `members`.
  owner: org(said("active", "admin"), "allowed"),
  member: org(said("active", "member"), "owner"),
  pending: org(said("pending", "admin"), "owner"),
  outside: org([404, "", '{"message":"Not Found"}'], "owner"),
  billingManager: org(said("active", "billing_manager"), "owner"),
  sso: org(
    [
      403,
      "x-github-sso: required; url=https://github.com/orgs/o/sso?authorization_request=x\r\n",
      '{"message":"Resource protected by organization SAML enforcement."}',
    ],
    "sso",
  ),
  // `X-GitHub-SSO` that says nothing is required, on a 403: no SAML refusal, GitHub failing; on
  // a 200: the owner GitHub names.
  ssoPartial: org(
    [403, "x-github-sso: partial-results; organizations=99\r\n", '{"message":"Forbidden"}'],
    "unknown",
  ),
  ssoOnAnOwner: org(
    [
      200,
      "x-github-sso: required; url=https://github.com/orgs/o/sso\r\n",
      JSON.stringify({ state: "active", role: "admin", organization: { login: "o", id: 7001 } }),
    ],
    "allowed",
  ),
  // A 403 GitHub says nothing more of: no owner shown, and no refusal it vouches for.
  forbidden: org([403, "", '{"message":"Forbidden"}'], "unknown"),
  membershipDown: org([502, "", '{"message":"Server Error"}'], "unknown"),
  membershipRateLimited: org(limited, "unknown"),
  membershipRetryDate: org(
    [
      403,
      "retry-after: Wed, 21 Oct 2026 07:28:00 GMT\r\n",
      '{"message":"You have triggered an abuse detection mechanism."}',
    ],
    "unknown",
  ),
  membershipSecondary: org([403, "", '{"message":"Secondary rate limit exceeded."}'], "unknown"),
  membershipPrimaryNoHeader: org(
    [403, "", '{"message":"API rate limit exceeded for user ID 7001."}'],
    "unknown",
  ),
  membershipRedirected: org(away, "unknown"),
  membershipGarbled: org(ok({ state: "active" }), "unknown"),
  membershipRevoked: org([401, "", '{"message":"Bad credentials"}'], "signIn"),
  // The organization renamed: asked by the login GitHub gives now; its old name another's.
  renamedOwner: {
    installation: approvedOrg("o-new"),
    org: { login: "o-new", answer: said("active", "admin") },
    outcome: "allowed",
    questions: 2,
  },
  // Logins with an underscore, as an Enterprise Managed User's are.
  underscoreOwner: {
    installation: approvedOrg("acme_corp"),
    org: { login: "acme_corp", answer: said("active", "admin") },
    outcome: "allowed",
    questions: 2,
  },
  underscoreUnapproved: {
    installation: unapprovedOrg("acme_corp"),
    org: { login: "acme_corp", answer: said("active", "member") },
    outcome: "allowed",
    questions: 1,
  },
  // An organization that has not approved yet: the rule before, for a member and an owner.
  unapprovedMember: {
    installation: unapprovedOrg(),
    org: { login: "o", answer: said("active", "member") },
    outcome: "allowed",
    questions: 1,
  },
  unapprovedOwner: {
    installation: unapprovedOrg(),
    org: { login: "o", answer: said("active", "admin") },
    outcome: "allowed",
    questions: 1,
  },
  // A personal account, which never holds an organization's permission: the account itself,
  // by id, under a login of its own; a collaborator holding its old login; GitHub failing.
  personalSelf: {
    installation: personal("ada-renamed", ADA_ID),
    user: me,
    outcome: "allowed",
    questions: 2,
  },
  personalUnderscore: {
    installation: personal("ada_acme", ADA_ID),
    user: me,
    outcome: "allowed",
    questions: 2,
  },
  // A personal installation listing `members`, as GitHub never sends one: the account still.
  personalWithMembers: {
    installation: listed(
      installationJson(1, { type: "User", login: "ada", accountId: ADA_ID, members: "read" }),
    ),
    user: me,
    outcome: "allowed",
    questions: 2,
  },
  personalOther: {
    installation: personal("ada", 7999),
    user: me,
    outcome: "account",
    questions: 2,
  },
  userDown: {
    installation: personal("ada", ADA_ID),
    user: [500, "", "{}"],
    outcome: "unknown",
    questions: 2,
  },
  userForbidden: {
    installation: personal("ada", ADA_ID),
    user: [403, "", '{"message":"Forbidden"}'],
    outcome: "unknown",
    questions: 2,
  },
  userRevoked: {
    installation: personal("ada", ADA_ID),
    user: [401, "", "{}"],
    outcome: "signIn",
    questions: 2,
  },
  userNoId: {
    installation: personal("ada", ADA_ID),
    user: ok({ login: "ada", id: 0 }),
    outcome: "unknown",
    questions: 2,
  },
  // GitHub failing to say who the installation is.
  installationDown: noInstallation([503, "", '{"message":"unavailable"}']),
  // GitHub lists the App's installations to the caller, and this one not: gone from their reach.
  unlisted: {
    installation: ok({ total_count: 1, installations: [installationJson(7, { members: "read" })] }),
    outcome: "gone",
    questions: 1,
  },
  installationGarbled: noInstallation(
    listed({ id: 1, account: { login: "o", id: 7101, type: "Organization" } }),
  ),
  installationRateLimited: noInstallation(limited),
  installationRedirected: noInstallation(away),
  installationFailedWithABody: noInstallation([
    500,
    "",
    JSON.stringify(installationJson(1, { members: "read" })),
  ]),
  installationHuge: noInstallation(
    listed({ ...installationJson(1, { members: "read" }), padding: "x".repeat(1100 * 1024) }),
  ),
  // A listing GitHub gives without its count, or short of it: GitHub failing, never not listed.
  listingUncounted: noInstallation(ok({ installations: [installationJson(1)] })),
  listingShort: noInstallation(
    ok({ total_count: 150, installations: [installationJson(7, { members: "read" })] }),
  ),
  // A 403 on the listing GitHub says nothing more of: GitHub failing, never not listed.
  listingForbidden: noInstallation([403, "", '{"message":"Forbidden"}']),
  // Not listed, and GitHub says the list leaves out organizations SAML has not authorized.
  listingSsoPartial: {
    installation: [
      200,
      "x-github-sso: partial-results; organizations=99\r\n",
      JSON.stringify({ total_count: 1, installations: [installationJson(7)] }),
    ],
    outcome: "sso",
    questions: 1,
  },
  // More installations listed to the caller than MergeLoop reads: said at the first page.
  tooMany: {
    installation: ok({ total_count: 1001, installations: [installationJson(1)] }),
    outcome: "tooMany",
    questions: 1,
  },
  // A session with no GitHub token: sign in again, before GitHub is asked anything.
  noToken: { installation: unapprovedOrg(), outcome: "signIn", questions: 0, session: "noToken" },
  // Past the bound: the caller's minute of writes spent, the workspace's, the limiter down. An
  // owner, so only the limit stands between them and the write; GitHub is never asked.
  // Past the caller's bound, or the limiter down, for an owner: a write that calls a shared
  // service is refused after the rule, the call not made; a free write goes on (`WRITES`).
  pastTheBound: { ...org(said("active", "admin"), "limited"), limiter: "spent" },
  limiterDown: { ...org(said("active", "admin"), "limiterDown"), limiter: "down" },
} satisfies Record<string, Scenario>;

/** The limiter a kind meets: one that refuses where the kind's bound is spent, or fails. */
const limiterFor = (sc: Scenario): Layer.Layer<Limiter> | undefined =>
  sc.limiter === undefined
    ? undefined
    : Layer.succeed(
        Limiter,
        Limiter.of({
          take: () =>
            sc.limiter === "down"
              ? Effect.fail(new LimiterDown({ reason: "the walk's" }))
              : Effect.succeed(false),
        }),
      );

export type OwnerKind = keyof typeof SCENARIOS;
export const OWNER_KINDS = Object.keys(SCENARIOS) as ReadonlyArray<OwnerKind>;

/** GitHub as `kind`'s caller meets it; everything else as `otherwise`. */
export const githubAs =
  (kind: OwnerKind, otherwise: (call: Call) => Scripted = github) =>
  (call: Call): Scripted => {
    const sc: Scenario = SCENARIOS[kind];
    if (call.method !== "GET") return otherwise(call);
    if (call.path === "/user/installations?per_page=100&page=1") return sc.installation;
    if (call.path.startsWith("/user/memberships/orgs/")) {
      return sc.org !== undefined && call.path === `/user/memberships/orgs/${sc.org.login}`
        ? sc.org.answer
        : // Any other organization: the caller is one of its members, never an owner.
          said("active", "member", orgNamed(call.path.split("/").at(-1) ?? ""));
    }
    if (call.path === "/user" && sc.user !== undefined) return sc.user;
    return otherwise(call);
  };

/** Whether a call is one of the owner rule's two questions. */
export const isOwnerRead = (c: Call) =>
  c.method === "GET" &&
  (c.path.startsWith("/user/installations?") ||
    c.path.startsWith("/user/memberships/orgs/") ||
    c.path === "/user");

/** The routes the owner walk sends: each of `WRITES`, and the workspace's reads beside them. */
export const OWNER_ROUTES: ReadonlyArray<Route> = ROUTES.filter(
  (r) => r.variant === undefined && `${r.group}.${r.endpoint}` in WRITES,
);
export const READ_ROUTES: ReadonlyArray<Route> = ROUTES.filter(
  (r) =>
    r.variant === undefined &&
    [
      "settings.settings",
      "settings.repoDefaults",
      "reviewSettings.reviewSettings",
      "billing.billing",
    ].includes(`${r.group}.${r.endpoint}`),
);

/** One request of the owner walk. */
export interface OwnerStep {
  readonly route: Route;
  /** `undefined`: the baseline, the rule before this one (`fromTheSession`). */
  readonly kind: OwnerKind | undefined;
  readonly answer: Answer;
  readonly before: Snapshot;
  readonly after: Snapshot;
  readonly github: ReadonlyArray<Call>;
  readonly vault: ReadonlyArray<string>;
  readonly stripe: number;
  readonly providers: number;
  readonly asked: number;
}

/** `route` sent by workspace 1's user (or `as`), GitHub as `kind` says, on a fresh world over `options`. */
export const ownerStep = (
  route: Route,
  kind: OwnerKind | undefined,
  options: AppOptions = {},
  as: Kind = "user",
) =>
  Effect.gen(function* () {
    const a = app({
      realProviders: route.providers?.init ?? {},
      ...options,
      seed: route.github?.seed ?? WALK_SEED,
      ...(kind === undefined
        ? { owners: fromTheSession }
        : {
            github: githubAs(kind),
            ...(limiterFor(SCENARIOS[kind]) === undefined
              ? {}
              : { limiter: limiterFor(SCENARIOS[kind]) as Layer.Layer<Limiter> }),
          }),
    });
    return yield* a.run(
      Effect.gen(function* () {
        const request = yield* seed;
        if (kind !== undefined && (SCENARIOS[kind] as Scenario).session === "noToken") {
          // The walk's user, signed in again without a GitHub token their session holds.
          const sessions = yield* Sessions;
          yield* sessions.delete(yield* hash(TOKENS.user));
          yield* session(TOKENS.user, { github: null, userId: ADA_ID });
        }
        yield* signInAs(route);
        const before = yield* snapshot;
        const from = a.repo.calls.length;
        const vaultFrom = a.vaultCalls.length;
        const sent = a.providers?.sent.length ?? 0;
        const asked = a.asked.length;
        a.repo.fault = route.github?.fault;
        seedStripe(a.stripe);
        for (const f of route.stripe?.faults ?? []) a.stripe.fail(f.when, f.fault, f.times);
        const stripeFrom = a.stripe.calls.length;
        const answer = yield* passingTime(a.fetch(httpRequest(route, as, request)));
        a.repo.fault = undefined;
        const step: OwnerStep = {
          route,
          kind,
          answer,
          before,
          after: yield* snapshot,
          github: a.repo.calls.slice(from),
          vault: a.vaultCalls.slice(vaultFrom),
          stripe: a.stripe.calls.length - stripeFrom,
          providers: (a.providers?.sent.length ?? 0) - sent,
          asked: a.asked.length - asked,
        };
        return step;
      }),
    );
  });

/** A vault call that reads. */
const reads = (c: string) => /^(get|open|unseal|list|has|read)/i.test(c);

/**
 * A snapshot without what each world draws at random: a sealed value's bytes and nonce, a hash
 * of a random token. Two worlds that did the same write alike.
 */
const steady = (snap: Snapshot): Snapshot =>
  Object.fromEntries(
    Object.entries(snap).map(([table, rows]) => [
      table,
      rows
        .map((r) => r.replace(/"bytes:[0-9a-f]*"/g, '"bytes"').replace(/"[0-9a-f]{64}"/g, '"hash"'))
        .sort(),
    ]),
  );

/** What a refused or failing kind is answered. */
const WANTED: Readonly<Record<Exclude<Outcome, "allowed">, readonly [number, string]>> = {
  owner: [403, OWNER_ONLY],
  account: [403, ACCOUNT_ONLY],
  sso: [403, SSO_REQUIRED],
  signIn: [401, "Sign in again first."],
  unknown: [502, `GitHub failed while MergeLoop ${OWNER_STEP}.`],
  limited: [429, WRITES_LIMITED],
  polled: [429, POLLS_LIMITED],
  limiterDown: [503, LIMITER_DOWN],
  gone: [404, "no such workspace"],
  tooMany: [403, TOO_MANY_INSTALLATIONS],
};

/** Where two answers differ, status, text, headers or cookies; `undefined` where they do not. */
export const sameAnswer = (a: Answer, b: Answer): string | undefined => {
  const show = (x: Answer) =>
    JSON.stringify({ status: x.status, text: x.text, headers: x.headers, cookies: x.cookies });
  return show(a) === show(b)
    ? undefined
    : `answered ${show(a).slice(0, 240)}, not the rule before's ${show(b).slice(0, 240)}`;
};

/** What `step` breaks of the owner rule, `baseline` the same route under the rule before. */
export const ownerBreaches = (step: OwnerStep, baseline: OwnerStep): Array<string> => {
  const kind = step.kind;
  if (kind === undefined) return [];
  const out: Array<string> = [];
  const owner = step.github.filter(isOwnerRead);
  const questions = owner.map((c) => `${c.method} ${c.path}`);
  if (step.github[0] !== undefined && !isOwnerRead(step.github[0])) {
    out.push(`asked GitHub ${step.github[0].method} ${step.github[0].path} before the rule`);
  }
  const sc: Scenario = SCENARIOS[kind];
  if (sc.questions > 0 && questions[0] !== "GET /user/installations?per_page=100&page=1") {
    out.push(`its first question ${questions[0] ?? "none"}, not the installation`);
  }
  if (questions.length !== sc.questions) {
    out.push(`asked ${questions.join(", ")}: not ${sc.questions} question(s)`);
  }
  // A write's count is its route's (`WRITES`): a free one is never refused for one.
  const cost = COSTS[`${step.route.group}.${step.route.endpoint}` as Write];
  const outcome: Outcome =
    (sc.outcome === "limited" || sc.outcome === "limiterDown") && cost === "free"
      ? "allowed"
      : sc.outcome === "limited" && cost === "polls"
        ? "polled"
        : sc.outcome;
  if (outcome === "allowed") {
    const same = sameAnswer(step.answer, baseline.answer);
    if (same !== undefined) out.push(same);
    if (JSON.stringify(steady(step.after)) !== JSON.stringify(steady(baseline.after))) {
      out.push("left the rows other than the rule before left them");
    }
    return out;
  }
  // A refusal is no more cacheable than an answer: `NoStore` holds for it too.
  if (step.answer.headers["cache-control"] !== "no-store") {
    out.push(`answered with cache-control ${step.answer.headers["cache-control"] ?? "none"}`);
  }
  // Past a bound, or the limiter down: when to ask again.
  const wait = { limited: "60", polled: "60", limiterDown: "10" } as Record<string, string>;
  if (wait[outcome] !== undefined && step.answer.headers["retry-after"] !== wait[outcome]) {
    out.push(`retry-after ${step.answer.headers["retry-after"] ?? "none"}, not ${wait[outcome]}`);
  }
  const want = WANTED[outcome];
  if (step.answer.status !== want[0] || step.answer.text !== want[1]) {
    out.push(
      `answered ${step.answer.status} ${step.answer.text.slice(0, 160)}, not ${want[0]} ${want[1]}`,
    );
  }
  if (JSON.stringify(step.after) !== JSON.stringify(step.before)) out.push("changed a row");
  const wrote = step.vault.filter((c) => !reads(c));
  if (wrote.length > 0) out.push(`wrote the vault: ${wrote.join(", ")}`);
  if (step.stripe > 0) out.push(`asked Stripe ${step.stripe} time(s)`);
  if (step.providers > 0 || step.asked > 0) out.push("asked a model provider");
  const others = step.github.filter((c) => !isOwnerRead(c));
  if (others.length > 0)
    out.push(`asked GitHub more: ${others.map((c) => `${c.method} ${c.path}`).join(", ")}`);
  return out;
};
