// A stack's rebase, run from its record (`stackMachine.ts`): the part that talks to GitHub and the
// runner. It runs in the repo's object, beside the queue, and the runner's messages are forwarded
// there (the Worker only forwards), so every step of one run (`begin`, a delivery, `cancel`,
// `sweep`) runs under the run's lock in that one instance (`StackDeps.lock`, the adapter's own): steps of
// one run never overlap. A step writes its transition, then makes what the record owes true in
// order, writing each action's completion before the next begins. Under the lock, a write that
// does not find the version it read is a defect, and fails the step.
//
// A step that dies part-way leaves a record that owes exactly what is left: the next step of the
// run finishes it. Every action is safe to do again: a ref made where it is, deleted where it is
// gone, a layer asked by the same name onto the same commits (the runner attaches), the queue told
// until a telling returned (`ended` must bear two calls), a stop asked until the runner says the
// layer stopped or never ran. A ref is only deleted because the record owes it gone, and stays
// owed until GitHub says it is gone.
//
// A fix or a re-check of a layer runs here too, as the Rust's `fix` and `recheck` with their
// `restack`: what it is for is decided from the layers' heads and written first (`taskOf`), the
// fix asked of its layer, or the re-check's commit created on it, each only created and held at
// the layer's restack ref; then the layers above restacked onto it, each from the head it sits on;
// then every branch moved together, the fixed layer's too. Unlike the Rust, which moved the fixed
// layer's branch first, no branch moves before every layer is ready: an ending short of that moves
// nothing, a fix's work included.
//
// The queue's adapter (`adapter.ts`) starts a stack's job here, hands it each layer's delivery and
// its cancel, and offers its sweep. Its `ended` is `stackEnd.ts`'s.
import {
  type Provider as Providers,
  RepoConfig,
  type RepoName,
  Spend,
  Trailers,
} from "@mergeloop/core";
import { type GitData, type GitHub, GitHubRateLimited } from "@mergeloop/github";
import type { JobResult, SandboxJob } from "@mergeloop/queue";
import { Front } from "@mergeloop/sandbox";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { askCounted, mayMergeOf, RequestRefused } from "./ask.ts";
import { dropped } from "./consumer.ts";
import {
  ACCEPTING,
  type Delivered,
  ownedBy,
  type RunnerPort,
  SWITCHED_OFF,
  type Taken,
  type Who,
} from "./contract.ts";
import type { JobLock } from "./jobLock.ts";
import { digestOf, type History, JOB_WAIT_MS, type QueueJob, type RunCounts } from "./queueJob.ts";
import {
  FIRST,
  fixRequest,
  fromRequesterId,
  layerRowAttempt,
  type Named,
  type Place,
  partsOf,
  REQUESTER_TAG,
  requesterIdOf,
  runKeyOf,
  settingsUrlOf,
} from "./request.ts";
import { nextOf, noKey, notRun } from "./result.ts";
import { type LayerAt, layerRebaseRequest, mayMergeAt, nextLayer, restackRef } from "./stack.ts";
import {
  again,
  asked,
  asking,
  askRecorded,
  askSettled,
  begun,
  cancelled,
  concluded,
  finished,
  givenUp,
  gone,
  halted,
  type InFlight,
  isAwaited,
  kept,
  LAYER_VARIANT,
  made,
  owed,
  published,
  REBASE,
  refusedAt,
  runOver,
  type StackOutcome,
  type StackRecord,
  type StackTask,
  type Stop,
  seenAt,
  settled,
  stopped,
  sweptAt,
  taken,
  told,
  unswept,
} from "./stackMachine.ts";

/**
 * Where a stack's runs are kept, by their queue job's id, beside its row in the repo's object.
 *
 * - **Forgetting:** a settled record is forgotten with its queue job's row, a day after the job
 *   finished, or once that row is gone, as the queue prunes its jobs; a failed run's delivery once the
 *   queue is told, or the run cancelled, as only the telling reads it. One that is not settled is
 *   kept past the row, for the sweep, until it settles or `SWEEPS_MAX` sweeps have failed; then it
 *   is logged loudly and forgotten. A record the sweep forgets has each ref its run could ever have
 *   made (`restackRefsOf`) deleted once more by name: an object that restarts loses its lock, and a
 *   request already on its way to GitHub may land after the replay deleted the ref. One pruned
 *   settled has not: the prune is the store's, which reaches no GitHub. A layer's job started late
 *   the same way runs no longer than the runner's own ceiling (`Runner.JOB_CEILING_MS`).
 * - **`ended`** runs under the run's lock: it must not call back into the run. It may be called
 *   twice for one outcome, so the step that moves the branches reads branches already at the new
 *   commits as done, not as moved by someone else.
 */
export interface StackRecords {
  readonly read: (id: string) => Effect.Effect<StackRecord | undefined, unknown>;
  /** Writes `next` only while the record is at `version` (0: none yet), in one step: if it did. */
  readonly write: (
    id: string,
    version: number,
    next: StackRecord,
  ) => Effect.Effect<boolean, unknown>;
  /** The queue jobs whose runs are not settled: a ref or a stop owed, or an ending not told. */
  readonly owing: Effect.Effect<ReadonlyArray<string>, unknown>;
}

/** How many failed sweeps an unsettled record is kept through, past its job's row. */
export const SWEEPS_MAX = 100;
/** A run's wait for its first sweep, doubled with each that leaves it owing, up to the bound. */
export const SWEEP_FIRST_MS = 60_000;
export const SWEEP_WAIT_MAX_MS = 30 * 60_000;

/** When a run the sweep saw `swept` is next due: its waits as the queue's own retries. */
export const sweepDueAt = (swept: { readonly count: number; readonly at: number }): number =>
  swept.at + Math.min(SWEEP_FIRST_MS * 2 ** Math.min(swept.count, 30), SWEEP_WAIT_MAX_MS);

/** What a sweep of a run came to: when it is next due (none: settled, or given up), and whether it ran. */
export interface Swept {
  readonly next: number | undefined;
  readonly ran: boolean;
  /** GitHub's rate limit met settling it: when it lifts, for the alarm to keep. */
  readonly limited?: number;
}

/** When GitHub's rate limit `cause` holds lifts, where it is one. */
export const limitIn = (cause: Cause.Cause<unknown>): number | undefined => {
  const e = Cause.findErrorOption(cause);
  return Option.isSome(e) && e.value instanceof GitHubRateLimited
    ? DateTime.toEpochMillis(e.value.until)
    : undefined;
};

/** Every restack ref the run of queue job `id`, on `layers`, could ever make: ours, by name. */
export const restackRefsOf = (id: string, layers: ReadonlyArray<number>): ReadonlyArray<string> =>
  layers.map((pr) => restackRef(id, pr));

/** The records in memory: a test's, and an object's until its table holds them. */
export const memoryStackRecords = (): StackRecords => {
  const records = new Map<string, StackRecord>();
  return {
    read: (id) => Effect.sync(() => records.get(id)),
    write: (id, version, next) =>
      Effect.sync(() => {
        if ((records.get(id)?.version ?? 0) !== version) return false;
        records.set(id, next);
        return true;
      }),
    owing: Effect.sync(() => [...records].filter(([, r]) => !settled(r)).map(([id]) => id)),
  };
};

export interface StackDeps {
  readonly place: Place;
  readonly repo: RepoName;
  readonly repoNodeId: Effect.Effect<string, unknown>;
  /** The queue's front. */
  readonly runner: RunnerPort;
  readonly github: Pick<
    GitHub["Service"],
    "behind" | "branchRules" | "branchSha" | "commit" | "commitTree"
  >;
  /** The restack refs, made and deleted, and a re-check's commit, with the App's token. */
  readonly gitData: Pick<GitData["Service"], "createRef" | "deleteRef" | "createCommit">;
  /** Whether the workspace has a key, or a plan, for `provider`'s models: a fix asks first. */
  readonly hasKey: (provider: Providers.Provider) => Effect.Effect<boolean, unknown>;
  readonly onPlan: (
    provider: RepoConfig.AgentSettings["provider"],
  ) => Effect.Effect<boolean, unknown>;
  readonly job: (named: Named) => Effect.Effect<Option.Option<QueueJob>, unknown>;
  readonly history: History;
  /** Where each layer's run asked of the runner is counted, and taken back. */
  readonly runs: RunCounts;
  readonly records: StackRecords;
  /** One step of a queue job's at a time: the adapter's own lock, shared with its steps. */
  readonly lock: JobLock;
  /** Whether a layer may be asked: not while the deployment's sandbox is switched off. */
  readonly starts?: boolean;
  /**
   * The run ended: told at least once, from the record, under the run's lock (it must not call
   * back into the run); safe to call twice. A created run's branches move here (`stackEnd.ts`).
   */
  readonly ended: (
    id: string,
    outcome: StackOutcome,
    job: SandboxJob,
  ) => Effect.Effect<void, unknown>;
  /**
   * The queue's `jobExtended`: the run may take `ms` more from now. Asked before each layer is
   * asked of the runner, a merge's retry too, for the runner's whole allowance for a job.
   */
  readonly extended: (id: string, ms: number) => Effect.Effect<void, unknown>;
}

const decodeSettings = Schema.decodeUnknownSync(RepoConfig.RepoSettings);
/** How many actions one step takes at most: far more than any stack asks. Hit, it fails. */
const STEPS = 1_000;
/** The runner's states of an attempt that no longer runs. */
export const STOPPED: ReadonlySet<string> = new Set(["Notifying", "Delivered", "Undeliverable"]);
const RESOLVED = Spend.eventKind("rebase", true);

export class StackDefect extends Error {}

type FixJob = Extract<SandboxJob, { readonly task: "fix" }>;

/** How a rebase of the whole stack before a fix of its bottom is asked, as one PR's. */
const BEFORE_FIX = { beforeFix: true, merge: false };

/** Whether the run's fix is yet to create its commit: its layer is asked as a fix, not a rebase. */
const fixing = (r: StackRecord) => r.task.kind === "fix" && r.fixed === null;

export const make = (deps: StackDeps) => {
  const { place, repo, runner, github, gitData, records } = deps;
  const refs = gitData;
  if (runner.tag !== REQUESTER_TAG) throw new Error("a stack's run is the queue's");
  const jobOf = (id: string, s: Stop): Front.JobOf => ({
    installationId: place.installationId,
    repoId: place.repoId,
    requesterId: requesterIdOf(id, s.variant, s.layer),
  });

  /** Writes `t` of the record `r` read: under the lock it is still `r`, or the step fails. */
  const write = (id: string, r: StackRecord, t: StackRecord | undefined) =>
    Effect.gen(function* () {
      if (t === undefined) return r;
      if (!(yield* records.write(id, r.version, t)))
        return yield* Effect.die(new StackDefect(`the record of ${id} moved under its lock`));
      return t;
    });

  /** The runner's name for the layer's request of `requesterId`, of this repository. */
  const jobOfAsk = (requesterId: string): Front.JobOf => ({
    installationId: place.installationId,
    repoId: place.repoId,
    requesterId,
  });

  /** Whether the runner says the layer `s` names no longer runs, after asking it to stop. */
  const stopOf = (id: string, s: Stop) =>
    Effect.gen(function* () {
      const now = yield* runner.status(jobOf(id, s));
      if (now === undefined || STOPPED.has(now.state)) return true;
      yield* runner.cancel(jobOf(id, s), now.digest);
      return false;
    });

  /** Makes what the record of queue job `id` owes true, in order; `job` to ask a layer. */
  const settle = (id: string, job: SandboxJob | undefined): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      /** The refs GitHub would not delete in this step: not asked again until the next. */
      const refused = new Set<string>();
      /** The asks settled, or tried, in this step: not tried again until the next. */
      const owing = new Set<string>();
      /** GitHub's rate limit a delete met: what asks GitHub nothing goes on, then it fails. */
      let limit: GitHubRateLimited | undefined;
      for (let step = 0; step < STEPS; step++) {
        let r = yield* records.read(id);
        if (r === undefined) return limit === undefined ? undefined : yield* limit;
        const o = owed(r);
        // Switched off, a run with a layer still to do ends before anything is made for it: a
        // re-check's commit, a ref the next layer would go onto, an ask the runner would refuse.
        // A re-check's next layer is its own: those below it are kept as they are.
        const left =
          job === undefined ? undefined : nextLayer(job, r.heads, r.progress, r.trunkSha)?.index;
        if (deps.starts === false && o.action.kind === "next" && left !== undefined) {
          r = yield* write(id, r, refusedAt(r, left, SWITCHED_OFF));
          continue;
        }
        // A layer about to be asked, its ref perhaps not yet made: not asked, its ref not made;
        // the run ends, the layer's stop asked, as the runner may hold an ask whose answer was lost.
        if (deps.starts === false && o.action.kind === "ask" && job !== undefined) {
          if (left !== o.action.inFlight.index)
            return yield* Effect.die(new StackDefect("the record asks another layer"));
          r = yield* write(id, r, stopped(r, o.action.inFlight.layer, SWITCHED_OFF));
          continue;
        }
        for (const m of o.make) {
          yield* refs.createRef(repo, m.ref, m.sha);
          r = yield* write(id, r, made(r, m.ref));
        }
        for (const ref of o.gone.filter((g) => !refused.has(g))) {
          if (limit !== undefined) break;
          const deleted = yield* Effect.result(refs.deleteRef(repo, ref));
          if (deleted._tag === "Success") r = yield* write(id, r, gone(r, ref));
          // GitHub's rate limit: still owed, and nothing more asked of GitHub until it lifts.
          else if (deleted.failure._tag === "GitHubRateLimited") limit = deleted.failure;
          else {
            // Still owed: whatever next settles the run, or the sweep, deletes it.
            refused.add(ref);
            yield* Effect.logWarning(`a restack ref is still owed gone: ${ref}`);
          }
        }
        // The run over: each ask the runner never held has its count taken back, as one PR's at
        // its job's end (`adapter.ts`, `unheldTakenBack`); one it held past its acceptance, that
        // ran, keeps it. One it is still accepting, or cannot say of, or whose take-back fails,
        // stays owed, tried once a step.
        for (const ask of o.asks.filter((a) => !owing.has(a))) {
          owing.add(ask);
          const now = yield* Effect.result(runner.status(jobOfAsk(ask)));
          if (now._tag === "Failure") continue;
          if (now.success !== undefined && ACCEPTING.has(now.success.state)) continue;
          if (now.success === undefined) {
            const run = runKeyOf(id, ask);
            const back = yield* Effect.result(deps.runs.takenBack(run, false, "not held"));
            if (back._tag === "Failure") {
              yield* Effect.logWarning(`a stack layer's count is still owed back: ${run}`);
              continue;
            }
          }
          r = yield* write(id, r, askSettled(r, ask));
        }
        const a = o.action;
        // Held by the limit: a stop, the runner's alone, still asked; anything else waits.
        if (limit !== undefined && a.kind !== "halt") return yield* limit;
        switch (a.kind) {
          case "wait":
            return;
          case "halt": {
            // Unconfirmed, or the runner not reached: the stop stays owed, for the next step. A
            // limit met ends the step as it is, whatever the runner answered.
            const confirmed =
              limit === undefined
                ? yield* stopOf(id, a.stop)
                : yield* Effect.orElseSucceed(stopOf(id, a.stop), () => false);
            if (!confirmed) return limit === undefined ? undefined : yield* limit;
            yield* write(id, r, halted(r));
            continue;
          }
          case "tell": {
            if (job === undefined) return;
            // Read again before anything is written of it: the queue closes a job outside the
            // lock, and a closed job's branches are not the run's to move.
            const q = yield* queued(id);
            if (q?.open !== true) {
              yield* write(id, r, cancelled(r));
              continue;
            }
            yield* deps.ended(id, a.outcome, q.spec);
            yield* write(id, r, told(r));
            continue;
          }
          case "ask": {
            if (job === undefined) return;
            const f = a.inFlight;
            const at = nextLayer(job, r.heads, r.progress, r.trunkSha);
            if (at === undefined || at.index !== f.index)
              return yield* Effect.die(new StackDefect("the record asks another layer"));
            const mayMerge = mayMergeAt(r.mayMerge, r.progress);
            const request = fixing(r)
              ? fixRequest(place, job as FixJob, f.onPlan)
              : layerRebaseRequest(place, job, at, f.variant, mayMerge, f.onPlan);
            // Each layer's run counted as it is asked, as the Rust's `counted` around each of its
            // sandbox calls: one already asked, asked again, counts nothing more. Refused for
            // now, or not yet taken: the step fails, and the next asks again.
            // A public repo's recorded once it is counted, as one PR's ask on its job's row: its
            // count is taken back once the run is over if the runner never held it. A count that
            // fails leaves any record an earlier start made. A private repo counts nothing, and
            // records nothing.
            const rid = request.requesterId;
            const recorded = (requesterId: string | undefined) =>
              Effect.gen(function* () {
                const now = yield* records.read(id);
                if (now === undefined) return;
                yield* write(
                  id,
                  now,
                  requesterId === undefined ? askSettled(now, rid) : askRecorded(now, rid),
                );
              });
            const refused = yield* askCounted(
              runner,
              deps.runs,
              id,
              job.private ?? false,
              request,
              job.private === true ? undefined : recorded,
            ).pipe(
              Effect.as(null),
              Effect.catchIf(
                (e) => e instanceof RequestRefused,
                (e) => Effect.succeed(e.reason),
              ),
            );
            // As the ask left it.
            r = (yield* records.read(id)) ?? r;
            // Refused for good: asked again, it is refused again. The run ends, saying why.
            if (refused !== null) {
              yield* write(id, r, stopped(r, f.layer, refused));
              continue;
            }
            const now = yield* runner.status(jobOf(id, f));
            // The runner holds another request under the layer's name, ours from an earlier
            // asking: it is stopped, and the run ends, saying why.
            if (now !== undefined && now.digest !== f.digest) {
              yield* write(
                id,
                r,
                stopped(r, f.layer, "the job runner holds another request under the layer's name"),
              );
              continue;
            }
            // Started: the queue waits on the layer in flight, however many came before it. An
            // ask that failed moves no deadline; a step that dies here asks again and attaches.
            yield* deps.extended(id, JOB_WAIT_MS);
            yield* write(id, r, asked(r));
            continue;
          }
          case "next": {
            if (job === undefined) return;
            const at = nextLayer(job, r.heads, r.progress, r.trunkSha);
            // A re-check's commit, created on its layer's head and held at its restack ref: no
            // branch moves until every layer does. GitHub chooses its sha, so the record follows
            // this one call; a step that dies before the write makes another, which nothing holds.
            if (r.task.kind === "recheck" && r.fixed === null && job.task === "recheck") {
              const layer = job.layers[r.task.index];
              if (layer === undefined) return yield* Effect.die(new StackDefect("no layer"));
              const tree = yield* github.commitTree(repo, job.head);
              const sha = yield* gitData.createCommit(repo, Trailers.RECHECK_MESSAGE, tree, [
                job.head,
              ]);
              yield* write(id, r, published(r, sha, restackRef(id, layer.number)));
              continue;
            }
            // A fix, asked of its layer before the layers above go onto what it creates.
            if (fixing(r) && at !== undefined && job.task === "fix") {
              const [provider] = RepoConfig.agentModel(decodeSettings(job.settings).agent, "fix");
              const onPlan = yield* deps.onPlan(provider);
              const request = fixRequest(place, job, onPlan);
              const digest = yield* digestOf({ ...request, requesterTag: REQUESTER_TAG });
              yield* write(
                id,
                r,
                asking(
                  r,
                  { index: at.index, layer: at.pr.number, variant: FIRST, digest, onPlan },
                  null,
                ),
              );
              continue;
            }
            if (at === undefined) {
              yield* write(id, r, finished(r));
              continue;
            }
            // Unrelated histories: GitHub's compare finds no base, which the Rust's ancestry read
            // as not on it.
            const behind = yield* github
              .behind(repo, at.onto, at.head)
              .pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(true)));
            if (!behind) {
              yield* write(id, r, kept(r, at.index, at.head));
              continue;
            }
            const [provider] = RepoConfig.agentModel(decodeSettings(job.settings).agent, "rebase");
            const onPlan = yield* deps.onPlan(provider);
            // A rebase of the whole stack before a fix of its bottom asks as that, as one PR's.
            const variant =
              r.task.kind === "rebase" && r.task.beforeFix ? BEFORE_FIX : LAYER_VARIANT;
            const mayMerge = mayMergeAt(r.mayMerge, r.progress);
            const request = layerRebaseRequest(place, job, at, variant, mayMerge, onPlan);
            const digest = yield* digestOf({ ...request, requesterTag: REQUESTER_TAG });
            yield* write(
              id,
              r,
              asking(
                r,
                { index: at.index, layer: at.pr.number, variant, digest, onPlan },
                at.ontoRef === null ? null : { ref: at.ontoRef, sha: at.onto },
              ),
            );
            continue;
          }
        }
      }
      return yield* Effect.die(new StackDefect(`a step of ${id} did not settle in ${STEPS}`));
    });

  /** The queue job `id` names, if the queue still has it. */
  const queued = (id: string) =>
    Effect.gen(function* () {
      const parts = partsOf(id);
      if (parts === undefined) return undefined;
      return Option.getOrUndefined(yield* deps.job({ ...parts, variant: FIRST }));
    });

  /**
   * The first thing every step does under the run's lock: the queue's job read. Open, its spec;
   * closed or gone, the step becomes the cancel (the run cancelled, its stop and refs owed and
   * settled), and none.
   */
  const stillQueued = (id: string, q: QueueJob | undefined) =>
    Effect.gen(function* () {
      if (q?.open === true) return q.spec;
      const r = yield* records.read(id);
      if (r !== undefined) yield* write(id, r, cancelled(r));
      yield* settle(id, undefined);
      return undefined;
    });

  /**
   * What stack job `job`'s run is for, from its layers' heads as the run found them, or the
   * queue's result at once. As the Rust's `fix_and_publish`: a fix's head first, and the layer
   * below's for a layer above the bottom, then a bottom behind the trunk (the whole stack rebased
   * first, its result the queue's), then the key. A re-check's head first.
   */
  const taskOf = (
    job: SandboxJob,
    heads: ReadonlyArray<string>,
  ): Effect.Effect<{ readonly task: StackTask } | { readonly result: JobResult }, unknown> =>
    Effect.gen(function* () {
      if (job.task === "rebase") return { task: REBASE } as const;
      const index = job.layer;
      // No heads: the author's push is read afresh at the queue's next tick.
      const moved = { result: { kind: "event", event: { kind: "HeadMoved" } } } as const;
      if (heads[index] !== job.head) return moved;
      if (job.task === "recheck") return { task: { kind: "recheck", index } } as const;
      // The fix starts at the layer below as the queue read it: moved since, it is not the base.
      if (index > 0 && heads[index - 1] !== job.base) return moved;
      // CI ran the stack merged into the trunk, so a failure may be the trunk's: a bottom behind
      // it is brought up to it first, with every layer above, whose new heads run the checks.
      // Unrelated histories: GitHub's compare finds no base, which the Rust's ancestry read as
      // not on it.
      if (
        index === 0 &&
        (yield* github
          .behind(repo, job.base, job.head)
          .pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(true))))
      )
        return { task: { kind: "rebase", beforeFix: true } } as const;
      const [provider] = RepoConfig.agentModel(decodeSettings(job.settings).agent, "fix");
      if (!(yield* deps.hasKey(provider))) {
        const reason = noKey(provider, settingsUrlOf(place, job, false));
        return { result: { kind: "event", event: { kind: "FixFailed", reason, heads } } } as const;
      }
      return { task: { kind: "fix", index } } as const;
    });

  /** Begins the run of stack job `job` while the queue has the job open, else cancels it. */
  const begin = (job: SandboxJob): Effect.Effect<void, unknown> =>
    deps.lock.exclusively(
      job.id,
      Effect.gen(function* () {
        if (!job.stacked) throw new Error("not a stack's job");
        if ((yield* stillQueued(job.id, yield* queued(job.id))) === undefined) return;
        if ((yield* records.read(job.id)) === undefined) {
          const heads = yield* Effect.forEach(job.layers, (l) =>
            github.branchSha(repo, l.headRefName),
          );
          const decided = yield* taskOf(job, heads);
          const layers = job.layers.map((l) => l.number as number);
          // Decided before any layer is asked: the run's ending, written as its first record.
          const fresh =
            "result" in decided
              ? (concluded(
                  { ...begun(layers, heads, "", false), version: 0 },
                  decided.result,
                ) as StackRecord)
              : begun(
                  layers,
                  heads,
                  yield* github.branchSha(repo, job.trunk),
                  yield* mayMergeOf(github, repo, job),
                  decided.task,
                );
          yield* write(job.id, { ...fresh, version: 0 }, fresh);
        }
        yield* settle(job.id, job);
      }),
    );

  /** Whether `who` can be a layer's job of this repo's stacks. */
  const started = (who: Who): boolean =>
    ownedBy(REQUESTER_TAG, place, who) && fromRequesterId(who.requesterId)?.layer !== undefined;

  /**
   * Takes a layer's delivered attempt, under its run's lock: the queue's job read first, the spend
   * then kept, and whether it is the one awaited decided from the record and the runner alone,
   * before anything is read of GitHub. What it cannot read is left for the runner to tell again.
   */
  const delivered = (d: Delivered): Effect.Effect<Taken, unknown> =>
    Effect.gen(function* () {
      const named = fromRequesterId(d.who.requesterId);
      const layer = named?.layer;
      if (
        named === undefined ||
        layer === undefined ||
        !started(d.who) ||
        (d.request.task !== "rebase" && d.request.task !== "fix")
      )
        return "leave" as const;
      // The queue job's id, from the delivery: the lock's key, whether or not the row is kept.
      const id = `${yield* deps.repoNodeId}/${d.request.trunk}/${named.pr}/${named.run}/${named.job}`;
      return yield* deps.lock.exclusively(
        id,
        Effect.gen(function* () {
          const q = Option.getOrUndefined(yield* deps.job(named));
          const events = d.ran?.events ?? [];
          // What it told and spent is kept whatever becomes of the run: the ack ends it.
          const run = runKeyOf(q?.id ?? id, d.who.requesterId);
          yield* deps.history.record(layer, events, `${d.who.requesterId}:${d.attempt}`);
          if (d.metered !== null)
            yield* deps.history.spent({
              jobKey: run,
              attempt: layerRowAttempt(layer, named.variant, d.attempt),
              pr: layer,
              task: d.request.task === "fix" ? "fix" : "rebase",
              effort: d.request.settings.effort,
              metered: d.metered,
              events,
            });
          // A layer's run whose agent the provider would not run has its own count taken back,
          // no other layer's; one that cannot be is left unacked, to come again.
          if (notRun(d)) yield* deps.runs.takenBack(run, q?.spec.private ?? false, "not run");
          // Delivered: the runner held its layer's request, which ran. Its ask is settled now, its
          // count right (or taken back above), and the run's end asks nothing of it.
          const ran = yield* records.read(id);
          if (ran !== undefined) yield* write(id, ran, askSettled(ran, d.who.requesterId));
          const spec = yield* stillQueued(id, q);
          if (spec === undefined) return yield* dropped(d, "its stack's job has ended");
          if (!spec.stacked) return yield* dropped(d, "its queue job is not a stack's");
          const r = yield* records.read(id);
          if (r === undefined) return "leave" as const;
          const now = yield* runner.status(Front.jobOf(d.who));
          if (
            !isAwaited(r, layer, named.variant, d.digest) ||
            now?.attempt !== d.attempt ||
            (d.request.task === "fix") !== fixing(r)
          ) {
            yield* settle(id, spec);
            return yield* dropped(d, "not the layer its stack waits on");
          }
          // The fix created its commit, held at its layer's ref: the layers above go onto it.
          // Failed, the run ends with its delivery, as one PR's fix.
          if (d.request.task === "fix") {
            yield* write(
              id,
              r,
              d.ending._tag === "Output"
                ? published(r, d.ending.output, restackRef(id, layer))
                : taken(r, d, layer, named.variant, null, restackRef(id, layer)),
            );
            yield* settle(id, spec);
            return "ack" as const;
          }
          // Merge or replay, from what GitHub holds, never from what the job says it made.
          let created: { sha: string; merged: boolean; resolved: boolean } | null = null;
          if (d.ending._tag === "Output") {
            const commit = yield* Effect.result(github.commit(repo, d.ending.output));
            if (commit._tag === "Failure") return "leave" as const;
            created = {
              sha: d.ending.output,
              merged: commit.success.parents.length > 1,
              resolved: events.some((e) => e.kind === RESOLVED),
            };
          }
          // A replay that may merge ran out of time: the same layer is asked again as a merge of
          // its base, as one PR's rebase is (`nextOf`). Switched off, it is not: the layer failed.
          const retry = created === null ? nextOf(d, named.variant, spec.trunk) : undefined;
          if (retry?.kind === "again" && deps.starts !== false) {
            const at = nextLayer(spec, r.heads, r.progress, r.trunkSha) as LayerAt;
            const f = r.inFlight as InFlight;
            const mayMerge = mayMergeAt(r.mayMerge, r.progress);
            const request = layerRebaseRequest(place, spec, at, retry.variant, mayMerge, f.onPlan);
            const digest = yield* digestOf({ ...request, requesterTag: REQUESTER_TAG });
            yield* deps.history.record(
              layer,
              [{ kind: "merging-base", message: retry.why }],
              `${d.who.requesterId}:again`,
            );
            yield* write(
              id,
              r,
              again(r, d, layer, named.variant, { variant: retry.variant, digest }),
            );
            yield* settle(id, spec);
            return "ack" as const;
          }
          yield* write(id, r, taken(r, d, layer, named.variant, created, restackRef(id, layer)));
          yield* settle(id, spec);
          return "ack" as const;
        }),
      );
    });

  /** Stops the run of queue job `id`: never failing; what it could not do stays owed. */
  const cancel = (id: string): Effect.Effect<void> =>
    Effect.catchCause(
      deps.lock.exclusively(
        id,
        Effect.gen(function* () {
          const r = yield* records.read(id);
          if (r === undefined) return;
          yield* write(id, r, cancelled(r));
          yield* settle(id, undefined);
        }),
      ),
      (cause) => Effect.logWarning("a stack's cancel left something owed", cause),
    );

  /**
   * Stops the run of queue job `id`, as `cancel` does: whether it has stopped, the runner saying
   * every layer it asked no longer runs and its restack refs are gone. A count still owed back
   * holds no stop: it stays on the record. Not yet: the queue asks again.
   */
  const stop = (id: string): Effect.Effect<boolean> =>
    Effect.match(
      deps.lock.exclusively(
        id,
        Effect.gen(function* () {
          const r = yield* records.read(id);
          if (r === undefined) return true;
          // Past its publish (its branches moved, or to move, as it tells the queue): not stopped,
          // whoever asks; it tells the queue what it did.
          if (r.phase === "ending" && r.outcome?.kind === "created") return false;
          yield* write(id, r, cancelled(r));
          yield* settle(id, undefined);
          const now = yield* records.read(id);
          return now === undefined || runOver(now);
        }),
      ),
      { onFailure: () => false, onSuccess: (stopped) => stopped },
    );

  /** Settles the run again, as its job `q` is: open, its spec; closed or gone, cancelled. */
  const settledAgain = (id: string, q: QueueJob | undefined) =>
    Effect.gen(function* () {
      const spec = yield* stillQueued(id, q);
      if (spec !== undefined) yield* settle(id, spec);
    });

  /** Settles queue job `id`'s run again, or cancels it if its job closed: the sweep's call. */
  const sweep = (id: string): Effect.Effect<void, unknown> =>
    deps.lock.exclusively(
      id,
      Effect.flatMap(queued(id), (q) => settledAgain(id, q)),
    );

  /**
   * When queue job `id`'s run is next due a sweep, as its record says: first seen at `now`, noted
   * then, due a minute on. None: settled, or gone.
   */
  const dueAt = (id: string, now: number): Effect.Effect<number | undefined, unknown> =>
    deps.lock.exclusively(
      id,
      Effect.gen(function* () {
        const r = yield* records.read(id);
        if (r === undefined || settled(r)) return undefined;
        const seen = r.swept === undefined ? yield* write(id, r, seenAt(r, now)) : r;
        return sweepDueAt(seen.swept ?? { count: 0, at: now });
      }),
    );

  /**
   * Gives up the run of `r`, loudly: each restack ref its run could have made deleted once more by
   * name, its record settled, and what it still owes logged, the refs GitHub still refused.
   */
  const givingUp = (id: string, r: StackRecord) =>
    Effect.gen(function* () {
      const refused: Array<string> = [];
      for (const ref of restackRefsOf(id, r.layers)) {
        const deleted = yield* Effect.result(refs.deleteRef(repo, ref));
        // GitHub's rate limit: not given up, nothing more asked; tried again once it lifts.
        if (deleted._tag === "Failure" && deleted.failure._tag === "GitHubRateLimited")
          return {
            next: sweepDueAt(r.swept ?? { count: 0, at: 0 }),
            ran: true,
            limited: DateTime.toEpochMillis(deleted.failure.until),
          };
        if (deleted._tag === "Failure") refused.push(ref);
      }
      yield* write(id, r, givenUp(r));
      yield* Effect.logError("a stack run's sweep gave up: what it still owes is left").pipe(
        Effect.annotateLogs({
          run: id,
          sweeps: SWEEPS_MAX,
          stop: r.stop === null ? null : r.stop.layer,
          refs: refused.join(" "),
          counts: (r.asks ?? []).join(" "),
        }),
      );
      return { next: undefined, ran: true };
    });

  /** A sweep of `id`'s run `after` that met GitHub's rate limit, `limited`: no sweep, as `before`. */
  const notASweep = (
    id: string,
    after: StackRecord,
    before: NonNullable<StackRecord["swept"]>,
    limited: number,
  ) =>
    Effect.map(write(id, after, unswept(after, before)), () => ({
      // Due as it was before, which it was: as the limit lifts.
      next: limited,
      ran: true,
      limited,
    }));

  /**
   * The alarm's sweep of queue job `id`'s run at `now`, where it is due (`sweepDueAt`): settled
   * again, as `sweep` does, counted first, so one that hangs or dies backs off too. One still owing
   * after `SWEEPS_MAX` sweeps with its job closed is given up (`givingUp`); its job open, it is
   * never given up: the queue's deadline closes it.
   */
  const sweepDue = (id: string, now: number): Effect.Effect<Swept, unknown> =>
    deps.lock.exclusively(
      id,
      Effect.gen(function* () {
        const r = yield* records.read(id);
        if (r === undefined || settled(r)) return { next: undefined, ran: false };
        if (r.swept === undefined || now < sweepDueAt(r.swept)) {
          const seen = r.swept === undefined ? yield* write(id, r, seenAt(r, now)) : r;
          return { next: sweepDueAt(seen.swept ?? { count: 0, at: now }), ran: false };
        }
        const q = yield* queued(id);
        const closed = q?.open !== true;
        // Its last sweep its bound's, and it never finished: given up now, not swept again.
        if (closed && r.swept.closed === true && r.swept.count >= SWEEPS_MAX)
          return yield* givingUp(id, r);
        const marked = yield* write(id, r, sweptAt(r, now, closed));
        const tried = yield* Effect.exit(settledAgain(id, q));
        if (Exit.isFailure(tried))
          yield* Effect.logWarning("a stack run's sweep left it owing", tried.cause);
        const after = yield* records.read(id);
        if (after === undefined || settled(after)) return { next: undefined, ran: true };
        // GitHub's rate limit never gives a run up, nor counts as a sweep: it is tried again as
        // the limit lifts.
        const limited = Exit.isFailure(tried) ? limitIn(tried.cause) : undefined;
        if (limited !== undefined) return yield* notASweep(id, after, r.swept, limited);
        if (closed && (after.swept?.count ?? 0) >= SWEEPS_MAX) {
          const gave = yield* givingUp(id, after);
          return gave.limited === undefined
            ? gave
            : yield* notASweep(id, after, r.swept, gave.limited);
        }
        return {
          next: sweepDueAt(after.swept ?? marked.swept ?? { count: 0, at: now }),
          ran: true,
        };
      }),
    );

  /**
   * Whether the run of queue job `id` has yet to move a branch, as every one moves at its end: by
   * its record alone. None: no run of it is recorded.
   */
  const stoppable = (id: string): Effect.Effect<boolean | undefined, unknown> =>
    Effect.map(records.read(id), (r) => (r === undefined ? undefined : r.phase === "running"));

  return { begin, delivered, started, cancel, stop, sweep, dueAt, sweepDue, stoppable };
};
