// Getting a PR ready before it takes the lane, the Rust's `prep.rs`: its conflict resolved, its
// checks green, its failures fixed, each on its own, so that no PR holds up another. A tick reads
// where a PR is from GitHub and asks for what it needs (`hold`); what this cannot settle goes on to
// the lane, which ejects as it does for any PR. A stack gets ready as one, and its fix goes on the
// layer that failed. A fork goes straight to the lane: no agent runs on it.
//
// Unlike the Rust, on purpose: its claim on a PR (`running`, `wanted`) lived in memory, and a
// restart aborted the job with it, as the job ran in the same process. Here a job runs in the job
// runner and outlives the queue's object, so the claim is the job's own row, under the key
// `prep:<trunk>`, kept as the lane keeps its jobs: a PR is held while its row is there. What else
// it knows lives in memory, as the Rust's did, and a restart reads it from GitHub again.
import { type Hold, Job, type PrNumber, RepoConfig, type RepoName } from "@mergeloop/core";
import { Checks, GitHub, type GitHubError, type PullRequest } from "@mergeloop/github";
import { QueueStore, type StoreError } from "@mergeloop/store";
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

/** A job asked for, as its row keeps it: what it holds the PR for, and what it does. */
export interface Asked {
  readonly hold: Hold.Hold;
  readonly work: Work;
}

/** What the tick asks of getting ready, for one unit. */
export interface PrepAsk {
  readonly repo: RepoName;
  readonly trunk: string;
  readonly unit: PrepUnit;
  readonly settings: RepoConfig.RepoSettings;
  /** The step: what it asks for commits with it. */
  readonly p: Pending;
}

/** The key its jobs are kept under: the lane's own are under the trunk. */
export const prepKey = (trunk: string): string => `prep:${trunk}`;

/** How long a PR whose agent could not run waits before the agent tries again. */
export const AGENT_RETRY = Duration.minutes(10);

const ms = Duration.toMillis;

/**
 * What of getting ready lives in memory, as the Rust's `Prep` did: a restart reads it all from
 * GitHub again. Each by PR, with the head it holds for: a new head forgets it.
 */
export class PrepMemory {
  /** The head of each PR left to the lane: its job could not settle it. */
  readonly left = new Map<PrNumber, string>();
  /** The head of each PR whose job the agent could not run, why, and since when. */
  readonly unavailable = new Map<PrNumber, { head: string; why: string; at: number }>();
  /** The head of each PR the lane found a conflict on, which GitHub may not say yet. */
  readonly conflicts = new Map<PrNumber, string>();
  /** Each PR's head that its checks hold, and since when. */
  readonly since = new Map<PrNumber, { head: string; at: number }>();

  leftToLane(n: PrNumber, head: string): boolean {
    return this.left.get(n) === head;
  }

  /** Why the agent could not run the job of `head`, until it tries again. */
  agentUnavailable(n: PrNumber, head: string, now: number): Option.Option<string> {
    const u = this.unavailable.get(n);
    if (u === undefined) return Option.none();
    if (u.head === head && now - u.at < ms(AGENT_RETRY)) return Option.some(u.why);
    this.unavailable.delete(n);
    return Option.none();
  }

  /** The lane found a conflict on `head`. */
  conflicted(n: PrNumber, head: string): void {
    this.conflicts.set(n, head);
  }

  /** Whether the lane found a conflict on `head`, which it asks only once. */
  takeConflict(n: PrNumber, head: string): boolean {
    const h = this.conflicts.get(n);
    this.conflicts.delete(n);
    return h === head;
  }

  /** How long the PR's checks have held its `head`. */
  waited(n: PrNumber, head: string, now: number): number {
    const s = this.since.get(n);
    if (s === undefined || s.head !== head) {
      this.since.set(n, { head, at: now });
      return 0;
    }
    return now - s.at;
  }
}

/** What a stored row of a job off the lane asked for. */
const askedOf = (spec: unknown): Asked | undefined => {
  const a = (spec as { asked?: Asked } | null)?.asked;
  return a === undefined ? undefined : a;
};

/**
 * The job off the lane that holds PR `n`, if one is asked for or runs: its row, under the key of
 * the trunk's jobs off the lane. An ask made twice in one step is one row: its id is the step's.
 */
const holding = (trunk: string, n: PrNumber) =>
  Effect.gen(function* () {
    const rows = yield* (yield* QueueStore).jobsUnder(prepKey(trunk));
    const row = rows.find((r) => r.pr === n);
    return Option.fromNullishOr(row === undefined ? undefined : askedOf(row.spec)?.hold);
  });

/** Asks for `work`, holding the PR for `hold`: its row, committed with the step. */
const want = (ask: PrepAsk, hold: Hold.Hold, work: Work): Hold.Hold => {
  const { p, trunk, unit } = ask;
  const id = `${prepKey(trunk)}/${unit.number}/${p.now}`;
  // No deadline until it starts: the step that starts it sets one.
  p.addJob({
    id,
    trunk: prepKey(trunk),
    pr: unit.number,
    spec: { asked: { hold, work } },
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
  memory: PrepMemory,
  ask: PrepAsk,
): Effect.Effect<
  Option.Option<Hold.Hold>,
  GitHubError | StoreError | NotPorted,
  GitHub | QueueStore
> =>
  Effect.gen(function* () {
    const { unit, p, repo, trunk, settings } = ask;
    const top = unit.layers[unit.layers.length - 1];
    if (top === undefined) return Option.none();
    if (!unit.stacked && top.isCrossRepository) return Option.none();
    const head = top.headRefOid;
    const n = unit.number;
    const held = yield* holding(trunk, n);
    if (Option.isSome(held)) return held;
    const unavailable = memory.agentUnavailable(n, head, p.now);
    if (Option.isSome(unavailable))
      return Option.some({ kind: "agent_unavailable", reason: unavailable.value } as const);
    if (memory.leftToLane(n, head)) return Option.none();
    if (memory.takeConflict(n, head) || unit.layers.some((pr) => pr.conflicting))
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
        if ((!silent || running) && memory.waited(n, head, p.now) < ms(Job.CHECKS_TIMEOUT))
          waiting.push(...names);
      }
    }
    const named = [...new Set(waiting)].toSorted();
    return named.length === 0
      ? Option.none()
      : Option.some({ kind: "prep_checks", waiting: named });
  });

/**
 * Getting ready on, as the Rust's `config.prep`: its memory, made with the queue's object, and gone
 * with it.
 */
export const prepOn = (memory: PrepMemory = new PrepMemory()): Prep["Service"] => {
  return Prep.of({
    hold: (ask) => hold(memory, ask),
    takesAgentWork: (n, head, fork) => Effect.succeed(!fork && !memory.leftToLane(n, head)),
    conflicted: (n, head) => Effect.sync(() => memory.conflicted(n, head)),
  });
};
