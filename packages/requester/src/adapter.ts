// The queue's `Sandbox` over the job runner, for a job on one PR: the Rust's `JobSandbox` as a
// requester. It asks the runner for a rebase or a fix, answers at once what needs no run of its
// own, stops a job its run ended without, and takes each delivered attempt back into the queue's
// terms. A stack's job, and a fork's rebase, which the runner cannot push yet, are not ported here.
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
import {
  type Metered,
  Provider as Providers,
  RepoConfig,
  type RepoName,
  Trailers,
} from "@mergeloop/core";
import { Checks, type GitData, type GitHub } from "@mergeloop/github";
import type { JobEvent } from "@mergeloop/protocol";
import {
  type JobResult,
  NotPorted,
  type Sandbox,
  SandboxError,
  type SandboxJob,
  SandboxNotYet,
} from "@mergeloop/queue";
import { Front, JobRunner, Runner } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  ACCEPTING,
  type Delivered,
  type JobOf,
  type RunnerPort,
  type Taken,
  type Who,
} from "./contract.ts";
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

/** What an attempt spent, as the requester writes it to history: once per attempt. */
export interface Spent {
  /** Its queue job's id, as billing counts the job, whichever of its requests ran. */
  readonly jobKey: string;
  /** The queue job's own numbering of its requests' attempts (`rowAttempt`). */
  readonly attempt: number;
  readonly pr: number;
  readonly task: "rebase" | "fix";
  readonly effort: string;
  readonly metered: Metered.Summary;
  readonly events: ReadonlyArray<JobEvent>;
}

/** Where a delivered attempt goes besides the queue: the PR's history. */
export interface History {
  /** Records `events` on PR `pr`, once for `key`. */
  readonly record: (
    pr: number,
    events: ReadonlyArray<JobEvent>,
    key: string,
  ) => Effect.Effect<void, unknown>;
  readonly spent: (spent: Spent) => Effect.Effect<void, unknown>;
}

export interface Deps {
  readonly place: Place;
  readonly repo: RepoName;
  /** The repo's GraphQL node id, which a branch's move names. */
  readonly repoNodeId: Effect.Effect<string, unknown>;
  readonly runner: RunnerPort;
  readonly github: Pick<
    GitHub["Service"],
    "behind" | "branchRules" | "branchSha" | "commitTree" | "commit"
  >;
  readonly gitData: Pick<GitData["Service"], "createCommit" | "forceUpdateBranch" | "setTitle">;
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

/** A queue job, as the queue holds it. */
export interface QueueJob {
  readonly id: string;
  readonly spec: SandboxJob;
  /** It has no result yet. */
  readonly open: boolean;
}

/**
 * How long the queue waits for a request it started, from the job's record: the runner's whole
 * allowance for a job (`JOB_CEILING_MS`) and a margin for its stopping and its delivery's first
 * tries. A rebase that ran out of time and is asked again as a merge, a second runner job, gives
 * its queue job as long again from then (`Deps.extended`).
 */
export const DELIVERY_MARGIN_MS = 10 * 60_000;
export const JOB_WAIT_MS = Runner.JOB_CEILING_MS + DELIVERY_MARGIN_MS;

const decodeSettings = Schema.decodeUnknownSync(RepoConfig.RepoSettings);

/** Every variant a queue job's requests may be. */
const VARIANTS: ReadonlyArray<Variant> = [
  FIRST,
  { beforeFix: true, merge: false },
  { beforeFix: false, merge: true },
  { beforeFix: true, merge: true },
];

/** Why the runner refused a start for now, as a person reads it. */
const REFUSED = {
  AtCapacity: "the sandbox is at capacity",
  GitHubUnavailable: "the sandbox could not read the PR from GitHub",
  Accepting: "the sandbox is still taking the job",
} as const;

const transient = (what: string) => (e: unknown) =>
  new SandboxError({ reason: `${what}: ${e instanceof Error ? e.message : String(e)}` });

/** `e` as the queue takes it: the adapter's own answers as they are, anything else transient. */
const kept =
  (what: string) =>
  (e: unknown): SandboxError | SandboxNotYet =>
    e instanceof SandboxError || e instanceof SandboxNotYet ? e : transient(what)(e);

const notYet = () => new SandboxNotYet({ reason: REFUSED.Accepting });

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

  /** Whether a rebase onto the trunk may merge it in instead: the Rust's `merge_method`. */
  const mayMerge = (job: SandboxJob) =>
    Effect.map(deps.github.branchRules(repo, job.trunk), (rules) => {
      const allowed = job.mergeMethods ?? [];
      const method = Checks.mergeMethod(
        { ...rules, mergeMethods: rules.mergeMethods.filter((m) => allowed.includes(m)) },
        job.mergeMethod ?? "rebase",
      );
      return method !== "rebase";
    });

  const ask = (request: Parameters<RunnerPort["start"]>[0]) =>
    Effect.flatMap(
      Effect.catchTag(runner.start(request), "InvalidRequest", (e) =>
        Effect.fail(
          new SandboxError({ reason: `the job runner refused the request: ${e.reason}` }),
        ),
      ),
      (reply) => {
        switch (reply._tag) {
          case "Accepted":
            return Effect.succeed(undefined);
          // A start replayed as another reached it first: the job is this one's.
          case "IdReused":
            return Effect.succeed(undefined);
          // Still taking an earlier start of the same request: whether it will, it says later.
          case "Refused":
            return Effect.fail(
              reply.reason === "Accepting"
                ? notYet()
                : new SandboxError({ reason: REFUSED[reply.reason] }),
            );
        }
      },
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
      yield* ask(rebaseRequest(place, job, variant, yield* mayMerge(job), onto, plan));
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
      if (job.stacked || job.layers.length !== 1)
        return yield* new NotPorted({ feature: "sandbox", where: "a stack's job" });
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
      yield* ask(fixRequest(place, job, plan)).pipe(Effect.mapError(kept("the fix's start")));
      return undefined;
    });

  /**
   * Asks the runner to stop every request of queue job `id` it holds. Never fails: an id of no
   * queue job's shape holds none.
   */
  const cancel = (id: string): Effect.Effect<void> =>
    partsOf(id) === undefined
      ? Effect.void
      : Effect.forEach(
          VARIANTS,
          (v) =>
            Effect.flatMap(runner.status(jobNamed(id, v)), (s) =>
              s === undefined ? Effect.void : runner.cancel(jobNamed(id, v), s.digest),
            ).pipe(Effect.ignore),
          { discard: true },
        );

  /** Takes a delivery of ours that changes nothing, saying why: the caller acks it. */
  const drop = (d: Delivered, why: string) =>
    Effect.as(
      Effect.logInfo(`a delivery of ${d.who.requesterId}, attempt ${d.attempt}, dropped: ${why}`),
      "ack" as const,
    );

  /** Whether `who` names a job of this requester, installation and repository. */
  const oursOf = (who: Who): Named | undefined => {
    const named = fromRequesterId(who.requesterId);
    return named !== undefined &&
      who.requesterTag === runner.tag &&
      who.installationId === place.installationId &&
      who.repoId === place.repoId
      ? named
      : undefined;
  };

  /**
   * Whether `who` can be a job this adapter asked for: this requester's, installation's and
   * repository's, its id one this requester makes. One whose queue job is gone since is still ours:
   * read, it is taken as changing nothing (`drop`).
   */
  const started = (who: Who): boolean => oursOf(who) !== undefined;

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
      const named = oursOf(d.who);
      const task = d.request.task;
      // Never acked here: its own requester is to have it. Only a rebase or a fix is the queue's.
      if (named === undefined || (task !== "rebase" && task !== "fix")) return "leave" as const;
      const record = Option.getOrUndefined(yield* deps.job(named));
      // Its queue job's id, as the queue made it (the repo's node id, the trunk, and the job's
      // name): read again from the delivery when the queue has pruned the job's row.
      const id =
        record?.id ??
        `${yield* deps.repoNodeId}/${d.request.trunk}/${named.pr}/${named.run}/${named.job}`;
      const pr = d.request.prNumber;
      const key = `${d.who.requesterId}:${d.attempt}`;
      const events = d.ran?.events ?? [];
      // What it told and spent is kept whatever became of its queue job, its row pruned or not:
      // the delivery is the only way it leaves the runner, and the ack ends it.
      yield* deps.history.record(pr, events, key);
      if (d.metered !== null)
        yield* deps.history.spent({
          jobKey: id,
          attempt: rowAttempt(named.variant, d.attempt),
          pr,
          task,
          effort: d.request.settings.effort,
          metered: d.metered,
          events,
        });
      if (record === undefined) return yield* drop(d, "its queue job is gone");
      const job = record.spec;
      if (!record.open) return yield* drop(d, "its queue job has ended");
      const waits = yield* awaited(d, named, id);
      // Left unacked: the runner brings it again, by when the merge has gone through or not.
      if (waits === "not yet") return "leave" as const;
      if (waits === "no") return yield* drop(d, "not the attempt its queue job waits for");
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
          if (
            yield* ask(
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
                    yield* deps.gitData.setTitle(repo, layerOf(job).number, next.title);
                    yield* deps.history.record(
                      pr,
                      [{ kind: "retitled", message: next.title }],
                      `${key}:retitled`,
                    );
                    return event({ kind: "Retitled" });
                  });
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
  };
};

/** The digest the runner keys a request's job by, as a requester computes it. */
export const digestOf = JobRunner.digestOf;
