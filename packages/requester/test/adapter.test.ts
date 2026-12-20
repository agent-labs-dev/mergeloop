// The queue's sandbox over the job runner, for a job on one PR: what it asks the runner, what it
// answers at once, what it stops, and how it takes a delivered attempt back to the queue.
import { beforeEach, describe, expect, it } from "@effect/vitest";
import { type Metered, RepoName, Trailers } from "@mergeloop/core";
import {
  GitHubBudgetExceeded,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
} from "@mergeloop/github";
import type { JobEvent } from "@mergeloop/protocol";
import type { JobResult, SandboxJob } from "@mergeloop/queue";
import { Job, Runner } from "@mergeloop/sandbox";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import {
  DELIVERY_MARGIN_MS,
  type Deps,
  EARLIER_KEPT,
  JOB_WAIT_MS,
  make,
  noKey,
  type Spent,
} from "../src/adapter.ts";
import { consumer, dispatch } from "../src/consumer.ts";
import { type Delivered, OFF } from "../src/contract.ts";
import { memoryJobLock } from "../src/jobLock.ts";
import { FIRST, names, type Place, requesterIdOf, runKeyOf } from "../src/request.ts";
import { RETITLED } from "../src/result.ts";
import { memoryStackRecords } from "../src/stackRun.ts";
import { FakeRunner } from "./fakeRunner.ts";
import {
  BASE,
  failure,
  fixJob,
  HEAD,
  NEW,
  output,
  PLACE,
  rebaseJob,
  recheckJob,
  settings,
  TRUNK_SHA,
  unfinished,
} from "./support.ts";

/** A whole meter of an attempt, as the runner delivers it. */
const METERED: Metered.Summary = {
  unit: "usd",
  amount: 1,
  tokens: { input: 10, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 5 },
  model: "claude-x",
  refusals: 0,
  responses: 1,
  cut: 0,
};

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
/** The PR behind its trunk: what `behind` answers by default. */
const ON_TRUNK = `${TRUNK_SHA}..${HEAD}`;
/** The queue job every test's job is, and its requests' ids at the runner. */
const ID = "R/main/1/1/0";
const RID = requesterIdOf(ID, FIRST);
/** When the queue recorded each test's job, as no clock of a test's starts. */
const STARTED_AT = 1_800_000_000_000;
/** The requester's clock in every test: a second into the job, unless a test moves it. */
let now = STARTED_AT + 1_000;
beforeEach(() => {
  now = STARTED_AT + 1_000;
});
/** `e` with the wall clock standing at `now`. */
const atNow = <A, E>(e: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Clock.clockWith((under) => {
    const nanos = BigInt(now) * 1_000_000n;
    const fixed: Clock.Clock = {
      currentTimeMillisUnsafe: () => now,
      currentTimeMillis: Effect.sync(() => now),
      currentTimeNanosUnsafe: () => nanos,
      currentTimeNanos: Effect.succeed(nanos),
      monotonicTimeNanosUnsafe: () => under.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: under.monotonicTimeNanos,
      sleep: (duration) => under.sleep(duration),
    };
    return Effect.provideService(e, Clock.Clock, fixed);
  });
/** A branch deleted on GitHub: reading it is not found. */
const GONE = "gone";
const BEFORE_FIX = requesterIdOf(ID, { beforeFix: true, merge: false });
const MERGE = requesterIdOf(ID, { beforeFix: false, merge: true });
const RECHECK_COMMIT = "9".repeat(40);
/** An earlier try's re-check commit. */
const EARLIER = "8".repeat(40);

/** What a commit on the branch is made of, past a re-check's own: its parents, tree, message. */
type Made = { parents?: Array<string>; tree?: string; message?: string };

/**
 * The plan's store down, as the billing service raises it: another class than the queue's, under
 * the same tag.
 */
class Unavailable extends Data.TaggedError("BillingUnavailable")<{ readonly reason: string }> {}

/** The adapter over a fake runner, and what it did. */
const world = (
  o: {
    behind?: ReadonlyArray<string>;
    keyed?: boolean;
    /** The providers whose credential is a ChatGPT login; each ask of one is logged. */
    plan?: ReadonlyArray<string>;
    /** The read of whether a credential is a ChatGPT login fails. */
    planFails?: boolean;
    moveFails?: boolean;
    /** The move meets GitHub's rate limit, or the call's own budget of requests. */
    moveLimited?: "rate" | "budget";
    /** `behind` answers GitHub's 404 for these `base..head`: unrelated histories. */
    unrelated?: ReadonlyArray<string>;
    /** As the move is made, an earlier try's commit, or one like it, is on the branch already. */
    movedFirst?: Made;
    /** Where a delivery's step waits, as if on GitHub: at its merge's record, at the branch read. */
    pause?: (at: "again" | "branch" | "merge") => Effect.Effect<void>;
    place?: Place;
    /** The tag of the front the adapter is built over: the queue's unless a test says. */
    tag?: string;
    /** The plan's store is down: a job's fair-use count fails. */
    countFails?: boolean;
    /** The plan's store is down as a count is taken back. */
    takeBackFails?: boolean;
    /** The plan's store is down as this run's count, by its key, is taken back. */
    takeBackFailsOf?: string;
    /** The job's row cannot record what its runner is about to be asked. */
    askedFails?: boolean;
    /** GitHub fails to read the trunk's rules. */
    rulesFail?: boolean;
    /** The PR left the queue: GitHub reads it closed. */
    left?: boolean;
    /** How else GitHub reads the PR now: its label off, retargeted, a layer of a stack, or gone. */
    now?: "unlabeled" | "retargeted" | "stacked" | "gone";
    /** The trunk's head as GitHub has it now, if not where the job was asked. */
    trunkNow?: string;
    /** The queue fails to extend a job this many times, as a step that dies before it does. */
    extendFails?: number;
    /** The job's deadline as the queue's record has it, if not its wait from its start. */
    deadline?: number;
    /** Whether a job may start: the deployment's sandbox switched on, by default. */
    starts?: boolean;
    /** A stack's run's record cannot be read. */
    stackReadFails?: boolean;
    /** The queue's row of a job cannot be read. */
    jobReadFails?: boolean;
  } = {},
) => {
  const log: Array<string> = [];
  const runner = new FakeRunner(log, o.tag);
  /** Whether the plan's store is down as a run is counted. */
  const counts = { down: o.countFails === true };
  let extendFails = o.extendFails ?? 0;
  /** Each run counted: its key, and how many runner calls came before it. */
  const counted: Array<[string, number]> = [];
  /** Each run taken back, by its key, and why. */
  const takenBack: Array<[string, string]> = [];
  /** Whether each count and take-back was told of a private repo. */
  const privately: Array<[string, boolean]> = [];
  const jobs = new Map<
    string,
    { spec: SandboxJob; open: boolean; startedAt: number; deadline: number; asked?: string }
  >();
  const finished: Array<[string, JobResult]> = [];
  const recorded: Array<[number, ReadonlyArray<JobEvent>, string]> = [];
  const spent: Array<Spent> = [];
  const titles: Array<string> = [];
  /** The commits made here or put on the branch, by sha; any other is someone else's. */
  const made = new Map<string, { parents: Array<string>; tree: string; message: string }>();
  const commitOf = (sha: string) =>
    made.get(sha) ?? { parents: ["0".repeat(40)], tree: `tree-of-${sha}`, message: "theirs" };
  /** Puts a commit at `sha` on the branch: by default, a re-check's own on `HEAD`. */
  const put = (sha: string, m: Made = {}) => {
    made.set(sha, {
      parents: m.parents ?? [HEAD],
      tree: m.tree ?? `tree-of-${HEAD}`,
      message: m.message ?? Trailers.RECHECK_MESSAGE,
    });
    branch = sha;
  };
  let branch = HEAD;
  const deps: Deps = {
    place: o.place ?? PLACE,
    repo: REPO,
    // The repo's node id: the first part of each queue job's id (`ID`).
    repoNodeId: Effect.succeed("R"),
    lock: memoryJobLock(),
    ...(o.starts === undefined ? {} : { starts: o.starts }),
    stacks: (() => {
      const stacks = memoryStackRecords();
      return o.stackReadFails === true
        ? { ...stacks, read: () => Effect.fail(new Error("the object's store is down")) }
        : stacks;
    })(),
    runner: {
      ...runner.port,
      // A merge's start, on its way to the runner.
      start: (r) =>
        Effect.andThen(
          r.requesterId.endsWith("~merge") && o.pause !== undefined
            ? o.pause("merge")
            : Effect.void,
          runner.port.start(r),
        ),
    },
    github: {
      // The PR as GitHub reads it: open on the trunk and labeled, unless the test says it left.
      pullRequest: (_, number) =>
        o.now === "gone"
          ? Effect.fail(new GitHubNotFound({ what: `#${number}` }))
          : Effect.succeed({
              number,
              state: o.left === true ? "CLOSED" : "OPEN",
              isCrossRepository: false,
              headRefName: `pr-${number}`,
              baseRefName: o.now === "retargeted" ? "release" : "main",
              stack:
                o.now === "stacked"
                  ? Option.some({ number: 9, baseRefName: "main" })
                  : Option.none(),
              labels: o.now === "unlabeled" ? [] : ["mergeloop"],
            } as never),
      stackLayers: () => Effect.die("a PR not stacked reads no stack"),
      behind: (_, base, head) =>
        (o.unrelated ?? []).includes(`${base}..${head}`)
          ? Effect.fail(new GitHubNotFound({ what: "compare" }))
          : Effect.sync(() => (o.behind ?? [ON_TRUNK]).includes(`${base}..${head}`)),
      branchRules: () =>
        o.rulesFail === true
          ? Effect.fail(new GitHubFailed({ reason: "502" }))
          : Effect.succeed({
              checks: [],
              strict: false,
              mergeMethods: ["squash", "merge", "rebase"],
            } as never),
      branchSha: (_, name) =>
        Effect.andThen(
          name === "main" || o.pause === undefined ? Effect.void : o.pause("branch"),
          Effect.suspend(() =>
            name !== "main" && branch === GONE
              ? Effect.fail(new GitHubNotFound({ what: `branch ${name}` }))
              : Effect.succeed(name === "main" ? (o.trunkNow ?? TRUNK_SHA) : branch),
          ),
        ),
      commitTree: (_, sha) => Effect.sync(() => commitOf(sha).tree),
      commit: (_, sha) => Effect.sync(() => commitOf(sha)),
    },
    gitData: {
      createCommit: (_, message, tree, ps) =>
        Effect.sync(() => {
          log.push(`commit ${message.split("\n")[0]} ${tree} ${ps.join(",")}`);
          made.set(RECHECK_COMMIT, { parents: [...ps], tree, message });
          return RECHECK_COMMIT;
        }),
      forceUpdateBranch: (_, name, before, after) =>
        Effect.suspend((): Effect.Effect<void, GitHubFailed | GitHubRateLimited> => {
          if (o.moveLimited === "rate")
            return Effect.fail(new GitHubRateLimited({ until: DateTime.makeUnsafe(0) }));
          if (o.moveLimited === "budget") return Effect.fail(new GitHubBudgetExceeded(1));
          if (o.movedFirst !== undefined) put(EARLIER, o.movedFirst);
          // GitHub moves the branch only from the head the move expects.
          if (o.moveFails === true || branch !== before)
            return Effect.fail(new GitHubFailed({ reason: "refused" }));
          log.push(`move ${name} ${before}->${after}`);
          branch = after;
          return Effect.void;
        }),
      setTitle: (_, __, title) => Effect.sync(() => void titles.push(title)),
      updateBranches: () => Effect.die("a one-PR job moves no stack"),
      createRef: () => Effect.die("a one-PR job makes no restack ref"),
      deleteRef: () => Effect.die("a one-PR job makes no restack ref"),
    },
    hasKey: () => Effect.succeed(o.keyed ?? true),
    onPlan: (provider) =>
      Effect.suspend(() => {
        log.push(`on plan? ${provider}`);
        return o.planFails === true
          ? Effect.fail(new Error("the vault is down"))
          : Effect.succeed((o.plan ?? []).includes(provider));
      }),
    extended: (id, until) =>
      Effect.suspend(() => {
        if (extendFails > 0) {
          extendFails -= 1;
          return Effect.fail(new Error("the step died"));
        }
        log.push(`extended ${id} ${until}`);
        return Effect.void;
      }),
    job: (named) =>
      o.jobReadFails === true
        ? Effect.fail(new Error("the object's store is down"))
        : Effect.sync(() =>
            Option.fromNullishOr(
              [...jobs.entries()]
                .filter(([id]) => names(named, id))
                .map(([id, j]) => ({ id, ...j }))[0],
            ),
          ),
    // What its runner is about to be asked, on the job's row while it is open, as the queue's.
    asked: (id, requesterId) =>
      o.askedFails === true
        ? Effect.fail(new Unavailable({ reason: "the job's row cannot be written" }))
        : Effect.sync(() => {
            log.push(`asked ${id} ${requesterId ?? "none"}`);
            const j = jobs.get(id);
            if (j === undefined || !j.open) return;
            if (requesterId === undefined) delete j.asked;
            else j.asked = requesterId;
          }),
    finished: (id, result) =>
      Effect.sync(() => {
        log.push(`finished ${id}`);
        finished.push([id, result]);
        const j = jobs.get(id);
        if (j !== undefined) j.open = false;
      }),
    runs: {
      counted: (run, isPrivate) =>
        Effect.suspend(() =>
          counts.down
            ? Effect.fail(new Unavailable({ reason: "the plan's store is down" }))
            : Effect.sync(() => {
                counted.push([run, runner.calls.length]);
                privately.push(["counted", isPrivate]);
              }),
        ),
      takenBack: (run, isPrivate, why) =>
        o.takeBackFails === true || o.takeBackFailsOf === run
          ? Effect.fail(new Unavailable({ reason: "the plan's store is down" }))
          : Effect.sync(() => {
              takenBack.push([run, why]);
              privately.push(["takenBack", isPrivate]);
            }),
    },
    history: {
      record: (pr, events, key) =>
        Effect.andThen(
          key.endsWith(":again") && o.pause !== undefined ? o.pause("again") : Effect.void,
          Effect.sync(() => {
            log.push(`record ${key}`);
            recorded.push([pr, events, key]);
          }),
        ),
      spent: (s) =>
        Effect.sync(() => {
          log.push(`spent ${s.jobKey} ${s.attempt}`);
          spent.push(s);
        }),
    },
  };
  const adapter = make(deps);
  return {
    counted,
    takenBack,
    privately,
    counts,
    runner,
    adapter,
    jobs,
    finished,
    recorded,
    spent,
    titles,
    log,
    /** The queue holds `job`, open, as it is about to ask the runner for it. */
    record: (job: SandboxJob) =>
      jobs.set(job.id, {
        spec: job,
        open: true,
        startedAt: STARTED_AT,
        deadline: o.deadline ?? STARTED_AT + JOB_WAIT_MS,
      }),
    /** Asks `job` of the runner, as the queue's step does: its exit. */
    start: (job: SandboxJob) => exitOf(adapter.sandbox.start(job)),
    /** The queue holds `job`, open, and asked the runner for it. */
    open: (job: SandboxJob) =>
      run(
        Effect.andThen(
          Effect.sync(() =>
            jobs.set(job.id, {
              spec: job,
              open: true,
              startedAt: STARTED_AT,
              deadline: o.deadline ?? STARTED_AT + JOB_WAIT_MS,
            }),
          ),
          adapter.sandbox.start(job),
        ),
      ),
    /** Another's commit, of a tree of its own, on the branch. */
    setBranch: (b: string) => (branch = b),
    /** The PR's branch deleted. */
    deleteBranch: () => (branch = GONE),
    /** The branch moves to a re-check's own commit, as a try before this one made, or one like it. */
    ownRecheck: (m: Made = {}) => put(RECHECK_COMMIT, m),
  };
};

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(atNow(e));

/**
 * `d` told by the runner, and its message consumed, as the platform hands the runner's message to
 * the requester: what was a pushed delivery before.
 */
const take = (w: ReturnType<typeof world>, d: Delivered) =>
  Effect.gen(function* () {
    w.runner.told.set(`${yield* Job.keyOf(d.who)}#${d.attempt}`, d);
    return yield* dispatch([
      consumer({
        runner: w.runner.port,
        delivered: w.adapter.delivered,
        started: w.adapter.started,
      }),
    ])(w.runner.message(d));
  });
const exitOf = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromiseExit(atNow(e));

/** The reason of the `SandboxNotYet` a start failed with; fails the test on anything else. */
const notYetOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    const err = (e as { cause?: unknown }).cause ?? e;
    const found = [err, e].find((x) => (x as { _tag?: string })?._tag === "SandboxNotYet");
    if (found !== undefined) return (found as { reason: string }).reason;
    throw e;
  }
  throw new Error("the start did not fail");
};

describe("a job's start", () => {
  it("of a rebase behind its trunk asks the runner for it, onto the trunk's head, and a replay attaches to it", async () => {
    const w = world();
    const job = rebaseJob();
    expect(await w.open(job)).toBeUndefined();
    expect(await run(w.adapter.sandbox.start(job))).toBeUndefined();
    expect(w.runner.calls).toEqual([`start ${RID}`]);
    expect(w.runner.request(RID)).toMatchObject({
      task: "rebase",
      update: "either",
      trunkSha: TRUNK_SHA,
    });
  });

  it("a request the runner refuses as no job's: the start fails, saying so, and no runner is reached", async () => {
    const w = world({ place: { ...PLACE, installationId: 0 } });
    const job = rebaseJob();
    const failed = await w.open(job).then(
      () => undefined,
      (e) => (e as { cause?: unknown }).cause ?? e,
    );
    expect(failed).toMatchObject({
      _tag: "SandboxError",
      reason: "the job runner refused the request: who asked",
    });
    expect(w.runner.calls).toEqual([]);
  });

  it("of a rebase reads the trunk's head as GitHub has it now, not the one the queue read", async () => {
    const w = world();
    await w.open({ ...rebaseJob(), trunkSha: "1".repeat(40) });
    expect(w.runner.request(RID)).toMatchObject({ trunkSha: TRUNK_SHA });
  });

  it("the runner still taking it: not yet, asked again by the same id, attached once it went through", async () => {
    const w = world();
    w.runner.startsIn = "Accepting";
    expect(await notYetOf(w.open(rebaseJob()))).toBe("the sandbox is still taking the job");
    for (const state of ["Accepting", "Leased"] as const) {
      w.runner.find(RID).state = state;
      // Its status says so, as after an eviction lost the start's answer: never a second start.
      expect(await notYetOf(run(w.adapter.sandbox.start(rebaseJob())))).toBe(
        "the sandbox is still taking the job",
      );
    }
    w.runner.goesThrough(RID);
    expect(await run(w.adapter.sandbox.start(rebaseJob()))).toBeUndefined();
    expect(w.runner.calls).toEqual([`start ${RID}`]);
    expect(w.runner.began).toBe(1);
  });

  it("the runner still taking it rolls back: the start asked again begins the one job", async () => {
    const w = world();
    w.runner.startsIn = "Accepting";
    await notYetOf(w.open(rebaseJob()));
    w.runner.rollsBack(RID);
    w.runner.startsIn = "Running:working";
    expect(await run(w.adapter.sandbox.start(rebaseJob()))).toBeUndefined();
    expect(w.runner.calls).toEqual([`start ${RID}`, `start ${RID}`]);
    // One job at a time: the first never was, the second runs.
    expect(w.runner.began).toBe(2);
    expect(w.runner.find(RID).state).toBe("Running:working");
  });

  it("of a fix the runner is still taking: not yet, with its reason, whatever asked", async () => {
    const w = world({ behind: [] });
    w.runner.startsIn = "Accepting";
    expect(await notYetOf(w.open(fixJob()))).toBe("the sandbox is still taking the job");
    const behind = world({ behind: [`${BASE}..${HEAD}`] });
    behind.runner.startsIn = "Accepting";
    expect(await notYetOf(behind.open(fixJob()))).toBe("the sandbox is still taking the job");
  });

  it("of a fix whose workspace has no key for its agent fails it at once, as the Rust's", async () => {
    const w = world({ keyed: false, behind: [] });
    expect(await w.open(fixJob())).toEqual({
      kind: "event",
      event: { kind: "FixFailed", reason: noKey("anthropic", "https://mergeloop.test/o/settings") },
    });
    expect(noKey("anthropic", "u")).toBe(
      "the workspace has no Anthropic API key for the agent: add one in the dashboard's settings, u",
    );
    expect(w.runner.calls).toEqual([]);
  });

  it("of a fix whose head moved is head moved, before the trunk or the key", async () => {
    const w = world({ keyed: false, behind: [`${BASE}..${HEAD}`] });
    w.setBranch("f".repeat(40));
    expect(await w.open(fixJob())).toEqual({ kind: "event", event: { kind: "HeadMoved" } });
    expect(w.runner.calls).toEqual([]);
  });

  it("of a fix of a PR behind its trunk is a rebase of the fix's head onto the trunk first, before the key", async () => {
    const w = world({ keyed: false, behind: [`${BASE}..${HEAD}`, ON_TRUNK] });
    expect(await w.open(fixJob({ prHead: "e".repeat(40) }))).toBeUndefined();
    expect(w.runner.calls).toEqual([`start ${BEFORE_FIX}`]);
    expect(w.runner.request(BEFORE_FIX)).toMatchObject({
      task: "rebase",
      agent: true,
      expectedHead: HEAD,
    });
  });

  it("of a rebase whose agent runs on a ChatGPT login says so, and the runner takes it", async () => {
    const w = world({ plan: ["openai"] });
    await w.open(rebaseJob({ settings: settings({ provider: "openai", model: "gpt-x" }) }));
    expect(w.log).toContain("on plan? openai");
    const request = w.runner.request(RID);
    expect(request?.settings).toMatchObject({ provider: "openai", onPlan: true });
    expect(Job.decodeRequest(JSON.parse(JSON.stringify(request)))._tag).toBe("Request");
    // Out of time, the same rebase asked again as a merge runs on the same login.
    await run(take(w, w.runner.delivery(RID, failure("DeadlineExceeded", "late"))));
    expect(w.runner.request(MERGE)?.settings).toMatchObject({ onPlan: true });
  });

  it("of a fix says whether its agent runs on a ChatGPT login or an API key", async () => {
    const openai = { settings: settings({ provider: "openai", model: "gpt-x" }) };
    const key = world({ behind: [ON_TRUNK] });
    await key.open(fixJob(openai));
    expect(key.log).toContain("on plan? openai");
    expect(key.runner.request(RID)?.settings).toMatchObject({ provider: "openai", onPlan: false });
    const plan = world({ plan: ["openai"], behind: [ON_TRUNK] });
    await plan.open(fixJob(openai));
    expect(plan.runner.request(RID)?.settings).toMatchObject({ provider: "openai", onPlan: true });
  });

  it("asks of the job's own provider: a ChatGPT login is no plan for another's model", async () => {
    const w = world({ plan: ["openai"], behind: [ON_TRUNK] });
    await w.open(fixJob());
    expect(w.log.filter((l) => l.startsWith("on plan?"))).toEqual(["on plan? anthropic"]);
    const request = w.runner.request(RID);
    expect(request?.settings).toMatchObject({ provider: "anthropic", onPlan: false });
    expect(Job.decodeRequest(JSON.parse(JSON.stringify(request)))._tag).toBe("Request");
  });

  it("whose read of the plan fails is asked again, as a failed read of the key is", async () => {
    for (const job of [rebaseJob(), fixJob()]) {
      const w = world({ planFails: true, behind: [ON_TRUNK] });
      const exit = await exitOf(w.adapter.sandbox.start(job));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxError");
      expect(w.runner.calls).toEqual([]);
    }
  });

  it("of a fix on its base asks for the fix", async () => {
    const w = world({ behind: [ON_TRUNK] });
    await w.open(fixJob());
    expect(w.runner.calls).toEqual([`start ${RID}`]);
    expect(w.runner.request(RID)).toMatchObject({ task: "fix", trunkSha: BASE });
  });

  it("of a re-check commits the head's tree on it and moves the branch, with no runner job", async () => {
    const w = world();
    expect(await w.open(recheckJob())).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: RECHECK_COMMIT },
    });
    expect(w.log).toEqual([
      `commit ${Trailers.RECHECK_MESSAGE.split("\n")[0]} tree-of-${HEAD} ${HEAD}`,
      `move feature ${HEAD}->${RECHECK_COMMIT}`,
    ]);
    expect(w.runner.calls).toEqual([]);
  });

  it("of a re-check replayed after its move finds its own commit: no second commit, never head moved", async () => {
    const w = world();
    await w.open(recheckJob());
    expect(await run(w.adapter.sandbox.start(recheckJob()))).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: RECHECK_COMMIT },
    });
    expect(w.log.filter((l) => l.startsWith("commit"))).toHaveLength(1);
  });

  it("of a re-check started with the branch at an earlier try's commit is that try's", async () => {
    const w = world();
    w.ownRecheck();
    expect(await w.open(recheckJob())).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: RECHECK_COMMIT },
    });
    expect(w.log.filter((l) => l.startsWith("commit"))).toEqual([]);
  });

  it("of a re-check whose move is refused, an earlier try having moved the branch as it ran, is that try's", async () => {
    const w = world({ movedFirst: {} });
    expect(await w.open(recheckJob())).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: EARLIER },
    });
    // The author's commit there instead, as the move is made: head moved.
    const theirs = world({ movedFirst: { message: "wip" } });
    expect(await theirs.open(recheckJob())).toEqual({
      kind: "event",
      event: { kind: "HeadMoved" },
    });
  });

  it("of a re-check whose branch the author moved: head moved; a commit of the head's tree with another message is still theirs", async () => {
    const w = world();
    w.setBranch("f".repeat(40));
    expect(await w.open(recheckJob())).toEqual({ kind: "event", event: { kind: "HeadMoved" } });
    const theirs: Array<Made> = [
      // An empty commit of the author's, on the head.
      { message: "re-run the checks" },
      { message: `${Trailers.RECHECK_MESSAGE}\n` },
      { tree: "another tree" },
      // An amend of the head with its tree: made on the head's parent, not on the head.
      { parents: ["1".repeat(40)] },
      // A merge of the head and another.
      { parents: [HEAD, "1".repeat(40)] },
      { parents: [] },
    ];
    for (const m of theirs) {
      const other = world();
      other.ownRecheck(m);
      expect(await other.open(recheckJob())).toEqual({
        kind: "event",
        event: { kind: "HeadMoved" },
      });
    }
  });

  it("of a re-check whose move fails with the branch where it was is a failure, told by GitHub's reason", async () => {
    const w = world({ moveFails: true });
    expect(await w.open(recheckJob())).toEqual({
      kind: "error",
      reason: "publishing failed: refused",
      agentUnavailable: null,
    });
  });

  it("of a re-check whose move meets the rate limit, or its budget spent, fails the start for now", async () => {
    for (const limited of ["rate", "budget"] as const) {
      const w = world({ moveLimited: limited });
      const exit = await exitOf(w.adapter.sandbox.start(recheckJob()));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxError");
      expect([w.finished, w.log.filter((l) => l.startsWith("move"))]).toEqual([[], []]);
    }
  });

  it("of a fix whose head's history is unrelated to its base brings it up to the trunk first", async () => {
    const w = world({ behind: [], unrelated: [`${BASE}..${HEAD}`] });
    await w.open(fixJob());
    expect(w.runner.request(BEFORE_FIX)).toMatchObject({ task: "rebase" });
  });

  it("of a stack with a fork's PR, its rebase, fix or re-check, or none, two PRs unstacked, or a fork's job, is not ported", async () => {
    const w = world();
    const stacked = (job: SandboxJob, fork = false) =>
      ({
        ...job,
        stacked: true,
        layers: [
          { ...job.layers[0], number: 1, headRefName: "pr-1", isCrossRepository: false },
          { ...job.layers[0], number: 2, headRefName: "pr-2", isCrossRepository: fork },
        ],
      }) as SandboxJob;
    const recheck = { ...fixJob(), task: "recheck", layer: 0, head: "h" } as SandboxJob;
    const notStacked = { ...stacked(rebaseJob()), stacked: false } as SandboxJob;
    const noLayer = { ...rebaseJob(), stacked: true, layers: [] } as SandboxJob;
    for (const job of [
      stacked(rebaseJob(), true),
      stacked(fixJob(), true),
      stacked(recheck, true),
      notStacked,
      noLayer,
      rebaseJob({ fork: true }),
      fixJob({ fork: true }),
    ]) {
      const exit = await exitOf(w.adapter.sandbox.start(job));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("NotPorted");
    }
    // A fork's job asks nothing of its credential.
    expect(w.log.filter((l) => l.startsWith("on plan?"))).toEqual([]);
  });

  it("the runner refuses for now: the queue starts it again", async () => {
    const w = world();
    w.runner.refusing = "AtCapacity";
    const exit = await exitOf(w.adapter.sandbox.start(rebaseJob()));
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxError");
  });

  it("is waited for as long as the runner may take over one request, and its delivery", () => {
    const w = world();
    expect(w.adapter.sandbox.waitsMs).toBe(JOB_WAIT_MS);
    expect(JOB_WAIT_MS).toBe(Runner.JOB_CEILING_MS + DELIVERY_MARGIN_MS);
    expect(DELIVERY_MARGIN_MS).toBeGreaterThan(0);
    expect(Runner.JOB_CEILING_MS).toBeGreaterThanOrEqual(
      Runner.BOOT_MS + Runner.RUN_MS + Runner.PUBLISH_MS + Runner.MOVE_MS,
    );
  });
});

describe("a job's fair-use count", () => {
  it("is taken just before the runner is asked for a rebase, a fix or a rebase before a fix, once however often it is started", async () => {
    for (const [job, behind, asked] of [
      [rebaseJob(), [ON_TRUNK], RID],
      [fixJob(), [ON_TRUNK], RID],
      [fixJob({ prHead: "e".repeat(40) }), [`${BASE}..${HEAD}`, ON_TRUNK], BEFORE_FIX],
    ] as const) {
      const w = world({ behind });
      expect(await w.open(job)).toBeUndefined();
      expect(w.counted).toEqual([[runKeyOf(job.id, asked), 0]]);
      expect(w.runner.calls).toEqual([`start ${asked}`]);
      // A replayed start attaches to the run asked: no second count.
      await w.open(job);
      expect(w.counted).toHaveLength(1);
    }
  });

  it("is taken for each run asked: a rebase out of time asked again as a merge is a run of its own", async () => {
    const w = world();
    await w.open(rebaseJob());
    await run(take(w, w.runner.delivery(RID, failure("DeadlineExceeded", "late"))));
    expect(w.runner.calls).toContain(`start ${MERGE}`);
    expect(w.counted.map(([k]) => k)).toEqual([runKeyOf(ID, RID), runKeyOf(ID, MERGE)]);
    // Two runs, two keys: each of its queue job, and named apart.
    expect(w.counted.map(([k]) => k)).toEqual([`${ID} ${RID}`, `${ID} ${MERGE}`]);
  });

  it("is taken back for the run whose agent the provider would not run, and that run's alone", async () => {
    const w = world();
    await w.open(rebaseJob());
    const ran = unfinished("unavailable", "credit balance is too low");
    await run(take(w, w.runner.delivery(RID, failure("Unfinished"), ran, METERED)));
    expect(w.takenBack).toEqual([[runKeyOf(ID, RID), "not run"]]);
    // A run that failed, or timed out, did its work: nothing is taken back.
    for (const type of ["failed", "timed_out"] as const) {
      const v = world();
      await v.open(rebaseJob());
      await run(
        take(v, v.runner.delivery(RID, failure("Unfinished"), unfinished(type, "x"), METERED)),
      );
      expect(v.takenBack).toEqual([]);
    }
    // Its spend is recorded under the run's key, as billing reads the run's record by it.
    expect(w.spent.map((s) => s.jobKey)).toEqual([runKeyOf(ID, RID)]);
  });

  it("is taken back for a start the runner refused for now, by its answer, differing from the Rust on purpose", async () => {
    for (const refusing of ["AtCapacity", "GitHubUnavailable"] as const) {
      const w = world();
      w.runner.refusing = refusing;
      const exit = await exitOf(w.adapter.sandbox.start(rebaseJob()));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxError");
      expect(w.counted.map(([k]) => k)).toEqual([runKeyOf(ID, RID)]);
      expect(w.takenBack).toEqual([[runKeyOf(ID, RID), "refused"]]);
    }
  });

  it("is left standing when its take-back fails: the refusal still fails the start, the lane is not held", async () => {
    const w = world({ takeBackFails: true });
    w.runner.refusing = "AtCapacity";
    const exit = await exitOf(w.adapter.sandbox.start(rebaseJob()));
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxError");
    expect([w.counted.map(([k]) => k), w.takenBack]).toEqual([[runKeyOf(ID, RID)], []]);
  });

  it("is never taken back for a start the runner accepted, nor one whose answer was lost", async () => {
    const accepted = world();
    await accepted.open(rebaseJob());
    const lost = world();
    lost.runner.answersLost = true;
    await exitOf(lost.adapter.sandbox.start(rebaseJob()));
    for (const w of [accepted, lost]) expect(w.takenBack).toEqual([]);
    expect(lost.counted).toHaveLength(1);
  });

  it("is taken back where the start certainly never reached the runner", async () => {
    for (const how of ["refused as a request", "the runner not found"] as const) {
      const w = world();
      w.record(rebaseJob());
      // Its status read, it holds nothing: then the start itself fails before it is sent.
      w.runner.invalid = how === "refused as a request";
      w.runner.startsUnreached = how === "the runner not found";
      expect(Exit.isFailure(await w.start(rebaseJob())), how).toBe(true);
      expect(
        w.takenBack.map(([k, why]) => [k, why]),
        how,
      ).toEqual([[runKeyOf(ID, RID), "refused"]]);
      // Nothing stays recorded as asked: nothing was sent.
      expect(w.jobs.get(ID)?.asked, how).toBeUndefined();
    }
  });

  it("asks nothing of a runner it cannot reach for a job never asked: as any start, uncounted", async () => {
    const w = world();
    w.record(rebaseJob());
    w.runner.down = true;
    const exit = await w.start(rebaseJob());
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxError");
    expect([w.counted, w.takenBack]).toEqual([[], []]);
  });

  it("is not yet for a job asked whose runner cannot be reached: the same job, kept", async () => {
    const w = world();
    w.record(rebaseJob());
    w.runner.answersLost = true;
    expect(JSON.stringify(await w.start(rebaseJob()))).toContain("SandboxNotYet");
    w.runner.answersLost = false;
    expect(w.jobs.get(ID)?.asked).toBe(RID);
    w.runner.down = true;
    for (let i = 0; i < 3; i++)
      expect(JSON.stringify(await w.start(rebaseJob()))).toContain("SandboxNotYet");
    w.runner.down = false;
    expect(Exit.isSuccess(await w.start(rebaseJob()))).toBe(true);
    expect([w.counted.map(([k]) => k), w.takenBack]).toEqual([[runKeyOf(ID, RID)], []]);
  });

  it("takes back nothing for a fresh start that asks nothing", async () => {
    // On its trunk already: the rebase asks no runner.
    const w = world({ behind: [] });
    await w.open(rebaseJob());
    expect([w.counted, w.takenBack]).toEqual([[], []]);
  });

  it("takes back an earlier ask's count, lost before the runner had it, as a replay asks nothing", async () => {
    for (const isPrivate of [false, true]) {
      const w = world();
      const job = rebaseJob({ private: isPrivate });
      w.record(job);
      w.runner.startsLost = 1;
      expect(JSON.stringify(await w.start(job))).toContain("SandboxNotYet");
      // Replayed, the runner holds nothing, and the branch is on its trunk now: no ask.
      w.setBranch(TRUNK_SHA);
      const exit = await w.start(job);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(w.takenBack).toEqual([[runKeyOf(ID, RID), "not held"]]);
      expect(w.privately.at(-1)).toEqual(["takenBack", isPrivate]);
      expect(w.jobs.get(ID)?.asked).toBeUndefined();
    }
  });

  it("takes back the other variant's count when a fix's replay asks as the plain fix", async () => {
    const behind = [`${BASE}..${HEAD}`];
    const w = world({ behind });
    const job = fixJob();
    w.record(job);
    // Behind its trunk: asked as the rebase before the fix, its start lost on the way there.
    w.runner.startsLost = 1;
    expect(JSON.stringify(await w.start(job))).toContain("SandboxNotYet");
    expect(w.jobs.get(ID)?.asked).toBe(BEFORE_FIX);
    // Replayed, its read of the trunk now says it is on it: asked as the plain fix, taken.
    behind.length = 0;
    expect(Exit.isSuccess(await w.start(job))).toBe(true);
    expect(w.jobs.get(ID)?.asked).toBe(RID);
    // Two asks, one run: the rebase's count, never sent, goes.
    expect(w.counted.map(([k]) => k)).toEqual([runKeyOf(ID, BEFORE_FIX), runKeyOf(ID, RID)]);
    expect(w.takenBack).toEqual([[runKeyOf(ID, BEFORE_FIX), "not held"]]);
  });

  it("is taken back once, its record cleared once, as the same request asked again is refused", async () => {
    const w = world();
    w.record(rebaseJob());
    w.runner.startsLost = 1;
    expect(JSON.stringify(await w.start(rebaseJob()))).toContain("SandboxNotYet");
    // Replayed, the runner holds nothing; asked again as the same request, it refuses for now.
    w.runner.refusing = "AtCapacity";
    expect(Exit.isFailure(await w.start(rebaseJob()))).toBe(true);
    expect(w.takenBack).toEqual([[runKeyOf(ID, RID), "refused"]]);
    expect(w.log.filter((l) => l === `asked ${ID} none`)).toHaveLength(1);
    expect(w.jobs.get(ID)?.asked).toBeUndefined();
  });

  it("stays recorded while its take-back fails, and a later start takes it back", async () => {
    const o = { takeBackFails: false };
    const w = world(o);
    w.record(rebaseJob());
    w.runner.startsLost = 1;
    expect(JSON.stringify(await w.start(rebaseJob()))).toContain("SandboxNotYet");
    // Replayed, the runner holds nothing and nothing is asked, but the plan's store is down.
    w.setBranch(TRUNK_SHA);
    o.takeBackFails = true;
    expect(Exit.isSuccess(await w.start(rebaseJob()))).toBe(true);
    expect([w.takenBack, w.jobs.get(ID)?.asked]).toEqual([[], RID]);
    // Up again: the next start takes it back, and only then is its record cleared.
    o.takeBackFails = false;
    expect(Exit.isSuccess(await w.start(rebaseJob()))).toBe(true);
    expect([w.takenBack, w.jobs.get(ID)?.asked]).toEqual([
      [[runKeyOf(ID, RID), "not held"]],
      undefined,
    ]);
  });

  it("stays recorded while the take-back of a refusal fails, for a later start to take back", async () => {
    const o = { takeBackFails: true };
    const w = world(o);
    w.record(rebaseJob());
    w.runner.refusing = "AtCapacity";
    expect(Exit.isFailure(await w.start(rebaseJob()))).toBe(true);
    expect([w.takenBack, w.jobs.get(ID)?.asked]).toEqual([[], RID]);
    o.takeBackFails = false;
    w.runner.refusing = undefined;
    w.setBranch(TRUNK_SHA);
    expect(Exit.isSuccess(await w.start(rebaseJob()))).toBe(true);
    expect([w.takenBack, w.jobs.get(ID)?.asked]).toEqual([
      [[runKeyOf(ID, RID), "not held"]],
      undefined,
    ]);
  });

  it("asks nothing and takes its count back where the job's row cannot record the ask", async () => {
    const w = world({ askedFails: true });
    w.record(rebaseJob());
    expect(Exit.isFailure(await w.start(rebaseJob()))).toBe(true);
    expect(w.counted.map(([k]) => k)).toEqual([runKeyOf(ID, RID)]);
    expect(w.takenBack).toEqual([[runKeyOf(ID, RID), "refused"]]);
    expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([]);
  });

  it("asks nothing new while the earlier variant's count cannot be taken back: not yet, the row keeping it", async () => {
    const behind = [`${BASE}..${HEAD}`];
    const o = { behind, takeBackFailsOf: runKeyOf(ID, BEFORE_FIX) as string | undefined };
    const w = world(o);
    const job = fixJob();
    w.record(job);
    w.runner.startsLost = 1;
    expect(JSON.stringify(await w.start(job))).toContain("SandboxNotYet");
    // Replayed as the plain fix: the rebase's count is to go first, and cannot yet.
    behind.length = 0;
    const exit = await w.start(job);
    expect(JSON.stringify(exit)).toContain("SandboxNotYet");
    expect(JSON.stringify(exit)).toContain(EARLIER_KEPT);
    expect(w.counted.map(([k]) => k)).toEqual([runKeyOf(ID, BEFORE_FIX)]);
    expect(w.runner.calls.filter((c) => c === `start ${RID}`)).toEqual([]);
    expect(w.jobs.get(ID)?.asked).toBe(BEFORE_FIX);
    // Once it can: the rebase's count back first, then the fix counted, asked and recorded.
    o.takeBackFailsOf = undefined;
    expect(Exit.isSuccess(await w.start(job))).toBe(true);
    expect(w.takenBack).toEqual([[runKeyOf(ID, BEFORE_FIX), "not held"]]);
    expect(w.counted.map(([k]) => k)).toEqual([runKeyOf(ID, BEFORE_FIX), runKeyOf(ID, RID)]);
    expect(w.jobs.get(ID)?.asked).toBe(RID);
  });

  it("is taken back once where the same request's replay cannot record its ask", async () => {
    const o = { askedFails: false };
    const w = world(o);
    w.record(rebaseJob());
    w.runner.startsLost = 1;
    expect(JSON.stringify(await w.start(rebaseJob()))).toContain("SandboxNotYet");
    o.askedFails = true;
    expect(Exit.isFailure(await w.start(rebaseJob()))).toBe(true);
    expect(w.takenBack).toEqual([[runKeyOf(ID, RID), "refused"]]);
  });

  it("is kept as its job ends where one of its runners cannot say what it holds", async () => {
    const w = world();
    w.record(rebaseJob());
    w.runner.startsLost = 1;
    expect(JSON.stringify(await w.start(rebaseJob()))).toContain("SandboxNotYet");
    // One of the job's runners not reached, the others holding nothing: it may have run.
    w.runner.statusesLost = 1;
    await run(w.adapter.sandbox.cancel(ID));
    expect(w.takenBack).toEqual([]);
  });

  it("is taken back as its job ends without a run, its runner holding none; kept if it cannot say", async () => {
    for (const reachable of [true, false])
      for (const isPrivate of [false, true]) {
        const w = world();
        const job = rebaseJob({ private: isPrivate });
        w.record(job);
        w.runner.startsLost = 1;
        expect(JSON.stringify(await w.start(job))).toContain("SandboxNotYet");
        // Unlabelled before the replay: the queue ends the job, and asks its runner to stop.
        w.runner.down = !reachable;
        await run(w.adapter.sandbox.cancel(ID));
        expect(w.takenBack, `${reachable}`).toEqual(
          reachable ? [[runKeyOf(ID, RID), "not held"]] : [],
        );
        if (reachable) expect(w.privately.at(-1)).toEqual(["takenBack", isPrivate]);
      }
  });

  it("is taken back once as its job is about to end, no runner holding it; asked again, counted again", async () => {
    for (const isPrivate of [false, true]) {
      const w = world();
      const job = rebaseJob({ private: isPrivate });
      w.record(job);
      w.runner.startsLost = 1;
      expect(JSON.stringify(await w.start(job))).toContain("SandboxNotYet");
      await run(w.adapter.sandbox.ending(ID));
      expect(w.takenBack).toEqual([[runKeyOf(ID, RID), "not held"]]);
      expect(w.privately.at(-1)).toEqual(["takenBack", isPrivate]);
      expect(w.jobs.get(ID)?.asked).toBeUndefined();
      // Cut before the ending committed: replayed, nothing more is taken back.
      await run(w.adapter.sandbox.ending(ID));
      expect(w.takenBack).toHaveLength(1);
      // Its PR queued again instead: the start that follows counts its run again, and asks it.
      expect(Exit.isSuccess(await w.start(job))).toBe(true);
      expect(w.counted.map(([k]) => k)).toEqual([runKeyOf(ID, RID), runKeyOf(ID, RID)]);
      expect(w.jobs.get(ID)?.asked).toBe(RID);
    }
  });

  it("is kept as its job is about to end where a runner holds it, cannot say, or has delivered it", async () => {
    for (const how of ["held", "unreachable", "delivered"] as const) {
      const w = world();
      w.record(rebaseJob());
      if (how === "held") {
        // Taken: the runner holds the run.
        expect(Exit.isSuccess(await w.start(rebaseJob()))).toBe(true);
      } else {
        w.runner.startsLost = 1;
        expect(JSON.stringify(await w.start(rebaseJob()))).toContain("SandboxNotYet");
      }
      w.runner.down = how === "unreachable";
      const job = w.jobs.get(ID);
      if (how === "delivered" && job !== undefined) job.open = false;
      // Never failing, whatever it could not settle: the job ends all the same.
      expect(Exit.isSuccess(await exitOf(w.adapter.sandbox.ending(ID))), how).toBe(true);
      expect(w.takenBack, how).toEqual([]);
      expect(w.jobs.get(ID)?.asked, how).toBe(RID);
    }
  });

  it("is kept, and recorded, as its job is about to end while its take-back fails", async () => {
    const o = { takeBackFails: false };
    const w = world(o);
    w.record(rebaseJob());
    w.runner.startsLost = 1;
    expect(JSON.stringify(await w.start(rebaseJob()))).toContain("SandboxNotYet");
    o.takeBackFails = true;
    expect(Exit.isSuccess(await exitOf(w.adapter.sandbox.ending(ID)))).toBe(true);
    expect([w.takenBack, w.jobs.get(ID)?.asked]).toEqual([[], RID]);
  });

  it("tells once, by its job alone, a recorded ask whose count it could not settle; nothing else", async () => {
    /** What `e` logged: its warnings, as logfmt lines. */
    const warned = async (e: Effect.Effect<void>) => {
      const logs: Array<string> = [];
      await run(
        e.pipe(
          Effect.provide(
            Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
          ),
        ),
      );
      return logs.filter((l) => l.includes("level=WARN"));
    };
    for (const how of ["unanswered", "take-back fails", "held", "nothing asked"] as const)
      for (const op of ["ending", "cancel"] as const) {
        const o = { takeBackFails: false };
        const w = world(o);
        w.record(rebaseJob());
        if (how === "held") expect(Exit.isSuccess(await w.start(rebaseJob()))).toBe(true);
        else if (how !== "nothing asked") {
          w.runner.startsLost = 1;
          expect(JSON.stringify(await w.start(rebaseJob()))).toContain("SandboxNotYet");
        }
        w.runner.down = how === "unanswered";
        // Held, its cancel not reaching it: still held, its count right.
        w.runner.cancelsLost = how === "held" ? 4 : 0;
        o.takeBackFails = how === "take-back fails";
        const logs = await warned(w.adapter.sandbox[op](ID));
        const label = `${how} ${op}`;
        if (how === "held" || how === "nothing asked") expect(logs, label).toEqual([]);
        else {
          expect(logs, label).toHaveLength(1);
          expect(logs[0], label).toContain(`job=${ID}`);
          expect(logs[0], label).toContain(
            how === "unanswered" ? "a runner could not answer" : "its take-back failed",
          );
        }
      }
  });

  it("is taken back as its job is cancelled after the queue's own ending wrote its result", async () => {
    const w = world();
    w.record(rebaseJob());
    w.runner.startsLost = 1;
    expect(JSON.stringify(await w.start(rebaseJob()))).toContain("SandboxNotYet");
    const job = w.jobs.get(ID);
    if (job !== undefined) job.open = false;
    await run(w.adapter.sandbox.cancel(ID));
    expect(w.takenBack).toEqual([[runKeyOf(ID, RID), "not held"]]);
  });

  it("is not taken back for a start the runner is still taking: that run counts", async () => {
    const w = world();
    w.runner.startsIn = "Accepting";
    const job = rebaseJob();
    const exit = await exitOf(w.adapter.sandbox.start(job));
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxNotYet");
    expect([w.counted.map(([k]) => k), w.takenBack]).toEqual([[runKeyOf(ID, RID)], []]);
  });

  it("is told whether its repo is private, counted and taken back: a job that does not say is public", async () => {
    for (const isPrivate of [true, false, undefined]) {
      const w = world();
      await w.open(rebaseJob(isPrivate === undefined ? {} : { private: isPrivate }));
      const ran = unfinished("unavailable", "credit balance is too low");
      await run(take(w, w.runner.delivery(RID, failure("Unfinished"), ran, METERED)));
      expect(w.privately, `${isPrivate}`).toEqual([
        ["counted", isPrivate === true],
        ["takenBack", isPrivate === true],
      ]);
    }
  });

  it("of a delivery whose take-back fails leaves the delivery unacked, to come again", async () => {
    const w = world({ takeBackFails: true });
    await w.open(rebaseJob());
    const ran = unfinished("unavailable", "credit balance is too low");
    const exit = await exitOf(take(w, w.runner.delivery(RID, failure("Unfinished"), ran, METERED)));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(w.runner.calls.some((c) => c.startsWith("ack"))).toBe(false);
    expect(w.finished).toEqual([]);
  });

  it("is never taken for a PR already on its trunk: it is kept as it is, and no runner is asked", async () => {
    const w = world({ behind: [] });
    expect(await w.open(rebaseJob())).toEqual({
      kind: "event",
      event: { kind: "Rebased", head: HEAD, base: TRUNK_SHA },
    });
    expect([w.counted, w.runner.calls]).toEqual([[], []]);
  });

  it("is kept on the trunk's head as it is now, not as the job was asked", async () => {
    const now = "7".repeat(40);
    const w = world({ behind: [], trunkNow: now });
    expect(await w.open(rebaseJob())).toEqual({
      kind: "event",
      event: { kind: "Rebased", head: HEAD, base: now },
    });
  });

  it("is never taken for a PR pushed to since the job was asked: the queue reads it again", async () => {
    // Its new head is behind the trunk: the job's head, on it, says nothing of it.
    const w = world({ behind: [`${TRUNK_SHA}..${"f".repeat(40)}`] });
    w.setBranch("f".repeat(40));
    expect(await w.open(rebaseJob())).toEqual({ kind: "event", event: { kind: "HeadMoved" } });
    expect([w.counted, w.runner.calls]).toEqual([[], []]);
  });

  it("is counted and asked for a PR whose history GitHub cannot compare with the trunk's", async () => {
    const w = world({ behind: [], unrelated: [ON_TRUNK] });
    expect(await w.open(rebaseJob())).toBeUndefined();
    expect(w.counted.map(([k]) => k)).toEqual([runKeyOf(ID, RID)]);
    expect(w.runner.calls).toEqual([`start ${RID}`]);
  });

  it("of a merge asked again moves no deadline while its ask fails, however often it comes", async () => {
    for (const fails of ["count", "refused"] as const) {
      const w = world();
      await w.open(rebaseJob());
      if (fails === "refused") w.runner.refusing = "AtCapacity";
      else w.counts.down = true;
      for (let i = 0; i < 3; i++)
        await exitOf(take(w, w.runner.delivery(RID, failure("DeadlineExceeded", "late"))));
      expect(
        w.log.filter((l) => l.startsWith("extended")),
        fails,
      ).toEqual([]);
      expect(
        w.runner.calls.some((c) => c.startsWith(`ack ${RID}`)),
        fails,
      ).toBe(false);
    }
  });

  it("is never taken for a re-check, a fix with no key or a fix whose head moved: the runner is asked for no run", async () => {
    const recheck = world();
    await recheck.open(recheckJob());
    const noKey = world({ keyed: false, behind: [] });
    await noKey.open(fixJob());
    const moved = world({ behind: [] });
    moved.setBranch("f".repeat(40));
    expect(await moved.open(fixJob())).toEqual({ kind: "event", event: { kind: "HeadMoved" } });
    for (const w of [recheck, noKey, moved]) {
      expect(w.counted).toEqual([]);
      expect(w.runner.calls).toEqual([]);
    }
  });

  it("is never taken for a rebase whose trunk's rules cannot be read: the runner is not asked", async () => {
    for (const [job, behind] of [
      [rebaseJob(), [ON_TRUNK]],
      [fixJob({ prHead: "e".repeat(40) }), [`${BASE}..${HEAD}`, ON_TRUNK]],
    ] as const) {
      const w = world({ rulesFail: true, behind });
      const exit = await exitOf(w.adapter.sandbox.start(job));
      expect(Exit.isFailure(exit)).toBe(true);
      expect([w.counted, w.runner.calls]).toEqual([[], []]);
    }
  });

  it("is never taken for a start that is not ported", async () => {
    const w = world();
    const job = rebaseJob();
    const fork = { ...job, layers: job.layers.map((l) => ({ ...l, isCrossRepository: true })) };
    const exit = await exitOf(w.adapter.sandbox.start(fork));
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("NotPorted");
    expect(w.counted).toEqual([]);
  });

  it("that fails asks the runner for nothing, and fails the start with the plan's own error", async () => {
    for (const job of [rebaseJob(), fixJob()]) {
      const w = world({ countFails: true, behind: [ON_TRUNK] });
      const exit = await exitOf(w.adapter.sandbox.start(job));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("BillingUnavailable");
      expect(w.runner.calls).toEqual([]);
    }
    // A re-check asks the plan nothing: its commit is pushed with the plan's store down.
    const w = world({ countFails: true });
    expect(await w.open(recheckJob())).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: RECHECK_COMMIT },
    });
  });
});

describe("a job's cancel", () => {
  it("stops each request of the job the runner holds, by its digest, and never fails", async () => {
    const w = world({ behind: [`${BASE}..${HEAD}`, ON_TRUNK] });
    await w.open(fixJob());
    await run(w.adapter.sandbox.cancel(ID));
    expect(w.runner.calls.at(-1)).toBe(`cancel ${BEFORE_FIX}`);
    expect(w.runner.find(BEFORE_FIX).state).toBe("Stopping");
    await run(w.adapter.sandbox.cancel("R/main/9/9/9"));
    await run(w.adapter.sandbox.cancel("not a queue job's id"));
  });
});

describe("a delivered attempt", () => {
  const events = [{ kind: "fix", message: "2 turns, by m at high effort" }];
  const done = { outcome: { type: "done" as const }, events };

  it("is recorded, its spend written under its run's key, told to the queue, then acked, in that order", async () => {
    const w = world({ behind: [ON_TRUNK] });
    const job = fixJob();
    await w.open(job);
    const metered = METERED;
    expect(await run(take(w, w.runner.delivery(RID, output(), done, metered)))).toBe("acked");
    expect(w.log).toEqual([
      "on plan? anthropic",
      // What is asked, on the job's row before it is sent.
      `asked ${ID} ${RID}`,
      `start ${RID}`,
      // The runner's message names the attempt: its result is read, then taken.
      `result ${RID} 1`,
      `record ${RID}:1`,
      `spent ${runKeyOf(ID, RID)} 1`,
      `finished ${ID}`,
      `ack ${RID} 1`,
    ]);
    expect(w.finished).toEqual([[ID, { kind: "event", event: { kind: "Fixed", head: NEW } }]]);
    expect(w.spent).toEqual([
      {
        jobKey: runKeyOf(ID, RID),
        attempt: 1,
        pr: 1,
        task: "fix",
        effort: "medium",
        metered,
        events,
      },
    ]);
  });

  it("with no meter writes no spend", async () => {
    const w = world();
    await w.open(rebaseJob());
    await run(take(w, w.runner.delivery(RID, output())));
    expect(w.spent).toEqual([]);
    expect(w.finished).toHaveLength(1);
  });

  it("of a rebase that may merge and ran out of time asks again as a merge, and tells the queue nothing yet", async () => {
    const w = world();
    await w.open(rebaseJob());
    const metered = METERED;
    await run(
      take(w, w.runner.delivery(RID, failure("DeadlineExceeded", "past 42 min"), null, metered)),
    );
    expect(w.finished).toEqual([]);
    expect(w.recorded.at(-1)?.[1]).toEqual([
      { kind: "merging-base", message: "past 42 min: merging `main` in instead" },
    ]);
    expect(w.runner.request(MERGE)).toMatchObject({ update: "merge", trunkSha: TRUNK_SHA });
    // A second runner job: the queue job gets as long again, once the merge is asked.
    const extended = w.log.indexOf(`extended ${ID} ${STARTED_AT + 2 * JOB_WAIT_MS}`);
    expect(extended).toBeGreaterThan(w.log.indexOf(`start ${MERGE}`));
    // The merge's own attempt is the job's result; each attempt's spend, under its run's key.
    await run(take(w, w.runner.delivery(MERGE, output(), null, metered)));
    expect(w.finished).toEqual([
      [ID, { kind: "event", event: { kind: "Rebased", head: NEW, base: TRUNK_SHA } }],
    ]);
    expect(w.spent.map((s) => [s.jobKey, s.attempt])).toEqual([
      [runKeyOf(ID, RID), 1],
      [runKeyOf(ID, MERGE), 3],
    ]);
  });

  it("of a fix that proposes a title sets it, and says so; one GitHub would not take fails the fix", async () => {
    const w = world({ behind: [ON_TRUNK] });
    const job = fixJob();
    const proposing = (title: string) =>
      w.runner.delivery(
        RID,
        failure("Unfinished"),
        unfinished("failed", `${RETITLED}${title}`),
        METERED,
      );
    await w.open(job);
    await run(take(w, proposing("fix: a better title")));
    expect(w.titles).toEqual(["fix: a better title"]);
    expect(w.recorded.at(-1)?.[1]).toEqual([{ kind: "retitled", message: "fix: a better title" }]);
    expect(w.finished.at(-1)?.[1]).toEqual({ kind: "event", event: { kind: "Retitled" } });
    expect(w.spent.map((s) => s.jobKey)).toEqual([runKeyOf(ID, RID)]);
    await w.open(job);
    await run(take(w, proposing("a\nb")));
    expect(w.titles).toHaveLength(1);
    expect(w.finished.at(-1)?.[1]).toMatchObject({ event: { kind: "FixFailed" } });
  });

  it("of a fix that proposes a title after the author pushed keeps their title: head moved", async () => {
    const w = world({ behind: [ON_TRUNK] });
    await w.open(fixJob());
    w.setBranch("f".repeat(40));
    await run(
      take(
        w,
        w.runner.delivery(RID, failure("Unfinished"), unfinished("failed", `${RETITLED}fix: t`)),
      ),
    );
    expect(w.titles).toEqual([]);
    expect(w.finished).toEqual([[ID, { kind: "event", event: { kind: "HeadMoved" } }]]);
  });

  it("of a fix that proposes a title after its branch was deleted sets none: head moved, acked", async () => {
    const w = world({ behind: [ON_TRUNK] });
    await w.open(fixJob());
    w.deleteBranch();
    const d = w.runner.delivery(
      RID,
      failure("Unfinished"),
      unfinished("failed", `${RETITLED}fix: t`),
    );
    expect(await run(take(w, d))).toBe("acked");
    expect(w.titles).toEqual([]);
    expect(w.finished).toEqual([[ID, { kind: "event", event: { kind: "HeadMoved" } }]]);
  });

  it("not this requester's, installation's or repository's is left unacked for its own", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, output());
    for (const who of [
      { requesterTag: "other" },
      { installationId: 8 },
      { repoId: 71 },
      { requesterId: "not/a/queue/id" },
    ]) {
      expect(await run(take(w, { ...d, who: { ...d.who, ...who } }))).toBe("dropped");
    }
    expect([w.finished, w.recorded, w.spent]).toEqual([[], [], []]);
    expect(w.runner.calls.filter((c) => c.startsWith("ack"))).toEqual([]);
  });

  it("of a job whose row the queue has pruned keeps what it told and spent, then is acked", async () => {
    const w = world();
    await run(w.adapter.sandbox.start(rebaseJob()));
    const events = [{ kind: "agent-step", message: "rebased" }];
    const d = w.runner.delivery(RID, output(), { outcome: { type: "done" }, events }, METERED);
    expect(await run(take(w, d))).toBe("acked");
    expect(w.finished).toEqual([]);
    // Under its run's key, of the queue job's own id, which its name and the repo's node id make.
    expect(w.recorded).toEqual([[1, events, `${RID}:1`]]);
    expect(w.spent.map((x) => [x.jobKey, x.attempt, x.task])).toEqual([
      [runKeyOf(ID, RID), 1, "rebase"],
    ]);
    expect(w.runner.calls.at(-1)).toBe(`ack ${RID} 1`);
  });

  it("of a stack layer's job is its stack's run's, never a one-PR job's", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, output());
    const ofLayer = { ...d, who: { ...d.who, requesterId: requesterIdOf(ID, FIRST, 1) } };
    // Its queue job is one PR's: dropped and acked by the stack's run, never taken as a one-PR job's.
    expect([await run(w.adapter.delivered(ofLayer)), w.adapter.started(ofLayer.who)]).toEqual([
      "ack",
      true,
    ]);
    // The run keeps what it told and spent, as for any delivery of its; the queue is told nothing.
    expect(w.finished).toEqual([]);
  });

  it("is the queue's only for a rebase or a fix: any other task's is left for its own", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, output());
    const asReview = { ...d, request: { ...d.request, task: "review" } } as Delivered;
    expect(await run(take(w, asReview))).toBe("left");
    expect([w.finished, w.recorded, w.spent]).toEqual([[], [], []]);
    expect(w.runner.calls.filter((c) => c.startsWith("ack"))).toEqual([]);
  });

  it("is built over the queue's front alone", () => {
    expect(() => world({ tag: "review" })).toThrow("the queue's adapter is built over its front");
  });

  it("delivered twice is told to the queue once, and acked each time", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, output());
    await run(take(w, d));
    await run(take(w, d));
    expect(w.finished).toHaveLength(1);
    expect(w.runner.calls.filter((c) => c.startsWith("ack"))).toEqual([
      `ack ${RID} 1`,
      `ack ${RID} 1`,
    ]);
  });

  it("delivered late, its queue job ended meanwhile, keeps its spend and changes nothing else", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, output(), null, METERED);
    // The queue ended the job, as at its deadline.
    const j = w.jobs.get(ID);
    if (j !== undefined) j.open = false;
    await run(take(w, d));
    expect(w.finished).toEqual([]);
    expect(w.spent.map((s) => s.jobKey)).toEqual([runKeyOf(ID, RID)]);
    expect(w.runner.calls.at(-1)).toBe(`ack ${RID} 1`);
  });

  it("of an earlier attempt, once the runner holds a later one, changes nothing", async () => {
    const w = world();
    await w.open(rebaseJob());
    const first = w.runner.delivery(RID, failure("Lost", "lost"));
    // The runner began the job again, its attempt 2, before the first's delivery came.
    Object.assign(w.runner.find(RID), { attempt: 2, state: "Running:working" });
    await run(take(w, first));
    expect(w.finished).toEqual([]);
    expect(w.runner.calls.at(-1)).toBe(`ack ${RID} 1`);
    // The later attempt's: told by its own attempt, and acked by it.
    await run(take(w, w.runner.delivery(RID, output())));
    expect(w.finished).toHaveLength(1);
    expect(w.runner.calls.slice(-2)).toEqual([`result ${RID} 2`, `ack ${RID} 2`]);
    expect(w.runner.find(RID).state).toBe("Delivered");
  });

  it("of a rebase that ran out of time, delivered again after its merge was asked, asks nothing more", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 42 min"));
    await run(take(w, d));
    await run(take(w, d));
    expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([
      `start ${RID}`,
      `start ${MERGE}`,
    ]);
    // And the first's late success is not the job's: its merge is.
    await run(take(w, { ...d, ending: output() }));
    expect(w.finished).toEqual([]);
  });

  it("of a PR's earlier run, after it left and was queued again, is not the new run's", async () => {
    const w = world();
    await w.open(rebaseJob());
    const old = w.runner.delivery(RID, output());
    w.jobs.delete(ID);
    const again = { ...rebaseJob(), id: "R/main/1/2/0" };
    await w.open(again);
    await run(take(w, old));
    expect(w.finished).toEqual([]);
    await run(take(w, w.runner.delivery(requesterIdOf(again.id, FIRST), output())));
    expect(w.finished.map(([id]) => id)).toEqual([again.id]);
  });

  it("of a rebase that may not merge, its trunk taking rebases only, is not asked again as a merge", async () => {
    const w = world();
    await w.open({ ...rebaseJob(), mergeMethod: "rebase", mergeMethods: ["rebase"] });
    expect(w.runner.request(RID)).toMatchObject({ update: "rebase" });
    await run(take(w, w.runner.delivery(RID, failure("DeadlineExceeded", "late"))));
    expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([`start ${RID}`]);
    expect(w.finished).toHaveLength(1);
  });
});

describe("a delivery's step and the job's closing, one step of a job at a time", () => {
  /** A world whose delivery waits at `at` until `go` is done; `waiting` done once it waits. */
  const paused = (at: "again" | "branch" | "merge", behind?: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const go = yield* Deferred.make<void>();
      const waiting = yield* Deferred.make<void>();
      let armed = false;
      const w = world({
        ...(behind === undefined ? {} : { behind }),
        pause: (where) =>
          armed && where === at
            ? Effect.andThen(Deferred.succeed(waiting, undefined), Deferred.await(go))
            : Effect.void,
      });
      const arm = () => {
        armed = true;
      };
      return { w, go, waiting, arm };
    });

  it.effect("a merge retry is not started for a job that closed while its step waited", () =>
    Effect.gen(function* () {
      const { w, go, waiting, arm } = yield* paused("again");
      yield* Effect.promise(() => w.open(rebaseJob()));
      arm();
      const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 42 min"));
      const step = yield* Effect.forkChild(take(w, d));
      yield* Deferred.await(waiting);
      // The queue ends the job meanwhile, and asks it cancelled: the cancel waits for the step.
      const j = w.jobs.get(ID);
      if (j !== undefined) j.open = false;
      const cancel = yield* Effect.forkChild(w.adapter.sandbox.cancel(ID));
      yield* Deferred.succeed(go, undefined);
      expect(yield* Fiber.join(step)).toBe("acked");
      yield* Fiber.join(cancel);
      expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([`start ${RID}`]);
      expect(w.runner.maybe(MERGE)).toBeUndefined();
    }),
  );

  it.effect("a cancel made while a merge's start is on its way stops that merge", () =>
    Effect.gen(function* () {
      const { w, go, waiting, arm } = yield* paused("merge");
      yield* Effect.promise(() => w.open(rebaseJob()));
      arm();
      const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 42 min"));
      const step = yield* Effect.forkChild(take(w, d));
      yield* Deferred.await(waiting);
      // The job still open when its step looked; the queue ends it now and asks it cancelled.
      const j = w.jobs.get(ID);
      if (j !== undefined) j.open = false;
      const cancel = yield* Effect.forkChild(w.adapter.sandbox.cancel(ID));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(step);
      yield* Fiber.join(cancel);
      expect(w.runner.find(MERGE).state).toBe("Stopping");
    }),
  );

  it.effect("two copies of a rebase's time-out start its merge once, and a later copy none", () =>
    Effect.gen(function* () {
      const { w, go, waiting, arm } = yield* paused("again");
      yield* Effect.promise(() => w.open(rebaseJob()));
      arm();
      const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 42 min"));
      const first = yield* Effect.forkChild(take(w, d));
      yield* Deferred.await(waiting);
      // The second copy waits for the first's step: it gets no further, however long it is given.
      const second = yield* Effect.forkChild(take(w, d));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(w.runner.calls.filter((c) => c === `start ${MERGE}`)).toEqual([`start ${MERGE}`]);
      // The merge never started; told so, the job ends; a later copy starts nothing more.
      yield* take(w, w.runner.delivery(MERGE, failure("NotStarted", "no room")));
      const began = w.runner.began;
      expect(yield* take(w, d)).toBe("acked");
      expect(w.runner.began).toBe(began);
    }),
  );

  it.effect("a title is not set for a job that closed while its step read the branch", () =>
    Effect.gen(function* () {
      const { w, go, waiting, arm } = yield* paused("branch", [ON_TRUNK]);
      yield* Effect.promise(() => w.open(fixJob()));
      arm();
      const d = w.runner.delivery(
        RID,
        failure("Unfinished"),
        unfinished("failed", `${RETITLED}fix: t`),
      );
      const step = yield* Effect.forkChild(take(w, d));
      yield* Deferred.await(waiting);
      const j = w.jobs.get(ID);
      if (j !== undefined) j.open = false;
      yield* Deferred.succeed(go, undefined);
      expect(yield* Fiber.join(step)).toBe("acked");
      expect([w.titles, w.finished]).toEqual([[], []]);
    }),
  );

  it.effect("two copies of a title's delivery set it once", () =>
    Effect.gen(function* () {
      const w = world({ behind: [ON_TRUNK] });
      yield* Effect.promise(() => w.open(fixJob()));
      const d = w.runner.delivery(
        RID,
        failure("Unfinished"),
        unfinished("failed", `${RETITLED}fix: t`),
      );
      yield* Effect.all([take(w, d), take(w, d)], { concurrency: 2 });
      expect(w.titles).toEqual(["fix: t"]);
    }),
  );
});

describe("a delivery whose meaning waits on a merge the runner is still taking", () => {
  /** A rebase that ran out of time, its merge asked of a runner still taking it. */
  const timedOut = async () => {
    const w = world();
    await w.open(rebaseJob());
    w.runner.startsIn = "Accepting";
    const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 42 min"));
    return { w, d };
  };
  const acks = (w: ReturnType<typeof world>) => w.runner.calls.filter((c) => c.startsWith("ack"));

  it("is left unacked while the merge is being taken, and then dropped once it went through", async () => {
    const { w, d } = await timedOut();
    expect(await run(take(w, d))).toBe("left");
    for (const state of ["Accepting", "Leased"] as const) {
      w.runner.find(MERGE).state = state;
      // Brought again: still not known.
      expect(await run(take(w, d))).toBe("left");
    }
    expect(acks(w)).toEqual([]);
    w.runner.goesThrough(MERGE);
    // The merge will deliver: this one is done with, and only now acked.
    expect(await run(take(w, d))).toBe("acked");
    expect(acks(w)).toEqual([`ack ${RID} 1`]);
    expect(w.runner.began).toBe(2);
    await run(take(w, w.runner.delivery(MERGE, output())));
    expect(w.finished).toHaveLength(1);
  });

  it("that rolls back asks the merge again when it comes again, one job at a time", async () => {
    const { w, d } = await timedOut();
    expect(await run(take(w, d))).toBe("left");
    w.runner.rollsBack(MERGE);
    w.runner.startsIn = "Running:working";
    expect(await run(take(w, d))).toBe("acked");
    expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([
      `start ${RID}`,
      `start ${MERGE}`,
      `start ${MERGE}`,
    ]);
    // The first rebase, the merge that never was, and the merge that runs.
    expect(w.runner.began).toBe(3);
    expect(w.runner.find(MERGE).state).toBe("Running:working");
    await run(take(w, w.runner.delivery(MERGE, output())));
    expect(w.finished).toHaveLength(1);
  });

  it("of an attempt of the same number with another digest is dropped", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, output());
    expect(await run(take(w, { ...d, digest: "f".repeat(64) }))).toBe("acked");
    expect(w.finished).toEqual([]);
    expect(await run(take(w, d))).toBe("acked");
    expect(w.finished).toHaveLength(1);
  });
});

// A merge asked again after a rebase that ran out of time: once the runner has taken it, its queue
// job waits for it, to one deadline, however the step that asked ended and however often the
// rebase's delivery comes again. An ask the runner never took moves no deadline.
describe("a merge asked again that the runner took", () => {
  const extensions = (w: ReturnType<typeof world>) => w.log.filter((l) => l.startsWith("extended"));
  const UNTIL = `extended ${ID} ${STARTED_AT + 2 * JOB_WAIT_MS}`;

  it("gives its job its deadline, however the step that asked it ended", async () => {
    for (const how of ["accepting, then through", "its answer lost", "the step died"] as const) {
      const w = world(how === "the step died" ? { extendFails: 1 } : {});
      await w.open(rebaseJob());
      const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 90 min"));
      if (how === "accepting, then through") {
        w.runner.startsIn = "Accepting";
        expect(await run(take(w, d)), how).toBe("left");
        w.runner.goesThrough(MERGE);
      } else if (how === "its answer lost") {
        // Not known to have failed: left unacked, the runner brings it again.
        w.runner.answersLost = true;
        expect(await run(take(w, d)), how).toBe("left");
        w.runner.answersLost = false;
      } else {
        expect(Exit.isFailure(await exitOf(take(w, d))), how).toBe(true);
      }
      expect(await run(take(w, d)), how).toBe("acked");
      expect(extensions(w), how).toEqual([UNTIL]);
      expect(w.runner.began, how).toBe(2);
    }
  });

  it("keeps the deadline of its first extension, however often the rebase's delivery comes", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 90 min"));
    await run(take(w, d));
    for (let i = 0; i < 5; i++) await run(take(w, d));
    expect(new Set(extensions(w))).toEqual(new Set([UNTIL]));
    expect(w.runner.began).toBe(2);
  });
});

// The Rust's `still_queued` before a publish beside the lane: the title a fix proposed is not set on
// a PR that left the queue as it ran.
describe("a fix beside the lane that proposes a title", () => {
  const beside = (job: SandboxJob): SandboxJob =>
    ({
      ...(job as object),
      asked: {
        trunk: "main",
        hold: { kind: "prep_fixing" },
        work: { kind: "fix", layer: 0, failed: ["ci"] },
        heads: [HEAD],
      },
    }) as unknown as SandboxJob;

  it("sets it on a PR still queued, and on none that left", async () => {
    for (const left of [false, true]) {
      const w = world({ behind: [], left });
      await w.open(beside(fixJob()));
      const why = `${RETITLED}feat: what the PR does`;
      await run(take(w, w.runner.delivery(RID, failure("Unfinished"), unfinished("failed", why))));
      expect(w.titles, `${left}`).toEqual(left ? [] : ["feat: what the PR does"]);
      expect(w.finished.at(-1)?.[1], `${left}`).toMatchObject({
        event: { kind: left ? "HeadMoved" : "Retitled" },
      });
    }
  });

  it("sets none on a PR no longer queued as asked: unlabeled, retargeted, stacked or gone", async () => {
    for (const now of ["unlabeled", "retargeted", "stacked", "gone"] as const) {
      const w = world({ behind: [], now });
      await w.open(beside(fixJob()));
      const why = `${RETITLED}feat: what the PR does`;
      await run(take(w, w.runner.delivery(RID, failure("Unfinished"), unfinished("failed", why))));
      expect(w.titles, now).toEqual([]);
      expect(w.finished.at(-1)?.[1], now).toMatchObject({ event: { kind: "HeadMoved" } });
    }
  });
});

describe("a stop the queue asks of a job", () => {
  const stopOf = (w: ReturnType<typeof world>) => () =>
    run(Effect.suspend(() => w.adapter.sandbox.stop?.(ID) ?? Effect.succeed(true)));

  it("is taken once the runner says it stopped: not while a cancel did not reach it, nor before", async () => {
    const w = world();
    await w.open(rebaseJob());
    const stop = stopOf(w);
    w.runner.cancelsLost = 1;
    expect(await stop(), "the cancel lost").toBe(false);
    expect(await stop(), "asked, not yet stopped").toBe(false);
    w.runner.delivery(RID, failure("Unfinished"));
    expect(await stop(), "ended").toBe(true);
  });

  it("is not taken while the request is in a phase that takes no cancel, until it ends", async () => {
    const w = world();
    w.runner.startsIn = "Accepting";
    await notYetOf(w.open(rebaseJob()));
    const stop = stopOf(w);
    expect(await stop()).toBe(false);
    expect(await stop()).toBe(false);
    w.runner.rollsBack(RID);
    expect(await stop()).toBe(true);
  });
});

describe("whether a job may be stopped for a push", () => {
  const stoppableOf = (w: ReturnType<typeof world>) => () =>
    run(Effect.suspend(() => w.adapter.sandbox.stoppable?.(ID) ?? Effect.succeed(true)));

  it("is so while its request takes a cancel, and not once it ended or was never asked", async () => {
    const none = world();
    expect(await stoppableOf(none)(), "never asked").toBe(false);
    const w = world();
    w.runner.startsIn = "Accepting";
    await notYetOf(w.open(rebaseJob()));
    const stoppable = stoppableOf(w);
    expect(await stoppable(), "being accepted").toBe(true);
    w.runner.goesThrough(RID);
    expect(await stoppable(), "running").toBe(true);
    w.runner.delivery(RID, failure("Unfinished"));
    expect(await stoppable(), "past its run: its end told").toBe(false);
  });

  it("is not so where the runner cannot be reached, nor for an id of no queue job", async () => {
    const w = world();
    await w.open(rebaseJob());
    const stoppable = stoppableOf(w);
    expect(await stoppable(), "running").toBe(true);
    // Unread, it is taken as past: the job runs on, and is asked of again at the next tick.
    w.runner.down = true;
    expect(await stoppable(), "the runner down").toBe(false);
    w.runner.down = false;
    expect(
      await run(
        Effect.suspend(() => w.adapter.sandbox.stoppable?.("no-job") ?? Effect.succeed(true)),
      ),
      "an id of no queue job's shape",
    ).toBe(false);
  });
});

describe("a rebase that ran out of time past its job's deadline", () => {
  // Its delivery came late, and the lane has yet to take the job for lost: a merge asked now would
  // have less than a merge is allowed. It is answered as the timeout it is.
  it("asks no merge at its deadline, and tells the queue the job timed out", async () => {
    const w = world();
    await w.open(rebaseJob());
    now = STARTED_AT + JOB_WAIT_MS;
    const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 90 min"));
    expect(await run(take(w, d))).toBe("acked");
    expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([`start ${RID}`]);
    expect(w.log.filter((l) => l.startsWith("extended"))).toEqual([]);
    expect(w.finished).toEqual([
      [ID, { kind: "error", reason: "the job timed out", agentUnavailable: null }],
    ]);
  });

  it("a millisecond before its deadline, asks the merge", async () => {
    const w = world();
    await w.open(rebaseJob());
    now = STARTED_AT + JOB_WAIT_MS - 1;
    const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 90 min"));
    await run(take(w, d));
    expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([
      `start ${RID}`,
      `start ${MERGE}`,
    ]);
    expect(w.finished).toEqual([]);
  });
});

describe("a delivery that finds its merge taken", () => {
  it("is left unacked while its job cannot be given its deadline, and extends it when it comes again", async () => {
    const w = world({ extendFails: 1 });
    await w.open(rebaseJob());
    w.runner.startsIn = "Accepting";
    const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 90 min"));
    expect(await run(take(w, d))).toBe("left");
    w.runner.goesThrough(MERGE);
    expect(Exit.isFailure(await exitOf(take(w, d)))).toBe(true);
    expect(w.runner.calls.some((c) => c.startsWith(`ack ${RID}`))).toBe(false);
    expect(await run(take(w, d))).toBe("acked");
    expect(w.log.filter((l) => l.startsWith("extended"))).toEqual([
      `extended ${ID} ${STARTED_AT + 2 * JOB_WAIT_MS}`,
    ]);
  });
});

describe("the sandbox switched off", () => {
  it("still makes one PR's re-check commit, which asks no runner", async () => {
    const w = world({ starts: false });
    expect(await w.open(recheckJob())).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: RECHECK_COMMIT },
    });
    expect(w.runner.calls).toEqual([]);
  });

  it("refuses one PR's job never asked as switched off, asking no runner, though it is down", async () => {
    const w = world({ starts: false });
    w.runner.down = true;
    const exit = await w.start(rebaseJob());
    expect(JSON.stringify(exit)).toContain(OFF);
    expect(w.runner.calls).toEqual([]);
  });

  it("answers one PR's start whose row cannot be read as for now, not as switched off", async () => {
    const w = world({ starts: false, jobReadFails: true });
    const exit = await w.start(rebaseJob());
    expect(JSON.stringify(exit)).toContain("SandboxError");
    expect(JSON.stringify(exit)).not.toContain(OFF);
    expect(w.runner.calls).toEqual([]);
  });

  it("answers a stack's start whose record cannot be read as for now, not as switched off", async () => {
    const w = world({ starts: false, stackReadFails: true });
    const exit = await w.start({ ...rebaseJob(), stacked: true });
    expect(JSON.stringify(exit)).toContain("SandboxError");
    expect(JSON.stringify(exit)).not.toContain(OFF);
  });
});
