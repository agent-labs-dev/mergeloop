// The loop's own tests, their jobs run through the requester's adapter over a fake runner that the
// tests' script drives: the strongest check that the adapter maps the loop's jobs as the Rust's
// sandbox did, since the loop's tests were written against that sandbox's results.
//
// The fake runner takes each request the adapter makes, checks it against the queue job it is
// for (its head, what it goes onto, its task and update, its settings, whether it asks for an
// agent, the failures a fix is of), and holds it as the runner does: by the whole of who asked,
// one attempt after another, each start of a request already held either the same digest or
// refused, a cancel only of the digest it holds, an ack only of an attempt it delivered. It runs
// nothing on a head other than the one it was asked for, as the runner reads the PR first: that
// attempt ends head moved. Else it runs the tests' script on the job and delivers what the script
// said as the runner would: a published head as the branch's new head; a failure the job's
// program reported as its outcome, with its reason; a moved head, a left conflict, an agent not to
// be had, as the runner's own endings. The adapter takes that back into the queue's terms, and the
// loop goes on as over the script itself; a delivery the adapter does not take, or takes without
// its ack, fails the test.
//
// Run through the script itself, as adapter I does not take them: a stack's jobs and a fork's
// (adapter II, and the runner's fork push, are yet to come), and every job of a sandbox that a
// test refuses outright (`notPorted`).
import { Trailers } from "@mergeloop/core";
import { Checks, GitHubFailed } from "@mergeloop/github";
import type { JobResult as Ran } from "@mergeloop/protocol";
import type { JobResult, SandboxJob } from "@mergeloop/queue";
import { type Front, Job, type JobRunner, Runner, Sender } from "@mergeloop/sandbox";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type Jobs, REPO, type Run } from "../../../queue/test/support/Run.ts";
import { digestOf, make, type QueueJob } from "../../src/adapter.ts";
import { consumer, dispatch } from "../../src/consumer.ts";
import type { Delivered, RunnerPort, RunnerUnavailable, Status } from "../../src/contract.ts";
import { memoryJobLock } from "../../src/jobLock.ts";
import {
  fromRequesterId,
  layerOf,
  type Named,
  names,
  REQUESTER_TAG,
  settingsOf,
} from "../../src/request.ts";
import { RETITLED } from "../../src/result.ts";
import { memoryStackRecords } from "../../src/stackRun.ts";

const PLACE = { installationId: 1, repoId: 1, publicUrl: "https://mergeloop.test" };

const HEAD_MOVED: Runner.Result = { _tag: "Failure", failure: "HeadMoved", reason: "head moved" };

/** What the script's result was, as the runner would end the attempt of `request`. */
const asDelivered = (
  result: JobResult,
  request: Job.Request,
): { ending: Runner.Result; ran: Ran | null } => {
  const ran = (type: "failed" | "timed_out" | "unavailable", reason: string) => ({
    ending: { _tag: "Failure", failure: "Unfinished", reason } as const,
    ran: { outcome: { type, reason }, events: [] },
  });
  if (result.kind === "error")
    return result.agentUnavailable === null
      ? ran("timed_out", result.reason)
      : ran("unavailable", result.reason);
  const e = result.event;
  switch (e.kind) {
    case "Rebased":
    case "Fixed":
      return { ending: { _tag: "Output", output: e.head }, ran: null };
    case "HeadMoved":
      return { ending: HEAD_MOVED, ran: null };
    case "RebaseConflict":
      return { ending: { _tag: "Failure", failure: "Conflict", reason: "Conflict" }, ran: null };
    case "RebaseFailed":
      // A job the script ran on another head than it was asked for: the runner, which reads the
      // PR first, would have found its head moved and run nothing.
      if (e.heads[0] !== undefined && e.heads[0] !== request.expectedHead)
        return { ending: HEAD_MOVED, ran: null };
      return ran("failed", e.reason);
    case "FixFailed":
    case "FixGaveUp":
      return ran("failed", e.reason);
    case "Retitled":
      return ran("failed", `${RETITLED}a title the agent proposes`);
    default:
      throw new Error(`a script's result the runner never delivers: ${e.kind}`);
  }
};

/**
 * The request is the job's, as the Rust's `job_spec` fills it; else the test fails. `first` is
 * the job's first request, which a merge after it goes onto as it did.
 */
const holdsTo = (
  job: SandboxJob,
  request: Job.Request,
  named: Named,
  trunkNow: string,
  first: Job.Request | undefined,
  rules: Checks.BranchRules,
) => {
  const pr = layerOf(job);
  const wrong = (what: string) => {
    throw new Error(`the adapter asked ${request.requesterId} with the wrong ${what}`);
  };
  const { beforeFix, merge } = named.variant;
  if (request.prNumber !== pr.number) wrong("PR");
  if (request.trunk !== job.trunk) wrong("trunk");
  if (request.publishMode !== "move" || request.base !== null || request.upstream !== null)
    wrong("way to publish");
  const task = job.task === "fix" && !beforeFix ? "fix" : "rebase";
  if (
    JSON.stringify(request.settings) !== JSON.stringify(settingsOf(PLACE, job, task, false, false))
  )
    wrong("settings");
  if (job.task === "rebase" || beforeFix) {
    if (request.task !== "rebase") wrong("task");
    if (request.expectedHead !== (job.task === "fix" ? job.head : pr.headRefOid)) wrong("head");
    // Onto the trunk as the job starts, as the Rust's job fetched it; a merge, where its first went.
    if (request.trunkSha !== (merge ? first?.trunkSha : trunkNow)) wrong("trunk's head");
    if (request.agent !== (beforeFix || (job.task === "rebase" && job.conflicts === "resolve")))
      wrong("agent");
    // The Rust's `merge_method`: the repo's method, as the trunk's rules and its own allow.
    const allowed = rules.mergeMethods.filter((m) => (job.mergeMethods ?? []).includes(m));
    const method = Checks.mergeMethod(
      { ...rules, mergeMethods: allowed },
      job.mergeMethod ?? "rebase",
    );
    const update = merge ? "merge" : method === "rebase" ? "rebase" : "either";
    if (request.update !== update) wrong("update");
  } else if (job.task === "fix") {
    if (request.task !== "fix") return wrong("task");
    if (request.expectedHead !== job.head || request.trunkSha !== job.base) wrong("commits");
    if (request.update !== "rebase" || !request.agent) wrong("update");
    const asked = request.params.failures;
    if (asked.length !== Math.min(job.failures.length, Job.FAILURES_MAX)) wrong("failures");
    job.failures.slice(0, Job.FAILURES_MAX).forEach((f, i) => {
      const a = asked[i];
      if (a === undefined || a.name !== f.name) wrong("failures");
      // Cut only to fit: whole, if the job's failures fit the request.
      const whole = Job.bytesOf(JSON.stringify(job.failures)) < Job.REQUEST_MAX_BYTES / 2;
      if (whole ? a?.details !== f.details : !f.details.startsWith(a?.details ?? "\0"))
        wrong("failures' details");
    });
  } else wrong("task");
};

/** A request the runner holds, by the whole of who asked, in the runner's states. */
interface Held {
  readonly request: Job.Request;
  readonly digest: string;
  readonly queueId: string;
  attempt: number;
  /** `Notifying` until acked, then `Delivered`, as `Runner.stateOf` names them. */
  state: "Accepting" | "Running:working" | "Stopping" | "Notifying" | "Delivered";
  /** When the runner began taking it, and how it ends that, for one still being accepted. */
  acceptedAt: number;
  ends?: "goesThrough" | "rollsBack";
  ending?: Runner.Result;
}

/** What a test makes of the runner: requests it takes slowly, and attempts that run out of time. */
export interface Control {
  /**
   * The next `count` new requests (with `merges`, only merges) stay `Accepting`, their starts
   * refused as such, until the runner's stale window has passed: then they go through or roll
   * back, as the runner's do.
   */
  hold: (ends: "goesThrough" | "rollsBack", count?: number, merges?: boolean) => void;
  /** The first request of each rebase that may merge ends at its deadline. */
  timesOut: boolean;
  /** How many runner jobs began: each new record and each fresh attempt. */
  readonly began: () => number;
}

/**
 * The queue's front over the script's runners: its tag bound as `Front.make` binds it, each job
 * reached by who it is. Unlike `Front.make`, it does not decode a request: the queue's loop world
 * names its commits (`pr-1-v0`, `trunk-0`), which the runner's decode refuses as no commit's id.
 */
const scriptedFront = (
  tag: string,
  runnerOf: (key: string) => Front.RunnerApi<RunnerUnavailable>,
): RunnerPort => {
  const of = (job: Front.JobOf) =>
    runnerOf(JSON.stringify([tag, job.installationId, job.repoId, job.requesterId]));
  return {
    tag,
    start: (request) => of(request).start({ ...request, requesterTag: tag }),
    status: (job) => of(job).status,
    cancel: (job, digest) => of(job).cancel(digest),
    ack: (job, attempt) => of(job).ack(attempt),
    result: (job, attempt) => of(job).result(attempt),
  };
};

/** The adapter, over a runner the run's script drives, for one run. */
const through = (run: Run) => {
  const s = run.gh.state;
  const gh = run.gh.service();
  /** Each queue job as the adapter was given it, and whether the queue still waits for it. */
  const jobs = new Map<string, { spec: SandboxJob; open: boolean }>();
  /** The request the script's job of each id is, by the script's job id. */
  const asked = new Map<string, string>();
  /** The first request of each queue job. */
  const firsts = new Map<string, Job.Request>();
  const held = new Map<string, Held>();
  /** The results the runner has told, by who and attempt, as `result` reads them. */
  const results = new Map<string, Delivered>();
  /** Attempts the runner ends itself, or brings again, by token: the script's completions carry them. */
  const owed = new Map<
    string,
    { key: string; ending: Runner.Result; ran: Ran | null; tries: number }
  >();
  let tokens = 0;
  /** What the handler told the queue, for `results` to hand it on. */
  const told: Array<[string, JobResult]> = [];
  let queue: Parameters<Jobs["results"]>[1] | undefined;
  const holding = { count: 0, ends: "rollsBack" as "goesThrough" | "rollsBack", merges: false };
  const control: Control = {
    hold: (ends, count = 1, merges = false) => {
      holding.count = count;
      holding.ends = ends;
      holding.merges = merges;
    },
    timesOut: false,
    began: () => began,
  };
  let began = 0;
  const queueJob = (named: Named): QueueJob | undefined => {
    for (const [id, j] of jobs) if (names(named, id)) return { id, ...j };
    return undefined;
  };
  /** The runner delivers `ending` of request `k` at `at`, through the script's completions. */
  const owe = (k: string, at: number, ending: Runner.Result, ran: Ran | null, tries = 0) => {
    tokens += 1;
    const token = `runner-delivery-${tokens}`;
    owed.set(token, { key: k, ending, ran, tries });
    run.rebase.completions.push({
      id: token,
      at,
      result: { kind: "error", reason: "", agentUnavailable: null },
    });
  };
  /** The script runs request `k` of `job`: as asked, a fix behind its trunk as its rebase. */
  const runs = (k: string, h: Held, job: SandboxJob, named: Named) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      // The runner reads the PR first: on another head it runs nothing.
      if (s.trunkOf(layerOf(job).headRefName) !== h.request.expectedHead) {
        run.gh.log.push(["sandbox.start", job.number, job.id]);
        return owe(k, now, HEAD_MOVED, null);
      }
      if (control.timesOut && !named.variant.merge && h.request.update === "either") {
        run.gh.log.push(["sandbox.start", job.number, job.id]);
        const late: Runner.Result = {
          _tag: "Failure",
          failure: "DeadlineExceeded",
          reason: "past 42 min",
        };
        return owe(k, now, late, null);
      }
      // The script knows a job by its id, once: a merge after its first is a job of its own.
      const scriptId = named.variant.merge ? `${job.id}~merge` : job.id;
      asked.set(scriptId, k);
      const scripted: SandboxJob = named.variant.beforeFix
        ? { ...job, id: scriptId, task: "rebase", conflicts: "resolve" }
        : { ...job, id: scriptId };
      const answered = yield* Effect.orDie(run.rebase.start(scripted));
      // A script that answers at once: the runner delivers it at once.
      if (answered !== undefined)
        run.rebase.completions.push({ id: scriptId, at: now, result: answered });
    });
  /** What the runner's stale window has made of request `k` by now, if it was being accepted. */
  const settled = (k: string) =>
    Effect.gen(function* () {
      const h = held.get(k);
      if (h?.state !== "Accepting") return;
      const now = yield* Clock.currentTimeMillis;
      if (now < h.acceptedAt + Runner.STALE_MS) return;
      if (h.ends === "rollsBack") {
        held.delete(k);
        return;
      }
      h.state = "Running:working";
      const named = fromRequesterId(h.request.requesterId);
      const record = named === undefined ? undefined : queueJob(named);
      if (named === undefined || record === undefined) return;
      yield* runs(k, h, record.spec, named);
    });
  /** The runner of the job of key `k`, as the queue's front reaches it. */
  const runnerOf = (k: string): Front.RunnerApi<RunnerUnavailable> => ({
    start: (input) =>
      Effect.gen(function* () {
        const request = input as Job.Request;
        const named = fromRequesterId(request.requesterId);
        const record = named === undefined ? undefined : queueJob(named);
        if (named === undefined || record === undefined) return yield* Effect.die("an unknown job");
        const job = record.spec;
        const rules = yield* Effect.orDie(gh.branchRules(REPO, job.trunk));
        holdsTo(job, request, named, s.trunkOf(job.trunk), firsts.get(job.id), rules);
        const digest = yield* digestOf(request);
        yield* settled(k);
        const before = held.get(k);
        // As the runner's: a fresh attempt only of one delivered whose attempt never started.
        const retryable =
          before?.state === "Delivered" &&
          before.ending?._tag === "Failure" &&
          (before.ending.failure === "NotStarted" || before.ending.failure === "BootFailed");
        if (before !== undefined && before.digest !== digest) return { _tag: "IdReused" } as const;
        if (before?.state === "Accepting") return { _tag: "Refused", reason: "Accepting" } as const;
        if (before !== undefined && !retryable) return { _tag: "Accepted", acceptedAt: 0 } as const;
        // The script's own refusal, as the runner's for now.
        if (run.rebase.refuse === "transient") {
          // The script logs its refusals as starts: so does this.
          run.gh.log.push(["sandbox.start", job.number, job.id]);
          return { _tag: "Refused", reason: "AtCapacity" } as const;
        }
        const now = yield* Clock.currentTimeMillis;
        began += 1;
        const slow = holding.count > 0 && (!holding.merges || named.variant.merge);
        if (slow) holding.count -= 1;
        const h: Held = {
          request,
          digest,
          queueId: job.id,
          attempt: (before?.attempt ?? 0) + 1,
          state: slow ? "Accepting" : "Running:working",
          acceptedAt: now,
          ...(slow ? { ends: holding.ends } : {}),
        };
        held.set(k, h);
        if (!firsts.has(job.id)) firsts.set(job.id, request);
        if (slow) return { _tag: "Refused", reason: "Accepting" } as const;
        yield* runs(k, h, job, named);
        return { _tag: "Accepted", acceptedAt: 0 } as const;
      }),
    status: Effect.gen(function* () {
      yield* settled(k);
      const h = held.get(k);
      return h === undefined
        ? undefined
        : ({ attempt: h.attempt, digest: h.digest, state: h.state } satisfies Status);
    }),
    cancel: (digest) =>
      Effect.gen(function* () {
        yield* settled(k);
        const h = held.get(k);
        if (h === undefined) return yield* Effect.die(`a cancel of ${k}, never asked`);
        if (h.digest !== digest)
          return yield* Effect.die(`a cancel of ${h.request.requesterId}, another digest`);
        // As the runner's: one still being accepted takes no cancel.
        if (h.state === "Running:working") h.state = "Stopping";
      }),
    result: (attempt) =>
      Effect.sync((): JobRunner.Told => {
        const d = results.get(`${k}#${attempt}`);
        return d === undefined ? { _tag: "None" } : { _tag: "Delivered", delivered: d };
      }),
    ack: (attempt) =>
      Effect.suspend(() => {
        const h = held.get(k);
        if (h === undefined || attempt > h.attempt)
          return Effect.die(`an ack of ${k} attempt ${attempt}, never delivered`);
        if (attempt === h.attempt && h.state === "Notifying") h.state = "Delivered";
        return Effect.void;
      }),
  });
  const runner = scriptedFront(REQUESTER_TAG, runnerOf);
  /** A re-check's commits, as GitHub would have them: on its parent, of its tree. */
  const recheckOf = new Map<string, string>();
  const adapter = make({
    place: PLACE,
    repo: REPO,
    repoNodeId: Effect.succeed("R_node"),
    lock: memoryJobLock(),
    stacks: memoryStackRecords(),
    runner,
    github: gh,
    gitData: {
      // A re-check, as the script's: `<head>-c` on the PR's branch, its checks as the script says.
      createCommit: (_, message, tree, parents) =>
        Effect.sync(() => {
          const sha = `${parents[0]}-c`;
          s.trees.set(sha, tree);
          s.made.set(sha, { parents: [...parents], message });
          recheckOf.set(sha, parents[0] ?? "");
          return sha;
        }),
      forceUpdateBranch: (_, branch, before, after) =>
        Effect.suspend(() => {
          const pr = s.sortedPrs().find((p) => p.headRefName === branch);
          if (pr === undefined) throw new Error(`no PR on ${branch}`);
          // GitHub moves the branch only from the head the move expects.
          if (s.trunkOf(branch) !== before)
            return Effect.fail(new GitHubFailed({ reason: "422 Update is not a fast forward" }));
          s.push(pr.number, after);
          if (recheckOf.get(after) === before)
            s.commitMessages.set(pr.number, [
              ...(s.commitMessages.get(pr.number) ?? []),
              Trailers.RECHECK_MESSAGE,
            ]);
          if (run.rebase.recheckPasses) s.checksOn.set(after, new Map([["ci", "Passed"]]));
          else if (run.rebase.recheckSkipped) s.checksOn.set(after, new Map());
          return Effect.void;
        }),
      setTitle: () => Effect.void,
      // A stack's job is the script's here (`scripted`): no layer of one reaches the adapter.
      updateBranches: () => Effect.die("a stack's job is the script's"),
      createRef: () => Effect.die("a stack's job is the script's"),
      deleteRef: () => Effect.die("a stack's job is the script's"),
    },
    hasKey: () => Effect.succeed(true),
    onPlan: () => Effect.succeed(false),
    job: (named) => Effect.sync(() => Option.fromNullishOr(queueJob(named))),
    finished: (id, result) =>
      Effect.sync(() => {
        told.push([id, result]);
        const j = jobs.get(id);
        if (j !== undefined) j.open = false;
      }),
    extended: (id, ms) =>
      queue === undefined
        ? Effect.die("an extension before any result")
        : run.entry(queue.jobExtended(id, ms)),
    history: { record: () => Effect.void, spent: () => Effect.void },
  });
  /** On the script itself: what adapter I does not take. */
  const scripted = (job: SandboxJob) =>
    job.stacked ||
    job.layers.length !== 1 ||
    job.layers.some((l) => l.isCrossRepository) ||
    run.rebase.refuse === "notPorted";
  const bypassed = new Set<string>();
  /**
   * Delivers the held request `k`'s attempt, ended so, and checks the adapter took it, or left it
   * for the runner to bring again (`not yet`), as the runner does, after its backoff.
   */
  const deliver = (k: string, ending: Runner.Result, ran: Ran | null, tries = 0) =>
    Effect.gen(function* () {
      const h = held.get(k);
      if (h === undefined) return yield* Effect.die("a delivery of a request never held");
      // A stopped attempt the script still ends: the runner delivers it all the same.
      if (h.state !== "Delivered") h.state = "Notifying";
      h.ending = ending;
      const r = h.request;
      const delivered: Delivered = {
        who: {
          requesterTag: r.requesterTag,
          installationId: r.installationId,
          repoId: r.repoId,
          requesterId: r.requesterId,
        },
        attempt: h.attempt,
        request: r,
        digest: h.digest,
        ran,
        ending,
        review: null,
        answer: null,
        metered: null,
      };
      // The runner's message, through the requester's consumer, as the platform would hand it.
      results.set(`${k}#${delivered.attempt}`, delivered);
      const taken = yield* dispatch([
        consumer({ runner, delivered: adapter.delivered, started: adapter.started }),
      ])(Sender.encode({ who: delivered.who, attempt: delivered.attempt }));
      if (taken === "left") {
        const now = yield* Clock.currentTimeMillis;
        return owe(k, now + Runner.TICK_MS * 2 ** Math.min(tries, 8), ending, ran, tries + 1);
      }
      if (taken !== "acked" || held.get(k)?.state !== "Delivered")
        return yield* Effect.die(`a delivery of ${r.requesterId} the adapter did not take`);
    });
  return {
    control,
    told,
    asked,
    held,
    owed,
    bypassed,
    deliver,
    setQueue: (q: Parameters<Jobs["results"]>[1]) => {
      queue = q;
    },
    sandbox: {
      start: (job: SandboxJob) => {
        if (scripted(job)) {
          bypassed.add(job.id);
          return run.rebase.start(job);
        }
        if (!jobs.has(job.id)) jobs.set(job.id, { spec: job, open: true });
        // The script logs each start; a job the adapter answers itself is one too.
        return Effect.map(adapter.sandbox.start(job), (answered) => {
          if (answered !== undefined) {
            run.gh.log.push(["sandbox.start", job.number, job.id]);
            const j = jobs.get(job.id);
            if (j !== undefined) j.open = false;
          }
          return answered;
        });
      },
      cancel: (id: string) =>
        Effect.andThen(
          Effect.sync(() => {
            const j = jobs.get(id);
            if (j !== undefined) j.open = false;
          }),
          // The script's own record of what the queue asked to stop, as over the script itself.
          Effect.andThen(
            run.rebase.cancel(id),
            bypassed.has(id) ? Effect.void : adapter.sandbox.cancel(id),
          ),
        ),
      waitsMs: adapter.sandbox.waitsMs,
    },
  };
};

const runs = new WeakMap<Run, ReturnType<typeof through>>();
const of = (run: Run) => {
  let t = runs.get(run);
  if (t === undefined) {
    t = through(run);
    runs.set(run, t);
  }
  return t;
};

/** What a test makes of the fake runner of `run`. */
export const runnerOf = (run: Run): Control => of(run).control;

export const scriptedJobs: Jobs = {
  sandbox: (run) => of(run).sandbox,
  results: (run, queue) =>
    Effect.gen(function* () {
      const t = of(run);
      t.setQueue(queue);
      const now = yield* Clock.currentTimeMillis;
      for (const c of run.rebase.completions.filter((x) => x.at <= now)) {
        run.rebase.completions = run.rebase.completions.filter((d) => d !== c);
        const owed = t.owed.get(c.id);
        if (owed !== undefined) {
          t.owed.delete(c.id);
          yield* t.deliver(owed.key, owed.ending, owed.ran, owed.tries);
          continue;
        }
        const k = t.asked.get(c.id);
        const request = k === undefined ? undefined : t.held.get(k)?.request;
        if (t.bypassed.has(c.id) || k === undefined || request === undefined) {
          yield* run.entry(queue.jobFinished(c.id, c.result));
          continue;
        }
        const { ending, ran } = asDelivered(c.result, request);
        yield* t.deliver(k, ending, ran);
      }
      // As a job's callback tells the queue, delivered again if the object was evicted.
      for (const [id, result] of t.told.splice(0)) yield* run.entry(queue.jobFinished(id, result));
    }).pipe(Effect.orDie),
};
