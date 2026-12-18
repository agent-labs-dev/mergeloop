// Getting a PR ready before it takes the lane, the Rust's `prep.rs`: its conflict resolved, its
// checks green, its failures fixed, each on its own, so that no PR holds up another. A tick reads
// where a PR is from GitHub and asks for what it needs (`hold`); what this cannot settle goes on to
// the lane, which ejects as it does for any PR. A stack gets ready as one, and its fix goes on the
// layer that failed. A fork goes straight to the lane: no agent runs on it.
//
// Unlike the Rust, on purpose: its claim on a PR (`running`, `wanted`) lived in memory, and a
// restart aborted the job with it, as the job ran in the same process. Here a job runs in the job
// runner and outlives the queue's object, so the claim is the job's own row, under one key for the
// repo (`PREP_KEY`), as the Rust's claim was by PR whatever its trunk: a PR is held while its row is
// there. What else it knows of a PR's head (`prep_marks`) is kept in the store too, written with the
// step that decides it: the object may sleep between any two ticks, and a mark lost would cost a
// job again, or send a PR back and forth between the lane and getting ready.
import { type Hold, Job, type PrNumber, RepoConfig, type RepoName } from "@mergeloop/core";
import { Checks, GitHub, type GitHubError, type PullRequest } from "@mergeloop/github";
import { type PrepMark, type PrepMarkKind, QueueStore, type StoreError } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { NotPorted, Prep } from "./Seams.ts";
import type { Pending } from "./Step.ts";

/** The unit getting ready: the Rust's `Unit`, as much of it as this reads. */
export interface PrepUnit {
  readonly number: PrNumber;
  readonly stacked: boolean;
  readonly layers: ReadonlyArray<PullRequest.PullRequest>;
}

/** What a job off the lane does: the Rust's `Work`. `layer`: the lowest layer that failed. */
export type Work =
  | { readonly kind: "rebase" }
  | { readonly kind: "fix"; readonly layer: number; readonly failed: ReadonlyArray<string> };

/** A job asked for, as its row keeps it: the trunk it was asked on, what it holds the PR for, and what it does. */
export interface Asked {
  readonly trunk: string;
  readonly hold: Hold.Hold;
  readonly work: Work;
}

/** What getting ready holds and knows, read once for a lane's sync. */
export interface PrepRead {
  /** The job each PR is held for, asked or running, whatever its trunk. */
  readonly held: ReadonlyMap<PrNumber, Asked>;
  readonly marks: ReadonlyMap<PrNumber, ReadonlyMap<PrepMarkKind, PrepMark>>;
}

/** What the tick asks of getting ready, for one unit. */
export interface PrepAsk {
  readonly repo: RepoName;
  readonly trunk: string;
  readonly unit: PrepUnit;
  readonly settings: RepoConfig.RepoSettings;
  /** The step: what it asks for commits with it. */
  readonly p: Pending;
  /** What getting ready holds and knows, as the sync read it. */
  readonly read: PrepRead;
  /** The head the lane's agent gave up on, if it did: it earns no second fix here. */
  readonly gaveUp: Option.Option<{
    readonly heads: ReadonlyArray<string>;
    readonly layer: number;
  }>;
}

/** The key every job off the lane is kept under: one PR has at most one, whatever its trunk. */
export const PREP_KEY = ":prep";

/** How long a PR whose agent could not run waits before the agent tries again. */
export const AGENT_RETRY = Duration.minutes(10);

const ms = Duration.toMillis;

/** What a stored row of a job off the lane asked for. */
export const askedOf = (spec: unknown): Asked | undefined => {
  const a = (spec as { asked?: Asked } | null)?.asked;
  return a === undefined ? undefined : a;
};

/** What getting ready holds and knows, as the store has it. */
export const read = (p: Pending): Effect.Effect<PrepRead, StoreError, QueueStore> =>
  Effect.gen(function* () {
    const held = new Map<PrNumber, Asked>();
    for (const row of yield* (yield* QueueStore).jobsUnder(PREP_KEY)) {
      const asked = askedOf(row.spec);
      const n = row.pr as PrNumber;
      if (asked !== undefined && !held.has(n)) held.set(n, asked);
    }
    return { held, marks: yield* p.prepMarks() };
  });

/** PR `n`'s mark of `kind`, if it is of `head`. */
const markAt = (r: PrepRead, n: PrNumber, kind: PrepMarkKind, head: string) =>
  Option.filter(Option.fromNullishOr(r.marks.get(n)?.get(kind)), (m) => m.head === head);

const mark = (p: Pending, pr: PrNumber, kind: PrepMarkKind, head: string, why?: string) =>
  p.setPrepMark({ pr, kind, head, at: p.now, why: Option.fromNullishOr(why) });

/** Why the agent could not run the job of `head`, until it tries again. */
const agentUnavailable = (ask: PrepAsk, n: PrNumber, head: string): Option.Option<string> => {
  const { p, read } = ask;
  const u = read.marks.get(n)?.get("unavailable");
  if (u === undefined) return Option.none();
  if (u.head === head && p.now - u.at < ms(AGENT_RETRY)) return u.why;
  p.dropPrepMark(n, "unavailable");
  return Option.none();
};

/** Whether the lane found a conflict on `head`, which it asks only once: forgotten with the step. */
const takeConflict = (ask: PrepAsk, n: PrNumber, head: string): boolean => {
  const c = ask.read.marks.get(n)?.get("conflict");
  if (c === undefined) return false;
  ask.p.dropPrepMark(n, "conflict");
  return c.head === head;
};

/** How long the PR's checks have held its `head`. */
const waited = (ask: PrepAsk, n: PrNumber, head: string): number => {
  const s = markAt(ask.read, n, "since", head);
  if (Option.isNone(s)) {
    mark(ask.p, n, "since", head);
    return 0;
  }
  return ask.p.now - s.value.at;
};

/** Asks for `work`, holding the PR for `hold`: its row, committed with the step. */
const want = (ask: PrepAsk, hold: Hold.Hold, work: Work): Hold.Hold => {
  const { p, trunk, unit } = ask;
  const id = `${PREP_KEY}/${unit.number}/${p.now}`;
  // No deadline until it starts: the step that starts it sets one.
  p.addJob({
    id,
    trunk: PREP_KEY,
    pr: unit.number,
    spec: { asked: { trunk, hold, work } },
    startedAt: p.now,
    deadline: Number.MAX_SAFE_INTEGER,
  });
  return hold;
};

/**
 * The Rust's `prep::hold`: why `unit` waits off the lane, asking for what it needs. `None`: it goes
 * on to the review. Never for a fork, which goes straight to the lane.
 */
export const hold = (
  ask: PrepAsk,
): Effect.Effect<Option.Option<Hold.Hold>, GitHubError | NotPorted, GitHub> =>
  Effect.gen(function* () {
    const { unit, repo, trunk, settings } = ask;
    const top = unit.layers[unit.layers.length - 1];
    if (top === undefined) return Option.none();
    if (!unit.stacked && top.isCrossRepository) return Option.none();
    const head = top.headRefOid;
    const n = unit.number;
    const held = ask.read.held.get(n);
    if (held !== undefined) return Option.some(held.hold);
    const unavailable = agentUnavailable(ask, n, head);
    if (Option.isSome(unavailable))
      return Option.some({ kind: "agent_unavailable", reason: unavailable.value } as const);
    if (Option.isSome(markAt(ask.read, n, "left", head))) return Option.none();
    if (takeConflict(ask, n, head) || unit.layers.some((pr) => pr.conflicting))
      return Option.some(want(ask, { kind: "prep_rebasing" }, { kind: "rebase" }));
    const gh = yield* GitHub;
    const required = [...(yield* gh.branchRules(repo, trunk)).checks];
    // Bottom to top: a fix moves the layers above it.
    const waiting: Array<string> = [];
    for (const [layer, pr] of unit.layers.entries()) {
      const sha = pr.headRefOid;
      const checks = yield* gh.checks(repo, sha);
      const [state, names] = Checks.verdict(checks, required);
      if (state === "Failed") {
        // The Rust runs the failed jobs again first; running them again is not ported.
        if (names.some((name) => checks.reruns.has(name)))
          return yield* new NotPorted({ feature: "reruns", where: "getting a PR ready" });
        // The agent gave up on these very heads: the lane's re-check is owed, not a fix.
        const heads = unit.layers.map((l) => l.headRefOid);
        if (
          Option.exists(
            ask.gaveUp,
            (g) => g.layer === layer && g.heads.join("\n") === heads.join("\n"),
          )
        )
          return Option.none();
        let used = 0;
        for (const l of unit.layers) used += yield* gh.fixesUsed(repo, l.number);
        return used < RepoConfig.fixCiAllowed(settings.fix_ci)
          ? Option.some(want(ask, { kind: "prep_fixing" }, { kind: "fix", layer, failed: names }))
          : Option.none();
      }
      if (state === "Pending") {
        // A check that never reports, or never ends, is the lane's to eject.
        const silent = !names.some((name) => checks.byName.get(name) === "Pending");
        const running = Option.isSome(checks.workflowsRunning)
          ? checks.workflowsRunning.value
          : silent && (yield* gh.workflowsRunning(repo, sha));
        if ((!silent || running) && waited(ask, n, head) < ms(Job.CHECKS_TIMEOUT))
          waiting.push(...names);
      }
    }
    const named = [...new Set(waiting)].toSorted();
    return named.length === 0
      ? Option.none()
      : Option.some({ kind: "prep_checks", waiting: named });
  });

/** Getting ready on, as the Rust's `config.prep`: what it knows is the store's. */
export const prepOn = (): Prep["Service"] =>
  Prep.of({
    read,
    hold,
    // A fork's is never getting ready's: its marks are not read.
    takesAgentWork: (p, n, head, fork) =>
      fork
        ? Effect.succeed(false)
        : Effect.map(p.prepMarks(), (marks) => marks.get(n)?.get("left")?.head !== head),
    conflicted: (p, n, head) => Effect.sync(() => mark(p, n, "conflict", head)),
  });
