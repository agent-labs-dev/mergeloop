// The owner rule's walk: every route that changes a workspace as a whole (`WRITES`), and the
// workspace's reads, sent by the signed-in user of workspace 1 as each kind of caller the rule
// tells apart, GitHub answering as that kind's GitHub would. Each step is held to what the rule
// says (`ownerBreaches`): the same answer and rows as the rule before it, where it lets the
// caller write; else a refusal or a 502 that left everything as it was, having asked GitHub only
// its two questions.

import * as Effect from "effect/Effect";
import { ACCOUNT_ONLY, OWNER_ONLY, OWNER_STEP, SSO_REQUIRED, WRITES } from "../src/index.ts";
import { fromTheSession } from "./fixtures/ownerPorts.ts";
import { type Kind, ROUTES, type Route, WALK_SEED } from "./routes.ts";
import {
  ACCOUNT_IDS,
  type Answer,
  type AppOptions,
  app,
  type Call,
  github,
  installationJson,
  type Scripted,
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
type Outcome = "allowed" | "owner" | "account" | "sso" | "signIn" | "unknown";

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
  readonly questions: 1 | 2;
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
const approvedOrg = (login = "o") => ok(installationJson(1, { members: "read", login }));
const unapprovedOrg = (login = "o") => ok(installationJson(1, { login }));
const personal = (login: string, accountId: number) =>
  ok(installationJson(1, { type: "User", login, accountId }));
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
    installation: ok(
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
  installationGarbled: noInstallation(
    ok({ id: 1, account: { login: "o", id: 7101, type: "Organization" } }),
  ),
  installationRateLimited: noInstallation(limited),
  installationRedirected: noInstallation(away),
  installationFailedWithABody: noInstallation([
    500,
    "",
    JSON.stringify(installationJson(1, { members: "read" })),
  ]),
  installationHuge: noInstallation(
    ok({ ...installationJson(1, { members: "read" }), padding: "x".repeat(70 * 1024) }),
  ),
} satisfies Record<string, Scenario>;

export type OwnerKind = keyof typeof SCENARIOS;
export const OWNER_KINDS = Object.keys(SCENARIOS) as ReadonlyArray<OwnerKind>;

/** GitHub as `kind`'s caller meets it; everything else as `otherwise`. */
export const githubAs =
  (kind: OwnerKind, otherwise: (call: Call) => Scripted = github) =>
  (call: Call): Scripted => {
    const sc: Scenario = SCENARIOS[kind];
    if (call.method !== "GET") return otherwise(call);
    if (call.path === "/app/installations/1") return sc.installation;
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
  (/^\/app\/installations\/\d+$/.test(c.path) ||
    c.path.startsWith("/user/memberships/orgs/") ||
    c.path === "/user");

/** The routes the owner walk sends: each of `WRITES`, and the workspace's reads beside them. */
export const OWNER_ROUTES: ReadonlyArray<Route> = ROUTES.filter(
  (r) =>
    r.variant === undefined &&
    (WRITES as ReadonlyArray<string>).includes(`${r.group}.${r.endpoint}`),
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
      ...(kind === undefined ? { owners: fromTheSession } : { github: githubAs(kind) }),
    });
    return yield* a.run(
      Effect.gen(function* () {
        const request = yield* seed;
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
  if (questions[0] !== "GET /app/installations/1") {
    out.push(`its first question ${questions[0] ?? "none"}, not the installation`);
  }
  const sc: Scenario = SCENARIOS[kind];
  if (questions.length !== sc.questions) {
    out.push(`asked ${questions.join(", ")}: not ${sc.questions} question(s)`);
  }
  if (sc.outcome === "allowed") {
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
  const want = WANTED[sc.outcome];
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
