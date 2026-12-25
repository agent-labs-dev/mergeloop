// History, seeded as the repository objects will project it: through `Projection.apply`, over
// repos the workspaces know. The walk's two workspaces hold distinguishable histories: every
// text of workspace 2's carries `WS2`, a value of it `WS2_SECS`, and workspace 1's repo the user
// cannot read carries `UNREAD`, so a response that holds one has leaked a row.
import { Lane, RepoName, Spend, type Steps } from "@mergeloop/core";
import {
  Billing,
  type EventRow,
  type ExitRow,
  type FindingFact,
  Projection,
  type ProjectionRow,
  type ReviewRow,
  type RunRow,
  Workspaces,
} from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HOUR, T0 } from "../../auth/test/support.ts";

/** What marks workspace 2's rows, in every text: matched ignoring case. */
export const WS2 = "planted0ws2";
/** A step's seconds that only workspace 2's exits hold. */
export const WS2_SECS = 4242.125;
/** What marks the rows of workspace 1's repo the user cannot read. */
export const UNREAD = "unread0ws1";

/** Workspace 1's repos: `o/r` the user reads, `o/secret` they do not. Workspace 2's one. */
export const REPOS = {
  readable: { installationId: 1, repoId: 501, name: "o/r" },
  unread: { installationId: 1, repoId: 502, name: "o/secret" },
  other: { installationId: 2, repoId: 902, name: `o2/${WS2}` },
} as const;

/** The repo `name` in installation `installationId`, as GitHub names it. */
export const known = (installationId: number, repoId: number, name: string) =>
  Effect.flatMap(Workspaces, (w) =>
    w.setHasConfig(
      installationId,
      { repoId, name: Option.getOrThrow(RepoName.parse(name)) },
      true,
      T0 - 400 * 24 * HOUR,
    ),
  );

export const person = (login: string, bot = false): Lane.Person => ({
  login,
  avatarUrl: `https://avatars.example/${login}`,
  bot,
});

export const summaryOf = (
  title: string,
  author: Lane.Person | null,
  o: Partial<Lane.PrSummary> = {},
): Lane.PrSummary => ({
  ...Lane.emptyPrSummary,
  title,
  url: `https://github.com/x/pull/${title.length}`,
  author: Option.fromNullishOr(author),
  ...o,
});

export const exitRow = (
  r: { readonly installationId: number; readonly repoId: number },
  seq: number,
  o: {
    readonly pr: number;
    readonly outcome: string;
    readonly at: number;
    readonly summary: Lane.PrSummary;
    readonly enqueuedAt?: number;
    readonly steps?: Steps.StepTimes;
    readonly detail?: string;
    readonly trunk?: string;
  },
): ExitRow => ({
  _tag: "Exit",
  installationId: r.installationId,
  repoId: r.repoId,
  seq,
  trunk: o.trunk ?? "main",
  pr: o.pr,
  outcome: o.outcome,
  detail: o.detail ?? "",
  summary: o.summary,
  enqueuedAt: Option.fromNullishOr(o.enqueuedAt),
  steps: Option.fromNullishOr(o.steps),
  head: Option.none(),
  at: o.at,
});

export const eventRow = (
  r: { readonly installationId: number; readonly repoId: number },
  seq: number,
  pr: number,
  kind: string,
  message: string,
  at: number,
): EventRow => ({
  _tag: "Event",
  installationId: r.installationId,
  repoId: r.repoId,
  seq,
  pr,
  at,
  kind,
  message,
});

export const finding = (
  id: string,
  o: Partial<FindingFact> & { readonly lean: FindingFact["lean"] },
): FindingFact => ({
  id,
  kind: "other",
  confidence: 90,
  asked: false,
  sentBack: false,
  withdrawn: false,
  outcome: null,
  ...o,
});

export const reviewRow = (
  r: { readonly installationId: number; readonly repoId: number },
  reviewId: number,
  number: number,
  status: ReviewRow["status"],
  createdAt: number,
  o: Partial<Pick<ReviewRow, "answered" | "waitedSecs" | "findings" | "answers">> = {},
): ReviewRow => ({
  _tag: "Review",
  installationId: r.installationId,
  repoId: r.repoId,
  reviewId,
  number,
  status,
  answered: o.answered ?? false,
  waitedSecs: o.waitedSecs ?? Option.none(),
  findings: o.findings ?? [],
  answers: o.answers ?? {},
  createdAt,
  version: 1,
});

/** Writes `rows`, failing the test on any it refuses. */
/**
 * The run an event of a job's tells of, as the job's requester writes it beside the job's events
 * once its result is delivered: one job of one agent run, metered at the cost its event names, in
 * tokens when it names none. The Rust read its history from such events alone.
 */
export const runOf = (e: EventRow): RunRow | undefined => {
  const spend = Spend.parse(e.kind, e.message);
  if (Option.isNone(spend)) return undefined;
  const s = spend.value;
  const cost = Option.getOrNull(s.costUsd);
  return {
    _tag: "Run",
    installationId: e.installationId,
    repoId: e.repoId,
    jobKey: `job ${e.installationId} ${e.repoId} ${e.seq}`,
    attempt: 1,
    pr: e.pr,
    at: e.at,
    task: s.task,
    effort: s.effort,
    metered: {
      unit: cost === null ? "tokens" : "usd",
      amount: cost ?? 1000,
      tokens: { input: 1, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 1 },
      model: Option.getOrElse(s.model, () => "unnamed"),
      refusals: 0,
      responses: 1,
      cut: 0,
    },
    shown: { runs: 1, failed: s.done ? 0 : 1, turns: s.turns },
  };
};

/** `rows` written as the repository objects write them: each event of a run with its run's row. */
export const project = (rows: ReadonlyArray<ProjectionRow>) =>
  Effect.gen(function* () {
    const runs = rows.flatMap((r) => {
      const run = r._tag === "Event" ? runOf(r) : undefined;
      return run === undefined ? [] : [run];
    });
    const applied = yield* (yield* Projection).apply([...rows, ...runs]);
    if (applied.refused.length > 0) {
      return yield* Effect.die(new Error(`refused: ${JSON.stringify(applied.refused)}`));
    }
  });

/** A cursor inside workspace 1's readable exits: a second page holds those below it. */
export const CURSOR_IN_PAGE = 41;

/** Workspace 1's readable repo's exits in the window: more than a page. */
export const WS1_EXITS = 60;

/**
 * The cursor workspace 2's user gets with its first page: its live repo's exits are ids 63 to
 * 122, and the 50th newest is 73. (Its former repo's, 123 to 125, are no live repo's.)
 */
export const WS2_CURSOR = 73;

/**
 * `o/r` was workspace 2's before it moved to workspace 1, under the same GitHub id: workspace 2
 * keeps its history of it, under its former name. Only the installation tells the two apart.
 */
export const MOVED = { installationId: 2, repoId: 501, name: `o2/${WS2}-moved` } as const;

/**
 * Both workspaces' history: exits and their steps, events with agent runs, reviews, a
 * subscription and seats. Workspace 1's rows go first, so workspace 2's exits have the higher
 * ids: its page's cursor, `WS2_CURSOR`, is above all of workspace 1's.
 */
export const seedHistory = Effect.gen(function* () {
  // Workspace 2 first: workspace 1's taking the id makes its row a former one.
  yield* known(MOVED.installationId, MOVED.repoId, MOVED.name);
  for (const r of Object.values(REPOS)) yield* known(r.installationId, r.repoId, r.name);
  const rows: Array<ProjectionRow> = [];
  const { readable, unread, other } = REPOS;
  const outcomes = ["merged", "merged", "ejected", "dequeued", "merged-outside"] as const;
  for (let i = 0; i < WS1_EXITS; i++) {
    const at = T0 - (i + 1) * HOUR;
    const outcome = outcomes[i % outcomes.length] as string;
    rows.push(
      exitRow(readable, i + 1, {
        pr: 1000 + i,
        outcome,
        at,
        summary: summaryOf(`PR ${i} of o/r`, person(i % 3 === 0 ? "bob" : "ada")),
        enqueuedAt: at - (60 + i) * 1000,
        steps: { waiting: 10 + i, checks: 50 },
      }),
    );
  }
  for (let i = 0; i < 2; i++) {
    rows.push(
      exitRow(unread, i + 1, {
        pr: 1 + i,
        outcome: "merged",
        at: T0 - HOUR,
        summary: summaryOf(`${UNREAD} PR`, person(`${UNREAD}-dev`)),
        enqueuedAt: T0 - 2 * HOUR,
        steps: { waiting: 1 },
        detail: UNREAD,
      }),
    );
  }
  for (let i = 0; i < WS1_EXITS; i++) {
    const at = T0 - (i + 1) * HOUR;
    rows.push(
      exitRow(other, i + 1, {
        pr: 1000 + i,
        outcome: i % 2 === 0 ? "merged" : "ejected",
        at,
        summary: summaryOf(`${WS2} PR ${i}`, person(`${WS2}-dev`)),
        enqueuedAt: at - 777_250,
        steps: { fixing: WS2_SECS },
        detail: WS2,
        trunk: `${WS2}-main`,
      }),
    );
  }
  for (let i = 0; i < 3; i++) {
    rows.push(
      exitRow(MOVED, i + 1, {
        pr: 1000 + i,
        outcome: "merged",
        at: T0 - (i + 1) * HOUR,
        summary: summaryOf(`${WS2} moved PR ${i}`, person(`${WS2}-mover`)),
        enqueuedAt: T0 - (i + 1) * HOUR - 777_250,
        steps: { rebasing: WS2_SECS },
        detail: WS2,
      }),
    );
  }
  rows.push(
    eventRow(
      MOVED,
      1,
      1000,
      "fix",
      `5 turns, $3.00, by ${WS2}-moved-model at max effort`,
      T0 - HOUR,
    ),
    eventRow(readable, 1, 1000, "enqueued", "", T0 - 3 * HOUR),
    eventRow(readable, 2, 1000, "fix", "2 turns, $0.10, by m1 at high effort", T0 - 2 * HOUR),
    eventRow(
      readable,
      3,
      1001,
      "resolved",
      "a.rs in 3 turns, $0.40, by m1 at low effort",
      T0 - HOUR,
    ),
    eventRow(unread, 1, 1, "fix", `9 turns, $1.00, by ${UNREAD}-model at high effort`, T0 - HOUR),
    eventRow(other, 1, 1000, "enqueued", WS2, T0 - 3 * HOUR),
    eventRow(other, 2, 1000, "fix", `4 turns, $2.00, by ${WS2}-model at max effort`, T0 - HOUR),
  );
  // Workspace 1: three PRs of `o/r` reviewed, one of `o/secret`; workspace 2: seven.
  rows.push(
    reviewRow(readable, 1, 1000, "changes", T0 - 5 * HOUR, {
      findings: [finding("f1", { lean: "change", sentBack: true, outcome: "fixed" })],
    }),
    reviewRow(readable, 2, 1000, "approved", T0 - 4 * HOUR),
    reviewRow(readable, 3, 1001, "approved", T0 - 4 * HOUR),
    reviewRow(readable, 4, 1002, "asks", T0 - 3 * HOUR, {
      answered: true,
      waitedSecs: Option.some(120),
    }),
    reviewRow(unread, 1, 1, "approved", T0 - 3 * HOUR),
  );
  for (let i = 0; i < 7; i++) rows.push(reviewRow(other, i + 1, 2000 + i, "approved", T0 - HOUR));
  for (let i = 0; i < 4; i++) rows.push(reviewRow(MOVED, 10 + i, 3000 + i, "approved", T0 - HOUR));
  yield* project(rows);
  const billing = yield* Billing;
  for (const [id, customer] of [
    [1, "cus_ws1"],
    [2, `cus_${WS2}`],
  ] as const) {
    yield* billing.setSubscription(id, {
      customer,
      id: `sub_${id}`,
      item: `si_${id}`,
      status: "canceled",
      quantity: 2,
      trialEnd: Option.none(),
    });
  }
  yield* billing.addSeat(1, "ada", T0);
  yield* billing.addSeat(1, "bob", T0);
  yield* billing.addSeat(2, `${WS2}-seat`, T0);
});

/** Where `text` holds a value of a row the caller must not see: workspace 2's, or unread. */
export const leaked = (text: string): ReadonlyArray<string> => {
  const t = text.toLowerCase();
  return [WS2, UNREAD, String(WS2_SECS), "777.25"].filter((m) => t.includes(m));
};
