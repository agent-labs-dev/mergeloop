// The world a stack's run is tested in (`stackRun.test.ts`, `stackRunCrash.test.ts`): the queue's
// front over the requester's fake runner, a repository's refs, the run's records behind a lock per
// run that the fake enforces (a second step of one run waits for the first), and what the run
// tells. Every action on GitHub, the runner or the queue is counted, and the Nth can be made to
// die just after it took effect, as a step killed part-way.
import { type Metered, RepoName } from "@mergeloop/core";
import {
  type BranchMove,
  GitHubBudgetExceeded,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
} from "@mergeloop/github";
import type { JobResult, SandboxJob } from "@mergeloop/queue";
import { type Front, type Job, JobRunner, type Runner } from "@mergeloop/sandbox";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type { Spent } from "../src/adapter.ts";
import { make as makeAdapter } from "../src/adapter.ts";
import { consumer, dispatch } from "../src/consumer.ts";
import type { Delivered, RunnerPort } from "../src/contract.ts";
import type { JobLock } from "../src/jobLock.ts";
import { FIRST, names, requesterIdOf } from "../src/request.ts";
import { jobHash } from "../src/stack.ts";
import { type EndDeps, ending } from "../src/stackEnd.ts";
import { type StackOutcome, type StackRecord, settled } from "../src/stackMachine.ts";
import { make, type StackDeps } from "../src/stackRun.ts";
import { FakeRunner } from "./fakeRunner.ts";
import { PLACE, rebaseJob, TRUNK_SHA } from "./support.ts";

export const REPO = Option.getOrThrow(RepoName.parse("o/r"));
export const ID = "R/main/1/1/0";
export const ID2 = "R/main/1/2/0";
export const sha = (c: string) => c.repeat(40);
export const [H1, H2, H3] = [sha("1"), sha("2"), sha("3")];
export const [C1, C2, C3] = [sha("a"), sha("c"), sha("e")];
const layer = (n: number, head: string) => ({
  number: n as never,
  headRefName: `pr-${n}`,
  headRefOid: head,
  isCrossRepository: false,
});
export const stack = (id = ID): SandboxJob => ({
  ...rebaseJob(),
  id,
  stacked: true,
  layers: [layer(1, H1), layer(2, H2), layer(3, H3)],
});
export const rid = (pr: number, id = ID) => requesterIdOf(id, FIRST, pr);
export const METERED = { amount: 0.1 } as unknown as Metered.Summary;
export const out = (c: string): Runner.Result => ({ _tag: "Output", output: c });

/** A step killed just after an action took effect. */
export class Killed extends Error {}

export interface Options {
  readonly upToDate?: ReadonlyArray<string>;
  readonly merges?: ReadonlyArray<string>;
  /** `behind` answers GitHub's 404 for these `base..head`: unrelated histories. */
  readonly unrelated?: ReadonlyArray<string>;
  /** GitHub does not answer a commit's read. */
  readonly unreadable?: boolean;
  /** GitHub does not answer a commit's tree. */
  readonly treeless?: boolean;
}

/** How GitHub answers the branches' update: refused while unmoved, or moved and its answer lost. */
export type UpdateFault = "refused" | "lost" | "limited" | "budget";

/** The plan's store down, as the billing service raises it. */
class Unavailable extends Data.TaggedError("BillingUnavailable")<{ readonly reason: string }> {}

export const world = (o: Options = {}) => {
  const runner = new FakeRunner();
  const refs = new Map<string, string>([
    ["refs/heads/pr-1", H1],
    ["refs/heads/pr-2", H2],
    ["refs/heads/pr-3", H3],
    ["refs/heads/main", TRUNK_SHA],
  ]);
  const log: Array<string> = [];
  /** Whether the stack left the queue, as GitHub reads its PRs: closed. */
  /**
   * The stack as GitHub has it now: closed (`left`), a layer's label off, its base moved, out of the
   * stack, or gone, and the stack's layers if they changed.
   */
  const queue = {
    left: false,
    unlabeled: new Set<number>(),
    bases: new Map<number, string>(),
    unstacked: new Set<number>(),
    gone: new Set<number>(),
    layers: undefined as ReadonlyArray<number> | undefined,
  };
  /** A layer's PR as GitHub reads it: open on the layer below, in the stack, labeled. */
  const pullRequest = (_: unknown, number: number) =>
    queue.gone.has(number)
      ? Effect.fail(new GitHubNotFound({ what: `#${number}` }))
      : Effect.succeed({
          number,
          state: queue.left ? "CLOSED" : "OPEN",
          isCrossRepository: false,
          headRefName: `pr-${number}`,
          baseRefName: queue.bases.get(number) ?? (number === 1 ? "main" : `pr-${number - 1}`),
          stack: queue.unstacked.has(number)
            ? Option.none()
            : Option.some({ number: 1, baseRefName: queue.bases.get(1) ?? "main" }),
          labels: queue.unlabeled.has(number) ? [] : ["mergeloop"],
        } as never);
  const stackLayers = () => Effect.succeed((queue.layers ?? [1, 2, 3]) as never);
  /** Deletes GitHub refuses, by ref: how many times more. */
  const refusing = new Map<string, number>();
  /** Until when GitHub's rate limit holds the refs' deletes: none at 0; and the deletes asked in it. */
  const limit = { until: 0, asked: 0, only: undefined as string | undefined };
  const records = new Map<string, StackRecord>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const jobs = new Map<
    string,
    { spec: SandboxJob; open: boolean; startedAt: number; deadline: number }
  >([[ID, { spec: stack(), open: true, startedAt: 0, deadline: Number.MAX_SAFE_INTEGER }]]);
  const ended: Array<[string, StackOutcome]> = [];
  /** Commits made in this world, by sha, as GitHub reads them; titles set on PRs; a key held. */
  const made = new Map<string, { parents: ReadonlyArray<string>; tree: string; message: string }>();
  const titles: Array<string> = [];
  let keyed = true;
  /** What the queue was told, by its job's id. */
  const finished: Array<[string, JobResult]> = [];
  /** Each update of the branches GitHub took, all or none. */
  const updates: Array<ReadonlyArray<BranchMove>> = [];
  /** How the next updates of the branches fail, in turn. */
  const faults: Array<UpdateFault> = [];
  /** How many tellings more the queue's store fails. */
  let tellFails = 0;
  const spent: Array<Spent> = [];
  const recorded: Array<string> = [];
  /** The events told on each PR's history: `#<pr> <kind>: <message>`. */
  const told: Array<string> = [];
  /** The commits read of GitHub. */
  const reads: Array<string> = [];
  /** The actions taken, counted; the one numbered `killAt` dies once it has taken effect. */
  let actions = 0;
  let killAt = 0;
  /** The step dies after the next action this says yes to. */
  let killWhen: ((what: string) => boolean) | undefined;
  /** The queue closes the job, outside the run's lock, just after the action this says yes to. */
  let closeWhen: ((what: string) => boolean) | undefined;
  /** Whether the workspace's credential is a ChatGPT login, as read now. */
  let plan = false;
  /** How many writes more lose to a writer outside the lock. */
  let outsider = 0;
  /** The step dies here if this is the action it is killed after. */
  const counted = (what: string) =>
    Effect.suspend(() => {
      actions += 1;
      log.push(what);
      if (closeWhen?.(what) === true) {
        closeWhen = undefined;
        for (const [id, j] of jobs) jobs.set(id, { ...j, open: false });
      }
      const kill = actions === killAt || (killWhen?.(what) ?? false);
      if (kill) killWhen = undefined;
      return kill ? Effect.die(new Killed(`killed after ${what}`)) : Effect.void;
    });
  const act = <A, E>(what: string, e: Effect.Effect<A, E>) => Effect.tap(e, () => counted(what));
  /** The requests the runner refuses for good, by requester id. */
  const invalid = new Set<string>();
  const front: RunnerPort = {
    ...runner.port,
    start: (r) =>
      invalid.has(r.requesterId)
        ? Effect.fail(new JobRunner.InvalidRequest({ reason: "settings" }))
        : act(`start ${r.requesterId}`, runner.port.start(r)),
    cancel: (j, digest) => act(`cancel ${j.requesterId}`, runner.port.cancel(j, digest)),
  };
  /** One step of a run at a time: a second for the same run waits for the first. */
  const lock: JobLock = {
    exclusively: (id, step) =>
      Effect.suspend(() => {
        let l = locks.get(id);
        if (l === undefined) {
          l = Semaphore.makeUnsafe(1);
          locks.set(id, l);
        }
        return l.withPermit(step);
      }),
  };
  /** A branch's head, as GitHub reads it: not found once deleted. */
  const branchOf = (name: string) =>
    Effect.suspend(() => {
      const at = refs.get(`refs/heads/${name}`);
      return at === undefined
        ? Effect.fail(new GitHubNotFound({ what: `branch ${name}` }))
        : Effect.succeed(at);
    });
  /** The run's `ended`, the real one, over this world's branches and queue. */
  const endDeps: EndDeps = {
    repo: REPO,
    repoNodeId: Effect.succeed("R"),
    github: { branchSha: (_, name) => branchOf(name), pullRequest, stackLayers },
    git: {
      setTitle: (_, pr, title) =>
        act(
          `title #${pr}`,
          Effect.sync(() => void titles.push(title)),
        ),
      updateBranches: (_, moves) =>
        act(
          "update branches",
          Effect.suspend((): Effect.Effect<void, GitHubFailed | GitHubRateLimited> => {
            const fault = faults.shift();
            const failed = Effect.fail(new GitHubFailed({ reason: "update refs: refused" }));
            if (fault === "refused") return failed;
            if (fault === "limited")
              return Effect.fail(new GitHubRateLimited({ until: DateTime.makeUnsafe(0) }));
            if (fault === "budget") return Effect.fail(new GitHubBudgetExceeded(1));
            if (moves.some((m) => refs.get(`refs/heads/${m.branch}`) !== m.before)) return failed;
            for (const m of moves) refs.set(`refs/heads/${m.branch}`, m.after);
            updates.push(moves);
            return fault === "lost" ? failed : Effect.void;
          }),
        ),
    },
    history: {
      record: (pr, events, key) =>
        Effect.sync(() => {
          recorded.push(key);
          for (const e of events) told.push(`#${pr} ${e.kind}: ${e.message}`);
        }),
      spent: () => Effect.void,
    },
    finished: (id, result) =>
      act(
        `finished ${id}`,
        Effect.suspend(() => {
          if (tellFails > 0) {
            tellFails -= 1;
            return Effect.fail(new Error("the queue's store would not answer"));
          }
          // The queue's `jobFinished`: the job has its result, and is open no more.
          finished.push([id, result]);
          const j = jobs.get(id);
          if (j !== undefined) jobs.set(id, { ...j, open: false });
          return Effect.void;
        }),
      ),
  };
  const runsCounted: Array<[string, number]> = [];
  const takenBack: Array<[string, string]> = [];
  const counts = { down: false, backDown: false, backTried: 0 };
  /** Whether each count and take-back was told of a private repo. */
  const privately: Array<[string, boolean]> = [];
  const end = ending(endDeps);
  /** Whether a layer may be asked: the deployment's switch, which a test may turn off. */
  let switchOn = true;
  const runDeps: StackDeps = {
    get starts() {
      return switchOn;
    },
    place: PLACE,
    repo: REPO,
    repoNodeId: Effect.succeed("R"),
    runs: {
      counted: (run, isPrivate) =>
        Effect.suspend(() =>
          counts.down
            ? Effect.fail(new Unavailable({ reason: "the plan's store is down" }))
            : Effect.sync(() => {
                runsCounted.push([run, runner.calls.filter((c) => c.startsWith("start")).length]);
                privately.push(["counted", isPrivate]);
              }),
        ),
      takenBack: (run, isPrivate, why) =>
        Effect.suspend(() => {
          counts.backTried += 1;
          return counts.backDown
            ? Effect.fail(new Unavailable({ reason: "the plan's store is down" }))
            : Effect.sync(() => {
                takenBack.push([run, why]);
                privately.push(["takenBack", isPrivate]);
              });
        }),
    },
    runner: front,
    github: {
      behind: (_, base, head) =>
        (o.unrelated ?? []).includes(`${base}..${head}`)
          ? Effect.fail(new GitHubNotFound({ what: "compare" }))
          : Effect.sync(() => !(o.upToDate ?? []).includes(`${base}..${head}`)),
      branchRules: () =>
        Effect.succeed({
          checks: [],
          strict: false,
          mergeMethods: ["squash", "merge", "rebase"],
        } as never),
      branchSha: (_, name) => branchOf(name),
      commit: (_, c) =>
        Effect.suspend(() => {
          reads.push(c);
          const own = made.get(c);
          if (own !== undefined) return Effect.succeed(own);
          return o.unreadable
            ? Effect.fail(new GitHubFailed({ reason: "GitHub would not answer" }))
            : Effect.succeed({
                parents: (o.merges ?? []).includes(c) ? [H1, TRUNK_SHA] : [TRUNK_SHA],
                tree: "t",
                message: "m",
              });
        }),
      commitTree: (_, c) =>
        o.treeless
          ? Effect.fail(new GitHubFailed({ reason: "GitHub would not answer" }))
          : Effect.succeed(`tree of ${c}`),
    },
    hasKey: () => Effect.sync(() => keyed),
    gitData: {
      // A re-check's commit: `d` and its parent's digits, as GitHub would make one.
      createCommit: (_, message, tree, parents) =>
        act(
          "create commit",
          Effect.sync(() => {
            const sha = `d${(parents[0] ?? "").slice(1)}`;
            made.set(sha, { parents: [...parents], tree, message });
            return sha;
          }),
        ),
      createRef: (_, ref, at) =>
        act(
          `create ${ref}`,
          Effect.suspend(() => {
            const had = refs.get(ref);
            if (had !== undefined && had !== at) return Effect.die(new Error(`${ref} elsewhere`));
            refs.set(ref, at);
            return Effect.void;
          }),
        ),
      deleteRef: (_, ref) =>
        Effect.suspend((): Effect.Effect<void, GitHubFailed | GitHubRateLimited> => {
          if (limit.until > 0 && (limit.only === undefined || limit.only === ref)) {
            limit.asked++;
            return Effect.fail(new GitHubRateLimited({ until: DateTime.makeUnsafe(limit.until) }));
          }
          const left = refusing.get(ref) ?? 0;
          if (left > 0) {
            refusing.set(ref, left - 1);
            return Effect.fail(new GitHubFailed({ reason: "Repository rule violations found" }));
          }
          return act(
            `delete ${ref}`,
            Effect.sync(() => void refs.delete(ref)),
          );
        }),
    },
    onPlan: () => Effect.sync(() => plan),
    job: (named) =>
      Effect.sync(() => {
        for (const [id, j] of jobs) if (names(named, id)) return Option.some({ id, ...j });
        return Option.none();
      }),
    history: {
      record: (pr, events, key) =>
        Effect.sync(() => {
          recorded.push(key);
          for (const e of events) told.push(`#${pr} ${e.kind}: ${e.message}`);
        }),
      spent: (s) => Effect.sync(() => void spent.push(s)),
    },
    lock,
    records: {
      read: (id) => Effect.sync(() => records.get(id)),
      write: (id, version, next) =>
        Effect.flatMap(
          Effect.sync(() => {
            // A writer that does not hold the run's lock: this write loses.
            if (outsider > 0) {
              outsider -= 1;
              return false;
            }
            if ((records.get(id)?.version ?? 0) !== version) return false;
            records.set(id, next);
            return true;
          }),
          // A write is an action a step can die after, as any other.
          (wrote) =>
            wrote ? Effect.as(counted(`write v${next.version}`), true) : Effect.succeed(false),
        ),
      owing: Effect.suspend(() => owing),
    },
    ended: (id, outcome, job) =>
      act(
        `ended ${id}`,
        Effect.andThen(
          Effect.sync(() => void ended.push([id, outcome])),
          end(id, outcome, job),
        ),
      ),
    extended: (id, ms) => act(`extended ${id} ${ms}`, Effect.void),
  };
  const run = make(runDeps);
  /** The queue's adapter over the same world: its lock and records the run's own. */
  const adapter = makeAdapter({
    place: PLACE,
    repo: REPO,
    repoNodeId: runDeps.repoNodeId,
    runs: runDeps.runs,
    runner: front,
    lock,
    stacks: runDeps.records,
    github: { ...runDeps.github, pullRequest, stackLayers },
    // A stack's run moves branches only by the one update (`endDeps.git`), never one alone.
    gitData: {
      ...runDeps.gitData,
      ...endDeps.git,
      forceUpdateBranch: () => Effect.die("a stack's run moves no branch alone"),
    },
    hasKey: runDeps.hasKey,
    onPlan: runDeps.onPlan,
    job: runDeps.job,
    finished: endDeps.finished,
    asked: () => Effect.void,
    extended: runDeps.extended,
    history: runDeps.history,
  });
  /** The runs not settled, as the store's `owing` lists them. */
  const owing = Effect.sync(() => [...records].filter(([, r]) => !settled(r)).map(([id]) => id));
  const take = (d: Delivered) =>
    dispatch([consumer({ runner: front, delivered: run.delivered, started: run.started })])(
      runner.message(d),
    );
  /** Layer `pr`'s job, delivered as `ending`. */
  const deliver = (pr: number, ending: Runner.Result, id = ID) =>
    take(runner.delivery(rid(pr, id), ending, null, METERED));
  const restacks = (id = ID) =>
    [...refs.keys()].filter((r) => r.startsWith(`refs/mergeloop/restack/${jobHash(id)}/`));
  const starts = () => runner.calls.filter((c) => c.startsWith("start"));
  /** The layers' jobs the runner holds and still runs. */
  /** The runner forgets layer `pr`'s job, as one it never ran. */
  const forget = (pr: number, id = ID) => {
    runner.held.delete(runner.find(rid(pr, id)).key);
  };
  const running = () =>
    [...runner.held.values()]
      .filter((h) => h.state === "Running:working")
      .map((h) => h.request.requesterId);
  return {
    /** Whether the stack left the queue: set, GitHub reads its PRs closed. */
    queue,
    /** Each run counted: its key, and how many layers were asked before it. */
    runsCounted,
    /** Each run taken back, by its key. */
    takenBack,
    /** Whether the plan's store is down: each count fails, or each take-back. */
    counts,
    privately,
    runner,
    front,
    invalid,
    adapter,
    refs,
    log,
    refusing,
    limit,
    records,
    jobs,
    ended,
    made,
    titles,
    noKey: () => {
      keyed = false;
    },
    finished,
    updates,
    faults,
    failTells: (n: number) => {
      tellFails = n;
    },
    spent,
    recorded,
    told,
    reads,
    run,
    exclusively: lock.exclusively,
    take,
    deliver,
    restacks,
    starts,
    running,
    forget,
    owing,
    actions: () => actions,
    killAt: (n: number) => {
      killAt = n;
    },
    closeWhen: (f: (what: string) => boolean) => {
      closeWhen = f;
    },
    /** The deployment's sandbox switched off, or on: as each alarm's port is built. */
    switched: (on: boolean) => {
      switchOn = on;
    },
    killWhen: (f: (what: string) => boolean) => {
      killWhen = f;
    },
    outside: (n: number) => {
      outsider = n;
    },
    onPlan: (p: boolean) => {
      plan = p;
    },
  };
};

/** A request the runner holds, as its requester asks it: its tag the front's. */
export const untagged = (r: Job.Request): Front.Asked => {
  const { requesterTag: _, ...asked } = r;
  return asked as Front.Asked;
};
