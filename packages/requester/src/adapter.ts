// The queue's `Sandbox` over the job runner, for a job on one PR: the Rust's `JobSandbox` as a
// requester. It asks the runner for a rebase or a fix, answers at once what needs no run of its
// own, stops a job its run ended without, and takes each delivered attempt back into the queue's
// terms. A stack's rebase is its run's (`stackRun.ts`): its start, its layers' deliveries and its
// cancel reach the run, under this adapter's lock. A stack's fix and re-check, and a fork's rebase,
// which the runner cannot push yet, are not ported here.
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
import { Provider as Providers, RepoConfig, type RepoName, Trailers } from "@mergeloop/core";
import type { GitData, GitHub } from "@mergeloop/github";
import {
  type JobResult,
  NotPorted,
  type Sandbox,
  SandboxError,
  type SandboxJob,
  SandboxNotYet,
} from "@mergeloop/queue";
import { Front } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ask, mayMergeOf, notYet } from "./ask.ts";
import { dropped } from "./consumer.ts";
import {
  ACCEPTING,
  type Delivered,
  type JobOf,
  ownedBy,
  type RunnerPort,
  type Taken,
  type Who,
} from "./contract.ts";
import type { JobLock } from "./jobLock.ts";
import { type History, JOB_WAIT_MS, type QueueJob } from "./queueJob.ts";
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
  settingsUrlOf,
  type Variant,
} from "./request.ts";
import { nextOf, validTitle } from "./result.ts";
import { ending } from "./stackEnd.ts";
import { make as makeStack, type StackRecords } from "./stackRun.ts";

export {
  DELIVERY_MARGIN_MS,
  digestOf,
  type History,
  JOB_WAIT_MS,
  type QueueJob,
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
    "behind" | "branchRules" | "branchSha" | "commitTree" | "commit"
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
  /** The queue's `jobExtended`: job `id` may take `ms` more from now. */
  readonly extended: (id: string, ms: number) => Effect.Effect<void, unknown>;
  readonly history: History;
}

const decodeSettings = Schema.decodeUnknownSync(RepoConfig.RepoSettings);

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
  (e: unknown): SandboxError | SandboxNotYet =>
    e instanceof SandboxError || e instanceof SandboxNotYet ? e : transient(what)(e);

const event = (e: Extract<JobResult, { kind: "event" }>["event"]): JobResult => ({
  kind: "event",
  event: e,
});

/** The Rust's sentence for a fix whose workspace has no key for its agent. */
export const noKey = (provider: Providers.Provider, settingsUrl: string | null): string => {
  const why = `the workspace has no ${Providers.name(provider)} API key for the agent`;
  return settingsUrl === null ? why : `${why}: add one in the dashboard's settings, ${settingsUrl}`;
};

export const make = (deps: Deps) => {
  const { place, repo, runner } = deps;
  if (runner.tag !== REQUESTER_TAG) throw new Error("the queue's adapter is built over its front");
  const stack = makeStack({
    place,
    repo,
    repoNodeId: deps.repoNodeId,
    runner,
    github: deps.github,
    refs: deps.gitData,
    onPlan: deps.onPlan,
    job: deps.job,
    history: deps.history,
    records: deps.stacks,
    lock: deps.lock,
    ended: ending({
      repo,
      repoNodeId: deps.repoNodeId,
      github: deps.github,
      git: deps.gitData,
      history: deps.history,
      finished: deps.finished,
    }),
    extended: deps.extended,
  });
  const jobNamed = (id: string, variant: Variant): JobOf => ({
    installationId: place.installationId,
    repoId: place.repoId,
    requesterId: requesterIdOf(id, variant),
  });

  /**
   * Whether the runner holds a request of queue job `id` it will deliver: a replayed start attaches
   * to it. One it is still accepting may yet go through or roll back, which the runner knows
   * within its stale window: neither attached nor started again, the start is asked again later.
   */
  const held = (id: string) =>
    Effect.flatMap(
      Effect.forEach(VARIANTS, (v) => runner.status(jobNamed(id, v))),
      (all) =>
        all.some((s) => s !== undefined && ACCEPTING.has(s.state))
          ? Effect.fail(notYet())
          : Effect.succeed(all.some((s) => s !== undefined)),
    );

  /**
   * A rebase of the PR onto the trunk's head as the job starts. One already on it the runner's
   * Publisher finds clean, and publishes as it is.
   */
  /**
   * Whether the credential for `task`'s provider is a ChatGPT login. A fork's job, which would
   * have none, is not ported (`start`): it never asks.
   */
  const planOf = (job: SandboxJob, task: "rebase" | "fix") =>
    deps.onPlan(RepoConfig.agentModel(decodeSettings(job.settings).agent, task)[0]);

  const rebase = (job: SandboxJob, variant: Variant) =>
    Effect.gen(function* () {
      const onto = yield* deps.github.branchSha(repo, job.trunk);
      const plan = yield* planOf(job, "rebase");
      yield* ask(
        runner,
        rebaseRequest(place, job, variant, yield* mayMergeOf(deps.github, repo, job), onto, plan),
      );
      return undefined;
    });

  /**
   * Whether `sha` is this re-check's own commit, as a replay finds one an earlier try made and
   * moved the branch to: read by its sha, which never lags a push, it is made on `head` alone, of
   * `head`'s tree, with the re-check's message.
   */
  const ownRecheck = (job: Extract<SandboxJob, { task: "recheck" }>, sha: string, tree: string) =>
    Effect.map(
      deps.github.commit(repo, sha),
      (c) =>
        c.parents.length === 1 &&
        c.parents[0] === job.head &&
        c.tree === tree &&
        c.message === Trailers.RECHECK_MESSAGE,
    );

  /**
   * The Rust's `push_recheck`: a new commit of `head`'s tree on it, for the checks to run again.
   * Safe to replay: a branch already at a commit an earlier try made is that try's, never moved by
   * anyone else, and no second commit is made.
   */
  const recheck = (job: Extract<SandboxJob, { task: "recheck" }>) =>
    Effect.gen(function* () {
      const branch = layerOf(job).headRefName;
      const tree = yield* deps.github.commitTree(repo, job.head);
      const moved = (now: string) =>
        Effect.map(ownRecheck(job, now, tree), (own) =>
          own ? event({ kind: "Fixed", head: now }) : event({ kind: "HeadMoved" }),
        );
      const now = yield* deps.github.branchSha(repo, branch);
      if (now !== job.head) return yield* moved(now);
      const sha = yield* deps.gitData.createCommit(repo, Trailers.RECHECK_MESSAGE, tree, [
        job.head,
      ]);
      const node = yield* deps.repoNodeId;
      const updated = yield* Effect.result(
        deps.gitData.forceUpdateBranch(node, branch, job.head, sha),
      );
      if (updated._tag === "Success") return event({ kind: "Fixed", head: sha });
      // The move is refused when the branch moved: the author pushed, or a try before this one.
      const after = yield* deps.github.branchSha(repo, branch);
      if (after !== job.head) return yield* moved(after);
      return {
        kind: "error",
        reason: `publishing failed: ${String(updated.failure)}`,
        agentUnavailable: null,
      } satisfies JobResult;
    });

  const start = (
    job: SandboxJob,
  ): Effect.Effect<JobResult | undefined, SandboxError | SandboxNotYet | NotPorted> =>
    Effect.gen(function* () {
      if (job.stacked) {
        // A stack's fix and re-check restack the layers above: their own seam, not yet ported.
        if (job.task !== "rebase")
          return yield* new NotPorted({ feature: "sandbox", where: "a stack's fix or re-check" });
        if (job.layers.length === 0)
          return yield* new NotPorted({ feature: "sandbox", where: "a stack with no layer" });
        // The queue ejects a stack with a fork's PR before it asks.
        if (job.layers.some((l) => l.isCrossRepository))
          return yield* new NotPorted({ feature: "sandbox", where: "a stack with a fork's PR" });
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
      if (yield* held(job.id).pipe(Effect.mapError(kept("the runner could not be asked"))))
        return undefined;
      if (job.task === "rebase")
        return yield* rebase(job, FIRST).pipe(Effect.mapError(kept("the rebase's start")));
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
        .pipe(Effect.mapError(transient("the fix's start")));
      if (behind)
        return yield* rebase(job, { beforeFix: true, merge: false }).pipe(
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
      yield* ask(runner, fixRequest(place, job, plan)).pipe(
        Effect.mapError(kept("the fix's start")),
      );
      return undefined;
    });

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
            Effect.forEach(
              VARIANTS,
              (v) =>
                Effect.flatMap(runner.status(jobNamed(id, v)), (s) =>
                  s === undefined ? Effect.void : runner.cancel(jobNamed(id, v), s.digest),
                ).pipe(Effect.ignore),
              { discard: true },
            ),
          ),
          stack.cancel(id),
        );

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
   * time). A merge the runner is still accepting may go through or roll back: not yet known.
   */
  const awaited = (d: Delivered, named: Named, id: string) =>
    Effect.gen(function* () {
      const now = yield* runner.status(Front.jobOf(d.who));
      if (now === undefined || now.attempt !== d.attempt || now.digest !== d.digest)
        return "no" as const;
      if (named.variant.merge) return "yes" as const;
      const merge = yield* runner.status(jobNamed(id, { ...named.variant, merge: true }));
      if (merge === undefined) return "yes" as const;
      return ACCEPTING.has(merge.state) ? ("not yet" as const) : ("no" as const);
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
      yield* deps.history.record(pr, events, key);
      if (d.metered !== null)
        yield* deps.history.spent({
          jobKey: id,
          attempt: rowAttempt(named.variant, d.attempt),
          pr,
          task: d.request.task === "fix" ? "fix" : "rebase",
          effort: d.request.settings.effort,
          metered: d.metered,
          events,
        });
      if (record === undefined) return yield* dropped(d, "its queue job is gone");
      const job = record.spec;
      if (!record.open) return yield* dropped(d, "its queue job has ended");
      // A stack's job takes its layers' deliveries alone (`stackRun.ts`): this is none of them.
      if (job.stacked) return yield* dropped(d, "its queue job is a stack's");
      const waits = yield* awaited(d, named, id);
      // Left unacked: the runner brings it again, by when the merge has gone through or not.
      if (waits === "not yet") return "leave" as const;
      if (waits === "no") return yield* dropped(d, "not the attempt its queue job waits for");
      const next = nextOf(d, named.variant, job.trunk);
      switch (next.kind) {
        case "again":
          yield* deps.history.record(
            pr,
            [{ kind: "merging-base", message: next.why }],
            `${key}:again`,
          );
          // The same rebase, onto the same head, as a merge: a second runner job, with as long
          // again from now. One the runner is still taking leaves this unacked, to come again.
          yield* deps.extended(id, JOB_WAIT_MS);
          // Closed meanwhile (the queue ends a job outside this lock): no merge for it.
          if (!(yield* open(named))) return yield* dropped(d, "its queue job has ended");
          if (
            yield* ask(
              runner,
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
              Effect.catchTag("SandboxNotYet", () => Effect.succeed(true)),
            )
          )
            return "leave" as const;
          break;
        case "retitle": {
          const branch = yield* deps.github.branchSha(repo, layerOf(job).headRefName);
          const result =
            branch !== d.request.expectedHead
              ? // The author pushed while the fix ran: their head is to be tested, their title kept.
                event({ kind: "HeadMoved" })
              : !validTitle(next.title)
                ? event({
                    kind: "FixFailed",
                    reason: `the agent proposed a title GitHub would not take: ${next.title}`,
                  })
                : yield* Effect.gen(function* () {
                    if (!(yield* open(named))) return undefined;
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
    sandbox: { start, cancel, waitsMs: JOB_WAIT_MS } satisfies Sandbox["Service"],
    delivered,
    started,
    /** Settles a stack's run again, or cancels it: the sweep's, over `Deps.stacks.owing`. */
    sweep: stack.sweep,
  };
};
