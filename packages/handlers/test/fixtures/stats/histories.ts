// The histories the statistics are compared on: `node histories.ts > histories.json`. Each is a
// workspace's rows as both stores hold them (exits, events, reviews), the repos its user can
// read, and the queries asked of it. Seeded, so the file is the same every run.
//
// Hand-made ones for the edges: none at all; one of each; ties everywhere; rows exactly at each
// window's edges and each day's; groups of 1, 2, 20, 21 and 41, where `0.95 (n - 1)` falls on a
// row and between two. Then generated ones: hundreds of exits, events and reviews across repos,
// authors and days, with durations to the millisecond, fractional step times and costs, deleted
// accounts and a bot, unreadable repos, and installation 2's rows beside them, which no answer
// may count.

/** The time every history is read at: `T0` of the tests, 2026-12-08T12:00:00Z. */
export const NOW = Date.UTC(2026, 11, 8, 12);
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

export interface Person {
  readonly login: string;
  readonly avatar_url: string;
  readonly bot: boolean;
}
export interface Exit {
  readonly installation: number;
  readonly repo: string;
  readonly pr: number;
  readonly outcome: string;
  readonly author: Person | null;
  readonly enqueued_at: number | null;
  readonly at: number;
  readonly steps: Readonly<Record<string, number>> | null;
}
export interface Event {
  readonly installation: number;
  readonly repo: string;
  readonly pr: number;
  readonly kind: string;
  readonly message: string;
  readonly at: number;
}
export interface Finding {
  readonly id: string;
  readonly kind: string;
  readonly confidence: number;
  readonly lean: "fine" | "change";
  readonly asked: boolean;
  readonly sentBack: boolean;
  readonly withdrawn: boolean;
  readonly outcome: "fixed" | "wrong" | "intended" | "dismissed" | null;
}
export interface Review {
  readonly installation: number;
  readonly repo: string;
  /** Unique across the history, as Postgres's identity: the order a PR's reviews sort in. */
  readonly id: number;
  readonly number: number;
  readonly status: string;
  readonly answered: boolean;
  readonly waited_secs: number | null;
  readonly findings: ReadonlyArray<Finding>;
  readonly created_at: number;
}
export interface Query {
  readonly days: number;
  readonly repo?: string;
  readonly author?: string;
}
export interface History {
  readonly name: string;
  readonly now: number;
  /** Every repo of each installation, by GitHub's id. */
  readonly repos: ReadonlyArray<{
    readonly installation: number;
    readonly id: number;
    readonly name: string;
  }>;
  /** What installation 1's user reads. */
  readonly readable: ReadonlyArray<string>;
  /** In the order they were projected: ids follow it. */
  readonly exits: ReadonlyArray<Exit>;
  readonly events: ReadonlyArray<Event>;
  readonly reviews: ReadonlyArray<Review>;
  readonly queries: ReadonlyArray<Query>;
}

/** mulberry32: small, seeded, the same everywhere. */
const rng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const person = (login: string, bot = false): Person => ({
  login,
  avatar_url: `https://avatars.example/${login}`,
  bot,
});

const OUTCOMES = ["merged", "ejected", "dequeued", "cancelled", "merged-outside"];
const STEPS = ["waiting", "held", "rebasing", "checks", "fixing"];
const STATUSES = ["approved", "changes", "asks", "failed", "pending", "running", "stale"];

/** The queries every history is asked: windows, a repo of each kind, authors. */
const queries = (readable: string, unread: string, author: string): ReadonlyArray<Query> => [
  { days: 1 },
  { days: 7 },
  { days: 30 },
  { days: 365 },
  { days: 30, repo: readable },
  { days: 365, repo: readable },
  { days: 30, repo: unread },
  { days: 30, repo: "nobody/nothing" },
  { days: 30, author },
  { days: 90, repo: readable, author },
  { days: 30, author: "no-such-login" },
  { days: 365, author },
];

const BASE_REPOS = [
  { installation: 1, id: 11, name: "acme/api" },
  { installation: 1, id: 12, name: "acme/web" },
  { installation: 1, id: 13, name: "acme/secret" },
  { installation: 2, id: 21, name: "zeta/other" },
] as const;

const empty = (name: string): History => ({
  name,
  now: NOW,
  repos: BASE_REPOS,
  readable: ["acme/api", "acme/web"],
  exits: [],
  events: [],
  reviews: [],
  queries: queries("acme/api", "acme/secret", "ada"),
});

const merged = (
  repo: string,
  pr: number,
  at: number,
  durationMs: number,
  author: Person | null,
  steps: Record<string, number> | null = null,
  installation = 1,
): Exit => ({
  installation,
  repo,
  pr,
  outcome: "merged",
  author,
  enqueued_at: at - durationMs,
  at,
  steps,
});

/** One of each: one merged exit, one run, one review. */
const single = (): History => ({
  ...empty("single"),
  exits: [merged("acme/api", 1, NOW - HOUR, 61_234, person("ada"), { waiting: 61.234 })],
  events: [
    {
      installation: 1,
      repo: "acme/api",
      pr: 1,
      kind: "fix",
      message: "2 turns, $0.01, by claude-opus-5-5 at high effort",
      at: NOW - HOUR,
    },
  ],
  reviews: [
    {
      installation: 1,
      repo: "acme/api",
      id: 1,
      number: 1,
      status: "approved",
      answered: false,
      waited_secs: null,
      findings: [],
      created_at: NOW - HOUR,
    },
  ],
});

/** Ties: equal durations, equal times, equal costs; groups of 1, 2, 20, 21 and 41. */
const ties = (): History => {
  const exits: Array<Exit> = [];
  const groups: ReadonlyArray<readonly [string, number]> = [
    ["a1", 1],
    ["b2", 2],
    ["c20", 20],
    ["d21", 21],
    ["e41", 41],
  ];
  let pr = 1;
  for (const [login, n] of groups) {
    for (let i = 0; i < n; i++) {
      // Half share one duration; the rest climb, so the 95th lands on a tie or between two.
      const d = i < n / 2 ? 120_000 : 120_000 + (i - Math.floor(n / 2)) * 7_777;
      exits.push(
        merged(i % 2 === 0 ? "acme/api" : "acme/web", pr++, NOW - 2 * HOUR, d, person(login), {
          waiting: 10,
          checks: d / 1000,
        }),
      );
    }
  }
  const events: Array<Event> = [];
  for (let i = 0; i < 40; i++) {
    events.push({
      installation: 1,
      repo: "acme/api",
      pr: 1 + (i % 5),
      kind: i % 3 === 0 ? "resolved" : i % 3 === 1 ? "fix" : "unfixed",
      // Two models of equal cost: their order is their first run's.
      message:
        i % 3 === 0
          ? `x.rs in 2 turns, $0.25, by m${i % 2} at high effort`
          : `3 turns, $0.25, by m${i % 2} at high effort`,
      at: NOW - HOUR,
    });
  }
  const reviews: Array<Review> = [];
  for (let i = 0; i < 6; i++) {
    reviews.push({
      installation: 1,
      repo: "acme/api",
      id: i + 1,
      number: 100 + i,
      status: "approved",
      answered: true,
      waited_secs: 300,
      findings: [],
      created_at: NOW - HOUR,
    });
  }
  return {
    ...empty("ties"),
    exits,
    events,
    reviews,
    queries: queries("acme/web", "acme/secret", "e41"),
  };
};

/** Rows on each window's edge and each day's: in, out, by a millisecond. */
const edges = (): History => {
  const exits: Array<Exit> = [];
  const events: Array<Event> = [];
  const reviews: Array<Review> = [];
  const today = Math.floor(NOW / DAY) * DAY;
  let pr = 1;
  let review = 1;
  for (const days of [1, 7, 30, 60, 90, 180, 365, 730]) {
    for (const off of [-1, 0, 1]) {
      const at = NOW - days * DAY + off;
      exits.push(merged("acme/api", pr, at, 5_000 + pr, person(`edge${days}`), { held: 1.5 }));
      events.push({
        installation: 1,
        repo: "acme/api",
        pr,
        kind: "resolved",
        message: `f.rs in 1 turns, $0.01, by edge at low effort`,
        at,
      });
      reviews.push({
        installation: 1,
        repo: "acme/web",
        id: review++,
        number: pr,
        status: off === 0 ? "changes" : "approved",
        answered: false,
        waited_secs: null,
        findings: [],
        created_at: at,
      });
      pr++;
    }
  }
  // A PR first reviewed before the window, again inside it: not first reviewed in it.
  reviews.push(
    { ...(reviews[0] as Review), id: review++, number: 9000, created_at: NOW - 40 * DAY },
    { ...(reviews[0] as Review), id: review++, number: 9000, created_at: NOW - HOUR },
  );
  // Each day's edges: midnight, and a millisecond before.
  for (let d = 0; d < 40; d++) {
    for (const at of [today - d * DAY, today - d * DAY - 1, today - d * DAY + DAY - 1]) {
      if (at > NOW) continue;
      exits.push(merged("acme/web", pr++, at, 1_000, person("days")));
    }
  }
  return {
    ...empty("edges"),
    exits,
    events,
    reviews,
    queries: queries("acme/web", "acme/secret", "days"),
  };
};

/** A workspace's history at random, seeded: `n` exits over `spanDays`. */
const random = (name: string, seed: number, n: number, spanDays: number): History => {
  const r = rng(seed);
  const pick = <A>(xs: ReadonlyArray<A>): A => xs[Math.floor(r() * xs.length)] as A;
  const repos = [
    ...BASE_REPOS,
    { installation: 1, id: 14, name: "Acme/Mixed-Case" },
    { installation: 1, id: 15, name: "acme/tools" },
    { installation: 2, id: 22, name: "zeta/more" },
  ];
  const mine = repos.filter((x) => x.installation === 1).map((x) => x.name);
  const theirs = repos.filter((x) => x.installation === 2).map((x) => x.name);
  const authors: Array<Person | null> = [
    ...["ada", "bob", "cy", "dee", "eve", "fay", "gus", "hal", "ivy", "jo", "Kim"].map((l) =>
      person(l),
    ),
    person("dependabot[bot]", true),
    null,
  ];
  const exits: Array<Exit> = [];
  for (let i = 0; i < n; i++) {
    const installation = r() < 0.15 ? 2 : 1;
    const repo = pick(installation === 1 ? mine : theirs);
    const at = NOW - Math.floor(r() * spanDays * DAY);
    const outcome = r() < 0.55 ? "merged" : pick(OUTCOMES);
    // Heavy-tailed, to the millisecond; some whole seconds, some the same as another's.
    const base =
      r() < 0.2 ? 60_000 * (1 + Math.floor(r() * 5)) : Math.floor(Math.exp(r() * 12) * 100);
    const enqueued = r() < 0.08 ? null : at - base;
    const steps: Record<string, number> = {};
    if (enqueued !== null) {
      let left = base / 1000;
      for (const s of STEPS) {
        if (r() < 0.6) {
          const secs = Math.round(r() * left * 1000) / 1000;
          steps[s] = secs;
          left -= secs;
        }
      }
    }
    exits.push({
      installation,
      repo,
      pr: 1 + Math.floor(r() * 400),
      outcome,
      author: pick(authors),
      enqueued_at: enqueued,
      at,
      steps: enqueued === null ? null : steps,
    });
  }
  const models = ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6", null];
  const efforts = ["low", "medium", "high", "max"];
  const events: Array<Event> = [];
  for (let i = 0; i < Math.floor(n * 1.2); i++) {
    const installation = r() < 0.15 ? 2 : 1;
    const repo = pick(installation === 1 ? mine : theirs);
    const pr = 1 + Math.floor(r() * 400);
    const at = NOW - Math.floor(r() * spanDays * DAY);
    const model = pick(models);
    const turns = 1 + Math.floor(r() * 30);
    // As `Spend::message` writes a cost: two decimals.
    const cost = r() < 0.15 ? null : (r() * 5).toFixed(2);
    const tail = `${cost === null ? "" : `, $${cost}`}${model === null ? "" : `, by ${model} at ${pick(efforts)} effort`}`;
    const kind = pick([
      "resolved",
      "unresolved",
      "fix",
      "unfixed",
      "reviewed",
      "enqueued",
      "merged",
    ]);
    const message =
      kind === "resolved" || kind === "unresolved"
        ? `a.rs, b.rs in ${turns} turns${tail}`
        : kind === "fix" || kind === "unfixed"
          ? `${turns} turns${tail}`
          : `#${pr}`;
    events.push({ installation, repo, pr, kind, message, at });
  }
  const reviews: Array<Review> = [];
  let id = 1;
  for (let p = 0; p < Math.floor(n / 2); p++) {
    const installation = r() < 0.15 ? 2 : 1;
    const repo = pick(installation === 1 ? mine : theirs);
    const number = 1 + Math.floor(r() * 400);
    const start = NOW - Math.floor(r() * spanDays * DAY);
    const rounds = 1 + Math.floor(r() * 7);
    for (let k = 0; k < rounds; k++) {
      const findings: Array<Finding> = [];
      for (let f = 0; f < Math.floor(r() * 4); f++) {
        const lean = r() < 0.6 ? "change" : "fine";
        findings.push({
          id: `f${f}`,
          kind: pick(["security", "correctness", "other"]),
          confidence: 50 + Math.floor(r() * 50),
          lean,
          asked: r() < 0.3,
          sentBack: r() < 0.5,
          withdrawn: r() < 0.1,
          outcome: pick(["fixed", "wrong", "intended", "dismissed", null]),
        });
      }
      const answered = r() < 0.2;
      reviews.push({
        installation,
        repo,
        id: id++,
        number,
        status: pick(STATUSES),
        answered,
        waited_secs: answered ? Math.floor(r() * 7200) : null,
        findings,
        created_at: start + k * Math.floor(r() * 6 * HOUR),
      });
    }
  }
  // Shuffled: reviews arrive in any order; their ids say which came first.
  for (let i = reviews.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [reviews[i], reviews[j]] = [reviews[j] as Review, reviews[i] as Review];
  }
  return {
    name,
    now: NOW,
    repos,
    readable: ["acme/api", "acme/web", "Acme/Mixed-Case", "acme/tools"],
    exits,
    events,
    reviews,
    queries: queries("Acme/Mixed-Case", "acme/secret", "bob"),
  };
};

export const histories = (): ReadonlyArray<History> => [
  empty("empty"),
  single(),
  ties(),
  edges(),
  random("random-small", 1, 120, 40),
  random("random-month", 2, 400, 35),
  random("random-year", 3, 600, 400),
  random("random-busy", 4, 900, 120),
];

if (import.meta.url === `file://${process.argv[1]}`) {
  process.stdout.write(`${JSON.stringify(histories())}\n`);
}
