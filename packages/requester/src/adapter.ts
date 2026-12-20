// The queue's `Sandbox` over the job runner, for a job on one PR: the Rust's `JobSandbox` as a
// requester. It asks the runner for a rebase or a fix, answers at once what needs no run of its
// own, stops a job its run ended without, and takes each delivered attempt back into the queue's
// terms. A stack's job is its run's (`stackRun.ts`), its rebase, a fix of a layer or a re-check:
// its start, its layers' deliveries and its cancel reach the run, under this adapter's lock. A
// fork's rebase, which the runner cannot push yet, is not ported here.
//
// Where the Rust's job did more, this does not: nothing is told of the review after a rebase, a
// fix or a re-check. The review gate compares the published head with the reviewed one itself.
//
// A delivered attempt is first checked to be ours (this requester, installation and repository):
// one that is not is left unacked, so the runner delivers it again to its own requester. Ours, it
// is taken in this order, each part safe to do again, as the runner delivers it until acked: what
// the job told, recorded to the PR's history; its spend, written under its queue job's key; what it
// means, to the queue, but only for a queue job still open whose latest request this attempt is
// (a late or replayed delivery changes nothing); then "ack", and the caller (`consumer.ts`) acks.
//
// While the runner is still accepting a request, nobody knows whether that job will exist; the
// runner knows within its stale window. So the adapter neither attaches to it nor counts it
// failed: a start answers "not yet" (`SandboxNotYet`), which the queue asks again by the same id,
// and a delivery whose meaning waits on it is left unacked ("leave"), which the runner tells
// again.
import { type Provider as Providers, RepoConfig, type RepoName } from "@mergeloop/core";
import type { GitData, GitHub } from "@mergeloop/github";
import {
  type BillingUnavailable,
  isBillingUnavailable,
  type JobResult,
  NotPorted,
  type Sandbox,
  SandboxError,
  type SandboxJob,
  SandboxNotYet,
} from "@mergeloop/queue";
import { Front, Runner } from "@mergeloop/sandbox";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { askCounted, heldOf, mayMergeOf, notYet } from "./ask.ts";
import { dropped } from "./consumer.ts";
import {
  ACCEPTING,
  type Delivered,
  type JobOf,
  OFF,
  ownedBy,
  type RunnerPort,
  SWITCHED_OFF,
  type Taken,
  type Who,
} from "./contract.ts";
import type { JobLock } from "./jobLock.ts";
import {
  type History,
  JOB_WAIT_MS,
  mergeWaitsUntil,
  type QueueJob,
  type RunCounts,
} from "./queueJob.ts";
import { pushRecheck } from "./recheck.ts";
import {
  FIRST,
  fixRequest,
  fromRequesterId,
  layerOf,
  type Named,
  type Place,
  partsOf,
  REQUESTER_TAG,
  rebaseRequest,
  requesterIdOf,
  rowAttempt,
  runKeyOf,
  settingsUrlOf,
  type Variant,
} from "./request.ts";
import { nextOf, noKey, notRun, unfinished, validTitle } from "./result.ts";
import { stillQueued } from "./stillQueued.ts";

export { noKey } from "./result.ts";

import { ending } from "./stackEnd.ts";
import { make as makeStack, STOPPED, type StackRecords } from "./stackRun.ts";

export {
  DELIVERY_MARGIN_MS,
  digestOf,
  type History,
  JOB_WAIT_MS,
  type QueueJob,
  type RunCounts,
  type Spent,
} from "./queueJob.ts";

export interface Deps {
  readonly place: Place;
  readonly repo: RepoName;
  /** The repo's GraphQL node id, which a branch's move names. */
  readonly repoNodeId: Effect.Effect<string, unknown>;
  readonly runner: RunnerPort;
  /** One step of a queue job's at a time: its delivery's, its cancel's. */
  readonly lock: JobLock;
  readonly github: Pick<
    GitHub["Service"],
    "behind" | "branchRules" | "branchSha" | "commitTree" | "commit" | "pullRequest" | "stackLayers"
  >;
  readonly gitData: Pick<
    GitData["Service"],
    "createCommit" | "forceUpdateBranch" | "setTitle" | "updateBranches" | "createRef" | "deleteRef"
  >;
  /** Each stack's run, kept beside its queue job's row. */
  readonly stacks: StackRecords;
  /** Whether the workspace has a key, or a plan, for `provider`'s models. */
  readonly hasKey: (provider: Providers.Provider) => Effect.Effect<boolean, unknown>;
  /**
   * Whether the workspace's credential for `provider`'s models is a ChatGPT login, not an API
   * key: the Rust's `on_plan`, asked as a job starts. Only OpenAI's can be.
   */
  readonly onPlan: (provider: Providers.Provider) => Effect.Effect<boolean, unknown>;
  /**
   * The queue job `named` names, as the queue recorded it, if it still has it: its id, its spec,
   * and whether it is open (no result yet).
   */
  readonly job: (named: Named) => Effect.Effect<Option.Option<QueueJob>, unknown>;
  /** The queue's `jobFinished`. */
  readonly finished: (id: string, result: JobResult) => Effect.Effect<void, unknown>;
  /**
   * Records, on queue job `id`'s row, the request its runner is about to be asked (a requester's
   * id), or none where nothing was sent after all: written before the ask is sent.
   */
  readonly asked: (id: string, requesterId: string | undefined) => Effect.Effect<void, unknown>;
  /**
   * Whether a new job may start: not while the deployment's sandbox is switched off, when a
   * delivery's next job (a merge of the trunk in) ends its job instead. A job started still has
   * its results taken.
   */
  readonly starts?: boolean;
  /** The queue's `jobExtended`: job `id` may take until `until`, in unix milliseconds. */
  readonly extended: (id: string, until: number) => Effect.Effect<void, unknown>;
  readonly history: History;
  /** Where each run asked of the runner is counted, and taken back. */
  readonly runs: RunCounts;
}

const decodeSettings = Schema.decodeUnknownSync(RepoConfig.RepoSettings);

/**
 * What a start records of the request it is about to ask (none where nothing was sent after all),
 * and the counts it asks by, where not the deployment's own.
 */
interface Mark {
  readonly record: (requesterId: string | undefined) => Effect.Effect<void, unknown>;
  readonly runs?: RunCounts;
}
const noMark: Mark = { record: () => Effect.void };

/** Why a start asks nothing yet: the count of a request asked before it cannot be taken back yet. */
export const EARLIER_KEPT = "an earlier request's count could not be taken back yet";

/** Why a rebase whose next step is a merge of the trunk in ends instead, the switch off. */
export const NO_MERGE_RETRY =
  "merging the trunk in instead needs a new sandbox job, and this deployment starts none now";

/** Every variant a queue job's requests may be. */
const VARIANTS: ReadonlyArray<Variant> = [
  FIRST,
  { beforeFix: true, merge: false },
  { beforeFix: false, merge: true },
  { beforeFix: true, merge: true },
];

const transient = (what: string) => (e: unknown) =>
  new SandboxError({ reason: `${what}: ${e instanceof Error ? e.message : String(e)}` });

/** `e` as the queue takes it: the adapter's own answers as they are, anything else transient. */
const kept =
  (what: string) =>
  (e: unknown): SandboxError | SandboxNotYet | BillingUnavailable =>
    e instanceof SandboxError || e instanceof SandboxNotYet || isBillingUnavailable(e)
      ? (e as SandboxError | SandboxNotYet | BillingUnavailable)
      : transient(what)(e);

const event = (e: Extract<JobResult, { kind: "event" }>["event"]): JobResult => ({
  kind: "event",
  event: e,
});

export const make = (deps: Deps) => {
  const { place, repo, runner } = deps;
  if (runner.tag !== REQUESTER_TAG) throw new Error("the queue's adapter is built over its front");
  const stack = makeStack({
    place,
    repo,
    repoNodeId: deps.repoNodeId,
    runner,
    github: deps.github,
    gitData: deps.gitData,
    hasKey: deps.hasKey,
    onPlan: deps.onPlan,
    job: deps.job,
    history: deps.history,
    runs: deps.runs,
    records: deps.stacks,
    lock: deps.lock,
    starts: deps.starts,
    ended: ending({
      repo,
      repoNodeId: deps.repoNodeId,
      github: deps.github,
      git: deps.gitData,
      history: deps.history,
      finished: deps.finished,
    }),
    // A stack's run waits as long again from each ask.
    extended: (id, ms) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => deps.extended(id, now + ms)),
  });
  const jobNamed = (id: string, variant: Variant): JobOf => ({
    installationId: place.installationId,
    repoId: place.repoId,
    requesterId: requesterIdOf(id, variant),
  });

  /**
   * Whether the credential for `task`'s provider is a ChatGPT login. A fork's job, which would
   * have none, is not ported (`start`): it never asks.
   */
  const planOf = (job: SandboxJob, task: "rebase" | "fix") =>
    deps.onPlan(RepoConfig.agentModel(decodeSettings(job.settings).agent, task)[0]);

  /**
   * Asks `request` of the runner as a run of `job`, counted first. A job with no `private` in its
   * spec, written before the spec said, counts as public.
   */
  const asked = (job: SandboxJob, request: Front.Asked, mark: Mark = noMark) =>
    askCounted(runner, mark.runs ?? deps.runs, job.id, job.private ?? false, request, mark.record);

  /** The request queue job `id`'s runner was last asked, as its row records it: none if none. */
  const earlierOf = (id: string) => {
    const parts = partsOf(id);
    return parts === undefined
      ? Effect.succeed(undefined)
      : Effect.map(deps.job({ ...parts, variant: FIRST }), (r) =>
          Option.isSome(r) ? r.value.asked : undefined,
        );
  };

  /**
   * The count of request `requesterId` of queue job `id` taken back, the runner holding none of
   * the job's runs: it never reached the runner. Whether it was; never fails.
   */
  const notHeld = (id: string, requesterId: string, isPrivate: boolean) =>
    Effect.match(deps.runs.takenBack(runKeyOf(id, requesterId), isPrivate, "not held"), {
      onFailure: () => false,
      onSuccess: () => true,
    });

  /**
   * A rebase of the PR onto the trunk's head as the job starts. As the Rust's `restack`, which reads
   * the branch as it is: one pushed to since the job was asked is the queue's to read again
   * (`HeadMoved`), and one already on its trunk is kept as it is, asked of no runner and counted
   * nothing. A fix's rebase first was asked because its head, read then, is behind.
   */
  const rebase = (job: SandboxJob, variant: Variant, mark: Mark = noMark) =>
    Effect.gen(function* () {
      const onto = yield* deps.github.branchSha(repo, job.trunk);
      if (!variant.beforeFix) {
        const pr = layerOf(job);
        const head = yield* deps.github.branchSha(repo, pr.headRefName);
        if (head !== pr.headRefOid) return event({ kind: "HeadMoved" });
        const behind = yield* deps.github
          .behind(repo, onto, head)
          // Unrelated histories: GitHub's compare finds no base, which the Rust's ancestry read as
          // not on it.
          .pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(true)));
        if (!behind) return event({ kind: "Rebased", head, base: onto });
      }
      const plan = yield* planOf(job, "rebase");
      const mayMerge = yield* mayMergeOf(deps.github, repo, job);
      // Counted only once nothing is left to read before the runner is asked.
      yield* asked(job, rebaseRequest(place, job, variant, mayMerge, onto, plan), mark);
      return undefined;
    });

  /** The Rust's `push_recheck` on the PR's branch, as the queue's job names it. */
  const recheck = (job: Extract<SandboxJob, { task: "recheck" }>) =>
    Effect.map(
      pushRecheck(deps, layerOf(job).headRefName, job.head),
      (r): JobResult =>
        r.kind === "pushed"
          ? event({ kind: "Fixed", head: r.sha })
          : r.kind === "moved"
            ? event({ kind: "HeadMoved" })
            : { kind: "error", reason: r.reason, agentUnavailable: null },
    );

  const start = (
    job: SandboxJob,
  ): Effect.Effect<
    JobResult | undefined,
    SandboxError | SandboxNotYet | NotPorted | BillingUnavailable
  > =>
    Effect.gen(function* () {
      if (job.stacked) {
        if (job.layers.length === 0)
          return yield* new NotPorted({ feature: "sandbox", where: "a stack with no layer" });
        // The queue ejects a stack with a fork's PR before it asks.
        if (job.layers.some((l) => l.isCrossRepository))
          return yield* new NotPorted({ feature: "sandbox", where: "a stack with a fork's PR" });
        // Switched off, only a run already begun goes on, to its end: none begins.
        if (
          deps.starts === false &&
          (yield* deps.stacks
            .read(job.id)
            .pipe(Effect.mapError(transient("the stack's record")))) === undefined
        )
          return yield* new NotPorted({ feature: OFF, where: SWITCHED_OFF });
        yield* stack.begin(job).pipe(Effect.mapError(kept("the stack's start")));
        return undefined;
      }
      if (job.layers.length !== 1)
        return yield* new NotPorted({ feature: "sandbox", where: "a job on other than one PR" });
      const pr = layerOf(job);
      if (job.task === "recheck")
        return yield* recheck(job).pipe(Effect.mapError(transient("the re-check's commit")));
      if (pr.isCrossRepository)
        return yield* new NotPorted({ feature: "sandbox", where: "a job on a PR from a fork" });
      // What its row says it was asked before, if anything: a start sent, its answer maybe lost.
      const earlier = yield* earlierOf(job.id).pipe(Effect.mapError(transient("the job's record")));
      // Switched off, a job never asked is not started, and no runner need be asked of it: its row
      // records an ask before it is sent.
      if (deps.starts === false && earlier === undefined)
        return yield* new NotPorted({ feature: OFF, where: SWITCHED_OFF });
      // A runner that cannot say whether it holds a job it was asked may hold it: not yet, the same
      // job, until its deadline, never a second job beside the first. One never asked is the
      // runner not reached, as any start's.
      const holds = yield* heldOf(
        runner,
        VARIANTS.map((v) => jobNamed(job.id, v)),
        earlier !== undefined,
      ).pipe(Effect.mapError(kept("the runner could not be asked")));
      if (holds) return undefined;
      // The runner holds none of the job's runs. What this start asks, if anything, its row records
      // first (`asked`), and its own ask settles its own count (`askCounted`).
      // What the row records now, and the last request this start recorded on it.
      let now: string | undefined;
      let sent: string | undefined;
      // Whether the earlier request's count is back: taken back before another is counted.
      let settled = false;
      const earlierRun = earlier === undefined ? undefined : runKeyOf(job.id, earlier);
      const mark: Mark = {
        record: (requesterId) =>
          Effect.andThen(
            deps.asked(job.id, requesterId),
            Effect.sync(() => {
              now = requesterId;
              if (requesterId !== undefined) sent = requesterId;
            }),
          ),
        runs: {
          // Another request is counted only once the earlier one's count is back: one that cannot
          // be taken back yet asks nothing now, and the row keeps it, for the start to come again.
          counted: (run, isPrivate) =>
            earlierRun === undefined || settled || run === earlierRun
              ? deps.runs.counted(run, isPrivate)
              : Effect.andThen(notHeld(job.id, earlier as string, job.private ?? false), (back) =>
                  back
                    ? Effect.andThen(
                        Effect.sync(() => {
                          settled = true;
                        }),
                        deps.runs.counted(run, isPrivate),
                      )
                    : Effect.fail(notYet(EARLIER_KEPT)),
                ),
          // The earlier request's own, taken back by its ask: back once, never again here.
          takenBack: (run, isPrivate, why) =>
            Effect.tap(deps.runs.takenBack(run, isPrivate, why), () =>
              Effect.sync(() => {
                if (run === earlierRun) settled = true;
              }),
            ),
        },
      };
      // Switched off, a job the runner holds goes on (above); one it does not is not asked now.
      const tried = yield* Effect.exit(
        deps.starts === false
          ? Effect.fail<SandboxError | SandboxNotYet | NotPorted | BillingUnavailable>(
              new NotPorted({ feature: OFF, where: SWITCHED_OFF }),
            )
          : unheld(job, mark),
      );
      // A request asked before and not again now never reached the runner: its count goes, once.
      // The same request asked again and refused had it taken back by its own ask already.
      if (earlier !== undefined && earlier !== now && earlier !== sent) {
        const back = settled || (yield* notHeld(job.id, earlier, job.private ?? false));
        // Where nothing is asked now, the row records the request until its count is taken back,
        // so a later start takes it back still.
        const recorded = sent === undefined ? earlier : undefined;
        const kept = back ? undefined : earlier;
        if (now === undefined && kept !== recorded) yield* Effect.ignore(deps.asked(job.id, kept));
      }
      return yield* tried;
    });

  /**
   * One PR's rebase or fix of queue job `job`, the runner holding none of its runs: what it reads
   * first, then its ask, or the answer that it needs none.
   */
  const unheld = (job: Exclude<SandboxJob, { readonly task: "recheck" }>, mark: Mark) =>
    Effect.gen(function* () {
      const pr = layerOf(job);
      if (job.task === "rebase")
        return yield* rebase(job, FIRST, mark).pipe(Effect.mapError(kept("the rebase's start")));
      // As the Rust's `fix_and_publish`: the head first, then the trunk, then the key.
      if (
        (yield* deps.github
          .branchSha(repo, pr.headRefName)
          .pipe(Effect.mapError(transient("the fix's start")))) !== job.head
      )
        return event({ kind: "HeadMoved" });
      // A fix of a PR behind its trunk brings it up to the trunk first, whose head runs its
      // checks again: CI ran the PR merged into the trunk, so a failure may be the trunk's.
      const behind = yield* deps.github
        .behind(repo, job.base, job.head)
        // Unrelated histories: GitHub's compare finds no base, which the Rust's ancestry read as
        // not on it.
        .pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(true)))
        .pipe(Effect.mapError(transient("the fix's start")));
      if (behind)
        return yield* rebase(job, { beforeFix: true, merge: false }, mark).pipe(
          Effect.mapError(kept("the fix's start")),
        );
      const settings = decodeSettings(job.settings);
      const [provider] = RepoConfig.agentModel(settings.agent, "fix");
      const keyed = yield* deps.hasKey(provider).pipe(Effect.mapError(transient("the key")));
      if (!keyed)
        return event({
          kind: "FixFailed",
          reason: noKey(provider, settingsUrlOf(place, job, pr.isCrossRepository)),
        });
      const plan = yield* planOf(job, "fix").pipe(Effect.mapError(transient("the key")));
      yield* asked(job, fixRequest(place, job, plan), mark).pipe(
        Effect.mapError(kept("the fix's start")),
      );
      return undefined;
    });

  /**
   * Under job `id`'s lock, each of its runners read (`seen`): a request its row says was asked,
   * none of its runs held, never reached the runner, and its count goes; the row's mark goes only
   * once it has. One a runner could not answer for may have run, and keeps its count; so does one
   * whose row `ran` says it did. A count kept that may be wrong (a runner that could not answer, a
   * take-back that failed) is told once (`unsettled`).
   */
  const unheldTakenBack = (
    id: string,
    seen: ReadonlyArray<"none" | "held" | "unknown">,
    ran: (record: QueueJob) => boolean,
  ) =>
    Effect.gen(function* () {
      const parts = partsOf(id);
      // A run held: that count is right.
      if (parts === undefined || seen.some((x) => x === "held")) return;
      const record = yield* Effect.orElseSucceed(deps.job({ ...parts, variant: FIRST }), () =>
        Option.none(),
      );
      if (Option.isNone(record) || record.value.asked === undefined || ran(record.value)) return;
      if (seen.some((x) => x === "unknown"))
        return yield* unsettled(id, "a runner could not answer");
      if (yield* notHeld(id, record.value.asked, record.value.spec.private ?? false))
        yield* Effect.ignore(deps.asked(id, undefined));
      else yield* unsettled(id, "its take-back failed");
    });

  /** A recorded ask whose count could not be settled as its job ends: kept, and told once. */
  const unsettled = (id: string, why: "a runner could not answer" | "its take-back failed") =>
    Effect.logWarning("a job's count could not be settled as it ended").pipe(
      Effect.annotateLogs({ job: id, why }),
    );

  /**
   * Asks the runner to stop every request of queue job `id` it holds. Never fails: an id of no
   * queue job's shape holds none.
   */
  const cancel = (id: string): Effect.Effect<void> =>
    partsOf(id) === undefined
      ? Effect.void
      : // After any delivery's step of the job: one that started its merge has it stopped here.
        // A stack's run then stops its own, under the same lock (it takes it itself).
        Effect.andThen(
          deps.lock.exclusively(
            id,
            Effect.gen(function* () {
              const seen = yield* Effect.forEach(VARIANTS, (v) =>
                Effect.flatMap(runner.status(jobNamed(id, v)), (s) =>
                  s === undefined
                    ? Effect.succeed("none" as const)
                    : // Held, whether or not it took the cancel.
                      Effect.as(
                        Effect.ignore(runner.cancel(jobNamed(id, v), s.digest)),
                        "held" as const,
                      ),
                ).pipe(Effect.orElseSucceed(() => "unknown" as const)),
              );
              // Asked once the queue's own ending has committed: the result its row has is that.
              yield* unheldTakenBack(id, seen, () => false);
            }),
          ),
          stack.cancel(id),
        );

  /**
   * Job `id` is about to end: what was asked for it that no runner holds is settled first, as
   * `cancel` settles it. Stops nothing, and never fails: a runner that cannot say, or a count that
   * cannot be taken back, keeps the count, and the job ends all the same.
   */
  const jobEnding = (id: string): Effect.Effect<void> =>
    partsOf(id) === undefined
      ? Effect.void
      : deps.lock.exclusively(
          id,
          Effect.gen(function* () {
            const seen = yield* Effect.forEach(VARIANTS, (v) =>
              Effect.map(runner.status(jobNamed(id, v)), (s) =>
                s === undefined ? ("none" as const) : ("held" as const),
              ).pipe(Effect.orElseSucceed(() => "unknown" as const)),
            );
            // Before the ending commits, a result on its row is a delivery's: that run ran.
            yield* unheldTakenBack(id, seen, (record) => !record.open);
          }),
        );

  /**
   * Asks job `id` to stop, as `cancel` does: whether it has stopped, the runner saying no request of
   * it still runs, with no call to it failed, and a stack's run stopped too (`stackRun.ts`). Not
   * yet: the queue asks again. A request in a phase that takes no cancel (its run ending, its
   * publish) is not stopped until it ends: the limit accepted is that one PR's own publish, which
   * the runner makes itself, may still land as it ends.
   */
  const stop = (id: string): Effect.Effect<boolean> =>
    partsOf(id) === undefined
      ? Effect.succeed(true)
      : Effect.match(
          Effect.gen(function* () {
            const ones = yield* deps.lock.exclusively(
              id,
              Effect.forEach(VARIANTS, (v) =>
                Effect.gen(function* () {
                  const s = yield* runner.status(jobNamed(id, v));
                  if (s === undefined || STOPPED.has(s.state)) return true;
                  yield* runner.cancel(jobNamed(id, v), s.digest);
                  return false;
                }),
              ),
            );
            const stackStopped = yield* stack.stop(id);
            return ones.every(Boolean) && stackStopped;
          }),
          { onFailure: () => false, onSuccess: (stopped) => stopped },
        );

  /**
   * Whether job `id`'s run is still before its publish: a stack's by its run's record alone; one
   * PR's where a request of it is in a runner state that takes a cancel. One that cannot be said
   * of is taken as past it: the job is left running, and asked of again at the next tick, as the
   * Rust leaves a job running whose head it cannot read.
   */
  const stoppable = (id: string): Effect.Effect<boolean> =>
    partsOf(id) === undefined
      ? Effect.succeed(false)
      : Effect.gen(function* () {
          const stacked = yield* stack.stoppable(id);
          if (stacked !== undefined) return stacked;
          for (const v of VARIANTS) {
            const s = yield* runner.status(jobNamed(id, v));
            if (s !== undefined && (Runner.ACCEPTS[s.state] ?? []).includes("Cancel")) return true;
          }
          return false;
        }).pipe(Effect.orElseSucceed(() => false));

  /** Whether `who` names a job of this requester, installation and repository. */
  const oursOf = (who: Who): Named | undefined => {
    const named = fromRequesterId(who.requesterId);
    // A stack layer's is its stack run's (`stackRun.ts`), never a one-PR job's.
    return named !== undefined && named.layer === undefined && ownedBy(runner.tag, place, who)
      ? named
      : undefined;
  };

  /**
   * Whether `who` can be a job this adapter asked for: this requester's, installation's and
   * repository's, its id one this requester makes. One whose queue job is gone since is still ours:
   * read, it is taken as changing nothing (`drop`).
   */
  const started = (who: Who): boolean => oursOf(who) !== undefined || stack.started(who);

  /**
   * Whether `d` is the attempt its queue job waits for: the runner's latest attempt of that very
   * request, and no later request of the job started (a merge after a rebase that ran out of
   * time: "merging"). A merge the runner is still accepting may go through or roll back: not yet
   * known.
   */
  const awaited = (d: Delivered, named: Named, id: string) =>
    Effect.gen(function* () {
      const now = yield* runner.status(Front.jobOf(d.who));
      if (now === undefined || now.attempt !== d.attempt || now.digest !== d.digest)
        return "no" as const;
      if (named.variant.merge) return "yes" as const;
      const merge = yield* runner.status(jobNamed(id, { ...named.variant, merge: true }));
      if (merge === undefined) return "yes" as const;
      return ACCEPTING.has(merge.state) ? ("not yet" as const) : ("merging" as const);
    });

  /**
   * Takes a delivered attempt: records, writes, tells the queue, then "ack", for the caller to ack;
   * or "leave", one not ours, or one whose meaning waits on a request still being accepted.
   */
  const delivered = (d: Delivered): Effect.Effect<Taken, unknown> =>
    Effect.gen(function* () {
      // A stack layer's is its run's alone.
      if (stack.started(d.who)) return yield* stack.delivered(d);
      const named = oursOf(d.who);
      const task = d.request.task;
      // Never acked here: its own requester is to have it. Only a rebase or a fix is the queue's.
      if (named === undefined || (task !== "rebase" && task !== "fix")) return "leave" as const;
      // Its queue job's id, as the queue made it (the repo's node id, the trunk, and the job's
      // name), read from the delivery: the lock's key, whether or not the queue still has the row.
      const lockKey = `${yield* deps.repoNodeId}/${d.request.trunk}/${named.pr}/${named.run}/${named.job}`;
      return yield* deps.lock.exclusively(lockKey, take(d, named, lockKey));
    });

  /** Whether the queue still has job `named` open, read now: before each write it leads to. */
  const open = (named: Named) =>
    Effect.map(deps.job(named), (r) => Option.isSome(r) && r.value.open);

  /** The step of a delivery of ours, alone among its job's: the job's row read first. */
  const take = (d: Delivered, named: Named, lockKey: string) =>
    Effect.gen(function* () {
      const pr = d.request.prNumber;
      const key = `${d.who.requesterId}:${d.attempt}`;
      const events = d.ran?.events ?? [];
      const record = Option.getOrUndefined(yield* deps.job(named));
      const id = record?.id ?? lockKey;
      // What it told and spent is kept whatever became of its queue job, its row pruned or not:
      // the delivery is the only way it leaves the runner, and the ack ends it.
      const run = runKeyOf(id, d.who.requesterId);
      yield* deps.history.record(pr, events, key);
      if (d.metered !== null)
        yield* deps.history.spent({
          jobKey: run,
          attempt: rowAttempt(named.variant, d.attempt),
          pr,
          task: d.request.task === "fix" ? "fix" : "rebase",
          effort: d.request.settings.effort,
          metered: d.metered,
          events,
        });
      // A run whose agent the provider would not run has its own count taken back, whatever
      // became of its queue job; one that cannot be is left unacked, to come again.
      if (notRun(d)) yield* deps.runs.takenBack(run, record?.spec.private ?? false, "not run");
      if (record === undefined) return yield* dropped(d, "its queue job is gone");
      const job = record.spec;
      if (!record.open) return yield* dropped(d, "its queue job has ended");
      // A stack's job takes its layers' deliveries alone (`stackRun.ts`): this is none of them.
      if (job.stacked) return yield* dropped(d, "its queue job is a stack's");
      const waits = yield* awaited(d, named, id);
      // Left unacked: the runner brings it again, by when the merge has gone through or not.
      if (waits === "not yet") return "leave" as const;
      if (waits === "no") return yield* dropped(d, "not the attempt its queue job waits for");
      // Its merge was taken, whether or not this delivery's step saw it through: the job waits for
      // the merge, to the same deadline however often this comes.
      if (waits === "merging") {
        yield* deps.extended(id, mergeWaitsUntil(record));
        return yield* dropped(d, "its merge was asked");
      }
      const next = nextOf(d, named.variant, job.trunk);
      switch (next.kind) {
        case "again":
          // Past the job's own deadline, which the lane has yet to take: a merge asked now would
          // have less than a merge is allowed, or no time at all. It is the timeout it is.
          if ((yield* Clock.currentTimeMillis) >= record.deadline) {
            yield* deps.finished(id, {
              kind: "error",
              reason: "the job timed out",
              agentUnavailable: null,
            });
            break;
          }
          // A merge of the trunk in is a new job, which nothing may start while the deployment's
          // sandbox is switched off: the rebase ends here, as one that could not be finished.
          if (deps.starts === false) {
            yield* deps.finished(
              id,
              unfinished(d, named.variant, job.trunk, `${next.reason}: ${NO_MERGE_RETRY}`),
            );
            break;
          }
          yield* deps.history.record(
            pr,
            [{ kind: "merging-base", message: next.why }],
            `${key}:again`,
          );
          // The same rebase, onto the same head, as a merge: a second runner job. One the runner
          // is still taking, or one whose ask failed, leaves this unacked, to come again.
          // Closed meanwhile (the queue ends a job outside this lock): no merge for it.
          if (!(yield* open(named))) return yield* dropped(d, "its queue job has ended");
          if (
            yield* asked(
              job,
              rebaseRequest(
                place,
                job,
                next.variant,
                true,
                d.request.trunkSha,
                d.request.settings.onPlan,
              ),
            ).pipe(
              Effect.as(false),
              Effect.catchIf(
                (e) => e instanceof SandboxNotYet,
                () => Effect.succeed(true),
              ),
            )
          )
            return "leave" as const;
          // Once the merge is asked: an ask that failed moves no deadline.
          yield* deps.extended(id, mergeWaitsUntil(record));
          break;
        case "retitle": {
          const branch = yield* deps.github
            .branchSha(repo, layerOf(job).headRefName)
            .pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(undefined)));
          const result =
            branch !== d.request.expectedHead
              ? // The author pushed while the fix ran, or the branch is gone: their head is to be
                // tested, their title kept.
                event({ kind: "HeadMoved" })
              : !validTitle(next.title)
                ? event({
                    kind: "FixFailed",
                    reason: `the agent proposed a title GitHub would not take: ${next.title}`,
                  })
                : yield* Effect.gen(function* () {
                    if (!(yield* open(named))) return undefined;
                    // Beside the lane, a PR no longer queued as asked keeps its title, as the Rust's.
                    if (!(yield* stillQueued(deps.github, repo, job)))
                      return event({ kind: "HeadMoved" });
                    yield* deps.gitData.setTitle(repo, layerOf(job).number, next.title);
                    yield* deps.history.record(
                      pr,
                      [{ kind: "retitled", message: next.title }],
                      `${key}:retitled`,
                    );
                    return event({ kind: "Retitled" });
                  });
          if (result === undefined) return yield* dropped(d, "its queue job has ended");
          yield* deps.finished(id, result);
          break;
        }
        case "result":
          yield* deps.finished(id, next.result);
          break;
      }
      return "ack" as const;
    });

  return {
    sandbox: {
      start,
      cancel,
      ending: jobEnding,
      stop,
      stoppable,
      waitsMs: JOB_WAIT_MS,
    } satisfies Sandbox["Service"],
    delivered,
    started,
    /** Settles a stack's run again, or cancels it: the sweep's, over `Deps.stacks.owing`. */
    sweep: stack.sweep,
    /** When a stack's run is next due a sweep (`stackRun.ts`, `dueAt`). */
    dueAt: stack.dueAt,
    /** A stack's run swept where due, settled again or given up (`stackRun.ts`, `sweepDue`). */
    sweepDue: stack.sweepDue,
  };
};
