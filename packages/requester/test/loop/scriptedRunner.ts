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
// A stack's rebase goes through the adapter and the stack's run: the runner holds one request per
// layer and delivers each as the script's rebase of the whole stack would have it (`layerRuns`),
// and a fake of GitHub's refs holds the restack refs and moves the branches together, leased.
//
// A stack's fix and re-check go the same way: the fix's request is delivered as the script's fix
// of its layer, the re-check's commit created through the adapter, the layers above restacked,
// and every branch moved by the run's one update.
//
// Run through the script itself, as the adapter does not take them: a fork's job (the runner's
// fork push is yet to come), a test's own sandbox for a stack, and every job of a sandbox that a
// test refuses outright (`notPorted`).
import { Trailers } from "@mergeloop/core";
import { Checks, GitHubFailed } from "@mergeloop/github";
import type { JobResult as Ran } from "@mergeloop/protocol";
import type { JobResult, SandboxJob } from "@mergeloop/queue";
import { type Front, Job, type JobRunner, Runner, Sender } from "@mergeloop/sandbox";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type Jobs, REPO, type Run } from "../../../queue/test/support/Run.ts";
import { scriptRun } from "../../../queue/test/support/Scripted.ts";
import { QueueStore, RepoStore } from "../../../store/src/index.ts";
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
  const wrong = (what: string) => {
    throw new Error(`the adapter asked ${request.requesterId} with the wrong ${what}`);
  };
  /** A fix, one PR's or a stack layer's: its head, the commit it goes onto, its failures. */
  const holdsFix = (fix: Extract<SandboxJob, { task: "fix" }>) => {
    if (request.task !== "fix") return wrong("task");
    if (request.expectedHead !== fix.head || request.trunkSha !== fix.base) wrong("commits");
    if (request.update !== "rebase" || !request.agent) wrong("update");
    const asked = request.params.failures;
    if (asked.length !== Math.min(fix.failures.length, Job.FAILURES_MAX)) wrong("failures");
    fix.failures.slice(0, Job.FAILURES_MAX).forEach((f, i) => {
      const a = asked[i];
      if (a === undefined || a.name !== f.name) wrong("failures");
      // Cut only to fit: whole, if the job's failures fit the request.
      const whole = Job.bytesOf(JSON.stringify(fix.failures)) < Job.REQUEST_MAX_BYTES / 2;
      if (whole ? a?.details !== f.details : !f.details.startsWith(a?.details ?? "\0"))
        wrong("failures' details");
    });
  };
  // A stack layer's: its own PR, a rebase that only creates, the layer below named above the
  // bottom; what it goes onto is the run's, which its own tests hold.
  if (named.layer !== undefined) {
    const index = job.layers.findIndex((l) => l.number === named.layer);
    if (!job.stacked || index < 0 || request.prNumber !== named.layer) wrong("layer");
    // A fix of its layer only creates its commit, from the head the queue read, onto the layer
    // below as the queue read it (the trunk's head, for the bottom), as one PR's fix does.
    if (request.task === "fix") {
      if (job.task !== "fix" || index !== job.layer) return wrong("task");
      if (request.publishMode !== "createOnly") wrong("fix");
      if (request.trunk !== job.trunk) wrong("trunk");
      const below = job.layers[index - 1];
      if (
        request.base !== (below?.headRefName ?? null) ||
        request.upstream !== (below === undefined ? null : job.base)
      )
        wrong("layer below");
      if (
        JSON.stringify(request.settings) !==
        JSON.stringify(settingsOf(PLACE, job, "fix", false, false))
      )
        wrong("settings");
      return holdsFix(job);
    }
    if (request.task !== "rebase" || request.publishMode !== "createOnly") wrong("task");
    if (request.trunk !== job.trunk) wrong("trunk");
    if ((request.base === null) !== (index === 0)) wrong("layer below");
    return;
  }
  const pr = layerOf(job);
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
    holdsFix(job);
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
  /** A layer restacked above a fix or a re-check fails, saying this. */
  restackFails: string | undefined;
  /** How many runner jobs began: each new record and each fresh attempt. */
  readonly began: () => number;
  /**
   * One PR's rebase finds its head where GitHub says it is: on its trunk or not. By default the
   * script rebases a head whatever it is on.
   */
  asGitHubSays: boolean;
  /** How many of one PR's rebases its author pushes to, just before the sandbox starts them. */
  pushesBeforeStart: number;
  /** The deployment's sandbox switched off: the adapter starts no job, as the object's port. */
  switchedOff: boolean;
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
  /** The queue's store, where each job's record says when it began and when it is due. */
  let store: QueueStore["Service"] | undefined;
  /** The queue's stores as a start runs in its step: where its row records what it asks. */
  let stepStores: { queue: QueueStore["Service"]; repo: RepoStore["Service"] } | undefined;
  const holding = { count: 0, ends: "rollsBack" as "goesThrough" | "rollsBack", merges: false };
  const control: Control = {
    hold: (ends, count = 1, merges = false) => {
      holding.count = count;
      holding.ends = ends;
      holding.merges = merges;
    },
    timesOut: false,
    restackFails: undefined,
    began: () => began,
    asGitHubSays: false,
    pushesBeforeStart: 0,
    switchedOff: false,
  };
  let began = 0;
  const queueJob = (named: Named) => {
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
  /** The script's fix count of each stack's fix job, which its restack names its layers by. */
  const stackFixes = new Map<string, number>();
  /** The heads of the stacks' layers as their jobs found them. */
  const stackHeads = new Set<string>();
  /**
   * One PR's rebase is starting: the script rebases its head whatever it is on. One flag will do:
   * the queue takes one step at a time, and a step starts its jobs one after another.
   */
  let rebaseStarting = false;
  /** The restack refs GitHub holds, and each move of a stack's branches it made. */
  const restackRefs = new Map<string, string>();
  const stackMoves: Array<ReadonlyArray<readonly [string, string, boolean]>> = [];
  /** The script's rebase count of each stack's job: one per run of the stack, as the script's. */
  const stackRebases = new Map<string, number>();
  /**
   * A stack layer's attempt, as the script's rebase of the whole stack would have it: each layer
   * its own runner job, delivered one at a time. The script's failure, an agent not to be had, or
   * a conflict ends the first layer asked; else each layer is published as the script names it.
   */
  const layerRuns = (k: string, h: Held, job: SandboxJob, named: Named, now: number) =>
    Effect.gen(function* () {
      const script = run.rebase;
      const pr = job.layers.find((l) => l.number === named.layer);
      if (pr === undefined) return yield* Effect.die(`no layer #${named.layer}`);
      // The script logs and records a job's start once, whatever its layers: so does this.
      if (!script.started.includes(job.id)) {
        run.gh.log.push(["sandbox.start", job.number, job.id]);
        script.started.push(job.id);
      }
      // A job the script's runner loses: no result of it ever comes, as the script's own.
      if (script.lost) return;
      // The runner reads the PR first: on another head it runs nothing.
      if (s.trunkOf(pr.headRefName) !== h.request.expectedHead)
        return owe(k, now, HEAD_MOVED, null);
      if (control.timesOut && !named.variant.merge && h.request.update === "either")
        return owe(
          k,
          now,
          { _tag: "Failure", failure: "DeadlineExceeded", reason: "past 42 min" },
          null,
        );
      const at = now + Duration.toMillis(script.delay);
      const failed = (type: "failed" | "unavailable", reason: string) =>
        owe(
          k,
          at,
          { _tag: "Failure", failure: "Unfinished", reason },
          {
            outcome: { type, reason },
            events: [],
          },
        );
      // A stack layer's fix, as the script's: its failure, its title, or its commit, which the
      // runner only creates (`createOnly`): every branch moves with the run's one update.
      if (h.request.task === "fix") {
        script.fixes.push(job.task === "fix" ? job.failures.map((f) => f.name) : []);
        const n = script.fixes.length;
        stackFixes.set(job.id, n);
        if (script.fixFails !== undefined) return failed("failed", script.fixFails);
        if (script.fixGivesUp !== undefined) return failed("failed", script.fixGivesUp);
        if (script.fixRetitles) return failed("failed", `${RETITLED}a title the agent proposes`);
        const fixed = `${h.request.expectedHead}-f${n}`;
        s.made.set(fixed, { parents: [h.request.expectedHead], message: "fixed" });
        if (script.fixWorks) s.checksOn.set(fixed, new Map([["ci", "Passed"]]));
        return owe(k, at, { _tag: "Output", output: fixed }, null);
      }
      // A layer above a fix or a re-check goes onto it: named as the script's restack names it.
      // The run restacks above a re-check too, as the Rust's does, and as the script's re-check.
      if (job.task !== "rebase" && !named.variant.beforeFix) {
        if (control.restackFails !== undefined) return failed("failed", control.restackFails);
        const n = stackFixes.get(job.id) ?? script.fixes.length;
        const head = `${h.request.expectedHead}-s${n}`;
        s.made.set(head, { parents: [h.request.trunkSha], message: "restacked" });
        return owe(k, at, { _tag: "Output", output: head }, null);
      }
      let n = stackRebases.get(job.id);
      if (n === undefined) {
        script.rebasedAlready();
        n = script.rebases;
        if (n > script.maxRebases)
          throw new Error(`rebased #${job.number} ${n} times: the job is looping`);
        stackRebases.set(job.id, n);
      }
      if (script.fail !== undefined) return failed("failed", script.fail);
      if (script.unavailable !== undefined) return failed("unavailable", script.unavailable);
      if (script.conflictsOn.includes(job.number))
        return h.request.agent
          ? failed("failed", "the agent could not resolve it")
          : owe(k, at, { _tag: "Failure", failure: "Conflict", reason: "Conflict" }, null);
      // A stack rebased once sits on the trunk: a later rebase creates each layer as it is.
      const head = script.rebasesOnce && n > 1 ? h.request.expectedHead : `${pr.headRefName}-r${n}`;
      if (head !== h.request.expectedHead) {
        // A merge keeps the layer's head as its first parent; a replay sits on what it went onto.
        const parents =
          h.request.update === "merge"
            ? [h.request.expectedHead, h.request.trunkSha]
            : [h.request.trunkSha];
        s.made.set(head, { parents, message: "rebased" });
        script.publishedFrom.set(head, pr.headRefOid);
      }
      return owe(k, at, { _tag: "Output", output: head }, null);
    });
  /** The script runs request `k` of `job`: as asked, a fix behind its trunk as its rebase. */
  const runs = (k: string, h: Held, job: SandboxJob, named: Named) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (named.layer !== undefined) return yield* layerRuns(k, h, job, named, now);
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
      // The runner's run of the request, which the adapter counted as it asked it.
      const answered = yield* Effect.orDie(run.rebase.start(scripted, { counts: false }));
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
      if (h === undefined) return undefined;
      // A job whose script moved a branch as it began is past its publish, as a runner's would be.
      const published = [...asked].some(([id, at]) => at === k && run.rebase.published.has(id));
      const state = published && h.state === "Running:working" ? "Publishing:working" : h.state;
      return { attempt: h.attempt, digest: h.digest, state } satisfies Status;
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
  /**
   * A re-check's commit `sha` moved onto PR `n`'s branch: its message on the branch, if it is the
   * re-check's own, and its checks as the script says.
   */
  const rechecked = (n: number, sha: string, own: boolean) => {
    if (own)
      s.commitMessages.set(n as never, [
        ...(s.commitMessages.get(n as never) ?? []),
        Trailers.RECHECK_MESSAGE,
      ]);
    if (run.rebase.recheckPasses) s.checksOn.set(sha, new Map([["ci", "Passed"]]));
    else if (run.rebase.recheckSkipped) s.checksOn.set(sha, new Map());
    else if (run.rebase.recheckReportsSkipped) {
      s.checksOn.set(sha, new Map([["ci", "Passed"]]));
      s.skippedOn.set(sha, ["ci"]);
    }
  };
  /** The stacks' runs as the adapter keeps them: what a test reads of what is still owed. */
  const stackRecords = memoryStackRecords();
  const deps: Parameters<typeof make>[0] = {
    place: PLACE,
    repo: REPO,
    // GitHub's node id of the repo, which the queue's job ids begin with, as in production.
    repoNodeId: Effect.sync(() => s.repoNodeId),
    lock: memoryJobLock(),
    stacks: stackRecords,
    // Each run reported to the test's billing, as the server binds the requester's.
    runs: {
      counted: (key, isPrivate) =>
        Effect.suspend(() => run.billing?.jobStarted(isPrivate, key) ?? Effect.void),
      // A run refused, or never held, taken back as the billing's own refusal; one not run, as
      // the proxy's record says, as a run not run. As the server binds it.
      takenBack: (key, isPrivate, why) =>
        Effect.suspend(() =>
          why === "not run"
            ? (run.billing?.jobEnded(isPrivate, key) ?? Effect.void)
            : (run.billing?.jobRefused(isPrivate, key) ?? Effect.void),
        ),
    },
    runner,
    github: {
      ...gh,
      // The script rebases every layer of a stack each time, as the Rust's fake did: a stack
      // layer's head is behind what it goes onto, as the script's every other head the trunk.
      // So is the head of one PR's rebase as it starts: the script rebases it whatever it is on.
      behind: (repo, base, head) =>
        stackHeads.has(head) || rebaseStarting ? Effect.succeed(true) : gh.behind(repo, base, head),
    },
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
          // The script's re-check push that fails: GitHub's answer an error outside the PR.
          if (run.rebase.recheckPushFails > 0) {
            run.rebase.recheckPushFails -= 1;
            return Effect.fail(new GitHubFailed({ reason: "502" }));
          }
          s.push(pr.number, after);
          rechecked(pr.number, after, recheckOf.get(after) === before);
          return Effect.void;
        }),
      setTitle: () => Effect.void,
      // A stack's branches, moved together as GitHub's `updateRefs` moves them: all or none, each
      // only from the head it is leased on, a force-push only where the branches allow one.
      updateBranches: (_, moves) =>
        Effect.suspend(() => {
          if (moves.some((m) => s.trunkOf(m.branch) !== m.before))
            return Effect.fail(new GitHubFailed({ reason: "update refs: a branch moved" }));
          if (s.forbidsForce && moves.some((m) => m.force))
            return Effect.fail(new GitHubFailed({ reason: "update refs: no force-push" }));
          for (const m of moves) {
            if (m.after === m.before) continue;
            const pr = s.sortedPrs().find((p) => p.headRefName === m.branch);
            if (pr === undefined) throw new Error(`no PR on ${m.branch}`);
            s.push(pr.number, m.after);
            // A layer's re-check commit, as one PR's.
            if (recheckOf.get(m.after) === m.before) rechecked(pr.number, m.after, true);
          }
          stackMoves.push(moves.map((m) => [m.branch, m.after, m.force] as const));
          return Effect.void;
        }),
      createRef: (_, ref, sha) =>
        Effect.sync(() => {
          const had = restackRefs.get(ref);
          if (had !== undefined && had !== sha) throw new Error(`${ref} is elsewhere`);
          restackRefs.set(ref, sha);
        }),
      deleteRef: (_, ref) => Effect.sync(() => void restackRefs.delete(ref)),
    },
    hasKey: () => Effect.succeed(true),
    onPlan: () => Effect.succeed(false),
    job: (named) =>
      Effect.gen(function* () {
        const j = queueJob(named);
        if (j === undefined) return Option.none<QueueJob>();
        const from = store ?? stepStores?.queue;
        if (from === undefined) return yield* Effect.die("a job read before the queue's store");
        // When it began, and when it is due, as the queue's record has them now.
        const record = Option.getOrUndefined(yield* Effect.orDie(from.job(j.id)));
        // None recorded (a job never added, or pruned): none, as the server's port answers.
        if (record === undefined) return Option.none<QueueJob>();
        return Option.some({
          ...j,
          startedAt: record.startedAt,
          deadline: record.deadline,
          ...(Option.isSome(record.asked) ? { asked: record.asked.value } : {}),
        });
      }),
    // What its runner is about to be asked, on the job's row, as the server's object records it.
    asked: (id, requesterId) =>
      stepStores === undefined
        ? Effect.die("a start outside the queue's step")
        : Effect.asVoid(
            Effect.orDie(stepStores.repo.transaction(stepStores.queue.markAsked(id, requesterId))),
          ),
    finished: (id, result) =>
      Effect.sync(() => {
        told.push([id, result]);
        const j = jobs.get(id);
        if (j !== undefined) j.open = false;
      }),
    extended: (id, until) =>
      queue === undefined
        ? Effect.die("an extension before any result")
        : run.entry(queue.jobExtended(id, until)),
    history: { record: () => Effect.void, spent: () => Effect.void },
  };
  // One adapter a switch, over the same runner, records and lock: each call made through the one
  // the switch says now, as each alarm builds its port anew.
  const on = make(deps);
  const off = make({ ...deps, starts: false });
  const adapter = {
    get sandbox() {
      return (control.switchedOff ? off : on).sandbox;
    },
    get delivered() {
      return (control.switchedOff ? off : on).delivered;
    },
    get started() {
      return (control.switchedOff ? off : on).started;
    },
  };
  /**
   * On the script itself: what the adapter does not take, and a stack's job under a test's own
   * sandbox. A stack's rebase, fix and re-check otherwise run through the adapter and its run, a
   * layer at a time (`layerRuns`).
   */
  const scripted = (job: SandboxJob) =>
    (job.stacked && run.rebase.custom !== undefined) ||
    (!job.stacked && job.layers.length !== 1) ||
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
      // A hand-over that fails is not acked: the runner tells it again, as one left for later.
      const taken = yield* dispatch([
        consumer({ runner, delivered: adapter.delivered, started: adapter.started }),
      ])(Sender.encode({ who: delivered.who, attempt: delivered.attempt })).pipe(
        Effect.catch(() => Effect.succeed("left" as const)),
      );
      if (taken === "left") {
        const now = yield* Clock.currentTimeMillis;
        return owe(k, now + Runner.TICK_MS * 2 ** Math.min(tries, 8), ending, ran, tries + 1);
      }
      if (taken !== "acked" || held.get(k)?.state !== "Delivered")
        return yield* Effect.die(`a delivery of ${r.requesterId} the adapter did not take`);
    });
  return {
    control,
    stackGitHub: { moves: stackMoves, refs: restackRefs },
    stackRecords,
    told,
    asked,
    held,
    owed,
    bypassed,
    deliver,
    setQueue: (q: Parameters<Jobs["results"]>[1], s: QueueStore["Service"]) => {
      queue = q;
      store = s;
    },
    sandbox: {
      start: (job: SandboxJob) => {
        if (scripted(job)) {
          // A stack's fix or re-check of the queue's own script, with no fork's PR, is never the
          // script's: it is the adapter's to run.
          if (
            job.stacked &&
            job.task !== "rebase" &&
            run.rebase.custom === undefined &&
            run.rebase.refuse !== "notPorted" &&
            !job.layers.some((l) => l.isCrossRepository)
          )
            throw new Error(`a stack's ${job.task} sent to the script: ${job.id}`);
          bypassed.add(job.id);
          return run.rebase.start(job);
        }
        if (!jobs.has(job.id)) jobs.set(job.id, { spec: job, open: true });
        // The author pushes as the job is asked of the sandbox: after the queue read the branch.
        if (control.pushesBeforeStart > 0 && job.task === "rebase" && !job.stacked) {
          control.pushesBeforeStart -= 1;
          const pr = job.layers[0];
          if (pr !== undefined) s.push(pr.number, `${pr.headRefOid}-p`);
        }
        // A stack's layers the run rebases: all of a rebase's, those above a fix's or re-check's.
        if (job.stacked)
          for (const l of job.layers.slice(job.task === "rebase" ? 0 : job.layer + 1))
            stackHeads.add(l.headRefOid);
        // The script logs each start; a job the adapter answers itself is one too.
        const starting = Effect.acquireUseRelease(
          Effect.sync(() => {
            rebaseStarting = job.task === "rebase" && !job.stacked && !control.asGitHubSays;
          }),
          () =>
            Effect.gen(function* () {
              // The step's own stores, which the server's object writes the job's row through.
              const q = yield* Effect.serviceOption(QueueStore);
              const r = yield* Effect.serviceOption(RepoStore);
              if (Option.isSome(q) && Option.isSome(r))
                stepStores = { queue: q.value, repo: r.value };
              return yield* adapter.sandbox.start(job);
            }),
          () =>
            Effect.sync(() => {
              rebaseStarting = false;
            }),
        );
        return Effect.map(starting, (answered) => {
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
      // The adapter's, on what the runner says; a job the script answered itself asked nothing.
      ending: (id: string) => (bypassed.has(id) ? Effect.void : adapter.sandbox.ending(id)),
      stop: (id: string) =>
        Effect.andThen(
          Effect.sync(() => {
            const j = jobs.get(id);
            if (j !== undefined) j.open = false;
          }),
          // The script's own, as the script answers it; else the adapter's, on what the runner
          // says, with the script's record of what the queue asked to stop.
          bypassed.has(id)
            ? run.rebase.stop(id)
            : Effect.andThen(
                run.rebase.cancel(id),
                adapter.sandbox.stop?.(id) ?? Effect.succeed(true),
              ),
        ),
      // The script's own, as the script answers it; else the adapter's, on what the runner says.
      stoppable: (id: string) =>
        bypassed.has(id)
          ? run.rebase.stoppable(id)
          : (adapter.sandbox.stoppable?.(id) ?? Effect.succeed(true)),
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

/** The stacks' side of GitHub in `run`: each move of a stack's branches, and the restack refs. */
export const stackGitHubOf = (run: Run) => of(run).stackGitHub;

export const scriptedJobs: Jobs = {
  sandbox: (run) => of(run).sandbox,
  results: (run, queue) =>
    Effect.gen(function* () {
      const t = of(run);
      t.setQueue(queue, yield* QueueStore);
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
          // The script's own job: its run taken back as the queue's own script takes it back.
          if (c.result.kind === "error" && c.result.agentUnavailable !== null) {
            const back = yield* Effect.result(
              run.rebase.runs.takenBack(scriptRun(c.id), c.private ?? false, "not run"),
            );
            if (back._tag === "Failure") {
              run.rebase.completions = [...run.rebase.completions, { ...c, at: now + 60_000 }];
              continue;
            }
          }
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

/** The stacks' runs in `run`, as its adapter keeps them. */
export const stackRecordsIn = (run: Run) => of(run).stackRecords;
