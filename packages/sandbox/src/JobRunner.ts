// The runner's object as the outside reaches it: every call from outside becomes one of the
// machine's events (`runner.ts`) or is dropped, and every command the machine owes is run on one
// port, its answer becoming the next event (`RunnerObject.ts`). The mailbox runs here, so a part's
// store runs in this object's instance, which made its reservation.
//
// One exception, by the slots' design (§8): `reconcile` and `destroy` stop the attempt's
// containers without the record, before reading it, so a runner whose storage is broken still
// stops what it runs. `confirm` only reads.
import * as Effect from "effect/Effect";
import type * as J from "./job.ts";
import * as Mailbox from "./mailbox.ts";
import * as O from "./RunnerObject.ts";
import * as R from "./runner.ts";

/** The containers of the job's attempts, each run told apart by its attempt and run. */
export interface Containers {
  /**
   * Starts the run, with its inactivity timer set at once. False when the platform refused it
   * before it ran (no instance, rate limited): the machine's "not started".
   */
  readonly start: (c: Extract<R.Command, { _tag: "StartContainer" }>) => Effect.Effect<boolean>;
  readonly stop: (attempt: number, run: number) => Effect.Effect<void>;
  /**
   * Whether the run runs, or nothing when that cannot be told. Given a timeout, a run found
   * running gets its inactivity timer again; without one, nothing is touched.
   */
  readonly status: (
    attempt: number,
    run: number,
    inactivityTimeoutMs?: number,
  ) => Effect.Effect<boolean | undefined>;
  /**
   * Destroys whatever runs for the attempt, and any start of it still in flight: once it has
   * answered, no run of the attempt comes up. Touches nothing else.
   */
  readonly destroy: (attempt: number) => Effect.Effect<void>;
}

/** The job slots, as the runner's lease is kept there; nothing when they did not answer. */
export interface Slots {
  readonly acquire: (
    attempt: number,
    acceptedAt: number,
  ) => Effect.Effect<"acquired" | "full" | undefined>;
  readonly release: (attempt: number) => Effect.Effect<void>;
}

export interface GitHub {
  /** GitHub's record of the PR, or nothing when GitHub did not answer. */
  readonly readPr: (request: J.Request) => Effect.Effect<J.Pr | undefined>;
  /**
   * Moves the branch under the intent: GitHub moved it, refused to, or did not answer, when it
   * may still. Bounded in time well inside `R.CONFIRM_MS`.
   */
  readonly updateBranch: (intent: R.Intent) => Effect.Effect<"updated" | "refused" | undefined>;
  /** The ref's commit, or nothing when GitHub did not answer. */
  readonly branchSha: (ref: string) => Effect.Effect<string | undefined>;
}

export interface Ports<B extends Mailbox.Body = Mailbox.Body> {
  readonly containers: Containers;
  readonly slots: Slots;
  readonly github: GitHub;
  /** Revokes the attempt's tokens: the fetch's, the proxy's. */
  readonly revoke: (attempt: number) => Effect.Effect<void>;
  /** Hands the requester the result; false when it was not taken. */
  readonly deliver: (attempt: number, result: R.Result) => Effect.Effect<boolean>;
  /** Deletes the job's stored output. */
  readonly purgeOutput: Effect.Effect<void>;
  /** The spec the JobBox run of `job` fetches. */
  readonly specOf: (job: R.Job) => string;
  /** The job's files at done, checked: its output, or why they are refused. */
  readonly check: (job: R.Job, parts: ReadonlyArray<Mailbox.Part>) => Effect.Effect<R.Result>;
  readonly parts: Mailbox.Parts<B>;
}

/** The object's storage: the runner's, the mailbox's, and the spec it keeps for the JobBox. */
export interface Storage extends O.Storage, Omit<Mailbox.Storage, "job" | "transaction"> {
  readonly putSpec: (spec: string) => Effect.Effect<void>;
}

/** What the slots ask a runner about: one lease of one attempt. */
export interface Lease {
  readonly key: string;
  readonly attempt: number;
  readonly ceiling: number;
}

/** The request's digest: its fields in a fixed order, hashed. */
export const digestOf = (r: J.Request) =>
  Effect.promise(async () => {
    const fields = [
      r.requesterTag,
      r.installationId,
      r.repoId,
      r.requesterId,
      r.prNumber,
      r.expectedHead,
      r.task,
      r.agent,
      r.publishMode,
    ];
    const bytes = new TextEncoder().encode(JSON.stringify(fields));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  });

/** Runs each command on its port; what it learned, as the machine's event. */
export const world = <B extends Mailbox.Body>(ports: Ports<B>, storage: Storage): O.World => ({
  run: (c, record) =>
    Effect.gen(function* (): Effect.fn.Return<R.Event | undefined> {
      const { attempt } = c;
      // A read of the PR, or a start, is current only while the job has a record.
      const job = Effect.suspend(() =>
        record === undefined ? Effect.die(`${c._tag} with no record`) : Effect.succeed(record),
      );
      switch (c._tag) {
        case "AcquireLease": {
          const got = yield* ports.slots.acquire(attempt, c.acceptedAt);
          if (got === undefined) return undefined;
          return { _tag: got === "acquired" ? "LeaseAcquired" : "AtCapacity", attempt };
        }
        case "ReleaseLease":
          return yield* Effect.as(ports.slots.release(attempt), undefined);
        case "ReadPr": {
          const pr = yield* ports.github.readPr((yield* job).request);
          return pr === undefined
            ? { _tag: "GitHubUnavailable", attempt }
            : { _tag: "PrRead", attempt, pr };
        }
        case "StartContainer": {
          if (c.container === "jobbox")
            yield* storage.transaction(storage.putSpec(ports.specOf(yield* job)));
          const started = yield* ports.containers.start(c);
          return { _tag: started ? "ContainerStarted" : "NotStarted", attempt, run: c.run };
        }
        case "DestroyRuns":
          yield* ports.containers.destroy(attempt);
          return { _tag: "RunsDestroyed", attempt, run: c.run };
        case "StopContainer":
          return yield* Effect.as(ports.containers.stop(attempt, c.run), undefined);
        case "CheckContainer": {
          const running = yield* ports.containers.status(attempt, c.run, c.inactivityTimeoutMs);
          if (running === undefined) return undefined;
          return { _tag: "ContainerStatus", attempt, run: c.run, check: c.check, running };
        }
        case "UpdateBranch": {
          const answer = yield* ports.github.updateBranch(c.intent);
          if (answer === undefined) return undefined;
          const _tag = answer === "updated" ? "BranchUpdated" : "BranchUpdateFailed";
          return { _tag, attempt, update: c.update };
        }
        case "ReadBranch": {
          const sha = yield* ports.github.branchSha(c.ref);
          return sha === undefined ? undefined : { _tag: "BranchRead", attempt, read: c.read, sha };
        }
        case "Revoke":
          return yield* Effect.as(ports.revoke(attempt), undefined);
        case "Deliver": {
          const taken = yield* ports.deliver(attempt, c.result);
          return taken ? undefined : { _tag: "DeliveryFailed", attempt };
        }
        case "Purge":
          return yield* Effect.as(ports.purgeOutput, undefined);
      }
    }),
});

export const make = <B extends Mailbox.Body = Mailbox.Body>(
  storage: Storage,
  alarm: O.Alarm,
  ports: Ports<B>,
  machine = O.MACHINE,
) =>
  Effect.gen(function* () {
    const object = yield* O.serve(storage, alarm, world(ports, storage), machine);
    // The mailbox reads the record inside its own transactions.
    const mailbox = yield* Mailbox.make(storage, ports.parts);

    /** Whether the attempt's containers are confirmed stopped, touching nothing. */
    const confirm = (lease: Lease) =>
      Effect.gen(function* () {
        const job = yield* object.job;
        if (job === undefined || job.attempt !== lease.attempt) return "stopped" as const;
        const p = job.phase;
        if (!("run" in p)) return "stopped" as const;
        const running = yield* ports.containers.status(job.attempt, p.run);
        return running === false ? ("stopped" as const) : ("running" as const);
      });

    const now = Effect.clockWith((c) => c.currentTimeMillis);

    return {
      /** The requester's start. */
      start: (request: J.Request) =>
        Effect.flatMap(digestOf(request), (digest) => object.start(request, digest)),
      cancel: (digest: string) => object.event({ _tag: "Cancel", digest }),
      ack: (attempt: number) => object.event({ _tag: "Ack", attempt }),
      /** The record as it is stored. */
      job: object.job,
      /** The job's state, for whoever asked for it. */
      status: Effect.map(object.job, (job) =>
        job === undefined ? undefined : { attempt: job.attempt, state: R.stateOf(job) },
      ),
      /**
       * The Publisher has its spec: taken only while a Publisher's phase runs, so it can never
       * stand for the JobBox's, which only the mailbox serves.
       */
      publisherFetched: (attempt: number, run: number) =>
        Effect.gen(function* () {
          const phase = (yield* object.job)?.phase._tag;
          if (phase === "Preparing" || phase === "Publishing")
            yield* object.event({ _tag: "SpecFetched", attempt, run });
        }),
      /** The Publisher's reports, each about the attempt and run it was started as. */
      prepared: (attempt: number, run: number, report: R.PrepareReport) =>
        object.event({ _tag: "Prepared", attempt, run, report }),
      published: (attempt: number, run: number, report: R.PublishReport) =>
        object.event({ _tag: "Published", attempt, run, report }),
      /** The JobBox's mailbox, called as the run the platform bound to its intercept. */
      spec: (caller: Mailbox.Caller) =>
        Effect.tap(mailbox.spec(caller), (a) =>
          a._tag === "Spec" ? object.event(a.event) : Effect.void,
        ),
      upload: mailbox.upload,
      done: (caller: Mailbox.Caller) =>
        Effect.tap(mailbox.done(caller), (a) =>
          Effect.gen(function* () {
            if (a._tag !== "Done") return;
            const job = yield* object.job;
            if (job === undefined) return;
            const result = yield* ports.check(job, a.parts);
            yield* object.event({ _tag: "Done", ...caller, result });
          }),
        ),
      confirm,
      /** Past the lease's ceiling, destroys the attempt's containers first; then confirms. */
      reconcile: (lease: Lease) =>
        Effect.gen(function* () {
          if ((yield* now) > lease.ceiling) yield* ports.containers.destroy(lease.attempt);
          return yield* confirm(lease);
        }),
      destroy: (lease: Lease) => ports.containers.destroy(lease.attempt),
      alarm: object.alarm,
    };
  });
