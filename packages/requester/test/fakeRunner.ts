// A job runner as a requester meets it, in memory, keeping to the runner's own machine
// (`packages/sandbox/src/runner.ts`): it holds each request by who asked, keyed as the runner
// keys it, in the runner's states. A start of a request it holds with another digest is
// `IdReused`; one it is still accepting (`Accepting`, `Leased`) is refused as such; one delivered
// and acked whose attempt never started (`NotStarted`, `BootFailed`) begins a fresh attempt; any
// other is accepted again. A cancel stops an attempt before its result, but one still being
// accepted takes none. It delivers what a test says an attempt ended with, until acked.
//
// Its runners are reached as the platform's are, by the job's key, through a front built with
// the requester's tag (`Front.make`): `port` is the queue's front, `front(tag)` any other's over
// the same runners. A test of what a real runner does end to end uses `memoryRunners` over the
// runner itself; this fake keeps what a real one cannot be made to do on cue.
import type { Metered } from "@mergeloop/core";
import type { JobResult } from "@mergeloop/protocol";
import { Front, type Job, JobRunner, type Runner, Sender } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import { digestOf } from "../src/adapter.ts";
import {
  type Delivered,
  type RunnerPort,
  RunnerUnavailable,
  StartUnanswered,
  type Status,
} from "../src/contract.ts";
import { REQUESTER_TAG } from "../src/request.ts";

export interface Held {
  /** The job's key, as its front reached its runner. */
  readonly key: string;
  readonly request: Job.Request;
  readonly digest: string;
  attempt: number;
  /** As `Runner.stateOf` names them; `Notifying` until acked, then `Delivered`. */
  state:
    | "Accepting"
    | "Leased"
    | "Running:working"
    | "Stopping"
    | "Notifying"
    | "Delivered"
    | "Undeliverable";
  /** How its attempt ended, once delivered. */
  ending?: Runner.Result;
}

const accepting = (h: Held | undefined) => h?.state === "Accepting" || h?.state === "Leased";

export class FakeRunner {
  readonly held = new Map<string, Held>();
  /** Every call, in order: what a test reads of the order of things. */
  readonly calls: Array<string> = [];

  /** `log`, if given, has every call too: a test's one log of what each side did, in order. */
  constructor(
    private readonly log?: Array<string>,
    tag: string = REQUESTER_TAG,
  ) {
    this.port = this.front(tag);
  }

  /** The requester's front: the queue's, unless the fake was made with another tag. */
  readonly port: RunnerPort;

  /** The front of the requester `tag`, over these same runners. */
  front(tag: string): RunnerPort {
    return Front.make(tag, (key) => Effect.succeed(this.runnerOf(key)));
  }

  private call(c: string) {
    this.calls.push(c);
    this.log?.push(c);
  }
  /** Starts the runner refuses, for now. */
  refusing: "AtCapacity" | "GitHubUnavailable" | undefined;
  /** A start's answer lost on its way back: the runner may have taken it, or not. */
  /** How many cancels do not reach the runner, as when it is unavailable. */
  cancelsLost = 0;
  answersLost = false;
  /** While on, the runner cannot be found to be asked anything: nothing reaches it. */
  down = false;
  /** The runner never answers a call: the caller waits until it is interrupted. */
  hangs = false;
  /** How many starts are lost on their way there: the runner never has them. */
  startsLost = 0;
  /** The runner refuses each request itself, as one it will never take. */
  invalid = false;
  /** A start's runner cannot be found, though its status was read: the start is never sent. */
  startsUnreached = false;
  /** How many status reads fail, the first ones, as one runner of a job's not reached. */
  statusesLost = 0;
  /**
   * A new request stays in this state: `Accepting`, as a runner that has yet to lease it, its
   * start answered `Refused("Accepting")` until a test says it went through or rolled back.
   */
  startsIn: Held["state"] = "Running:working";

  /** How many runner jobs began: each new record and each fresh attempt. */
  began = 0;

  /** The runner of the job of `key`. */
  private runnerOf(k: string): Front.RunnerApi<RunnerUnavailable | StartUnanswered> {
    const reached = <A, E>(e: Effect.Effect<A, E>): Effect.Effect<A, E | RunnerUnavailable> =>
      Effect.suspend(
        (): Effect.Effect<A, E | RunnerUnavailable> =>
          this.hangs
            ? Effect.never
            : this.down
              ? Effect.fail(new RunnerUnavailable({ reason: "the runner cannot be found" }))
              : e,
      );
    return {
      start: (input) => {
        const request = input as Job.Request;
        if (this.down || this.startsUnreached)
          return Effect.fail(new RunnerUnavailable({ reason: "the runner cannot be found" }));
        if (this.invalid)
          return Effect.fail(new JobRunner.InvalidRequest({ reason: "not a request it takes" }));
        if (this.startsLost > 0) {
          this.startsLost -= 1;
          this.call(`start ${request.requesterId} lost`);
          return Effect.fail(new StartUnanswered({ reason: "lost on its way there" }));
        }
        const answered = Effect.flatMap(digestOf(request), (digest) =>
          Effect.sync(() => {
            this.call(`start ${request.requesterId}`);
            if (this.refusing !== undefined)
              return { _tag: "Refused", reason: this.refusing } as const;
            const at = this.held.get(k);
            const retryable =
              at?.state === "Delivered" &&
              at.ending?._tag === "Failure" &&
              (at.ending.failure === "NotStarted" || at.ending.failure === "BootFailed");
            if (at === undefined || (retryable && at.digest === digest)) {
              this.began += 1;
              const h: Held = {
                key: k,
                request,
                digest,
                attempt: (at?.attempt ?? 0) + 1,
                state: this.startsIn,
              };
              this.held.set(k, h);
              return accepting(h)
                ? ({ _tag: "Refused", reason: "Accepting" } as const)
                : ({ _tag: "Accepted", acceptedAt: 0 } as const);
            }
            if (at.digest !== digest) return { _tag: "IdReused" } as const;
            if (accepting(at)) return { _tag: "Refused", reason: "Accepting" } as const;
            return { _tag: "Accepted", acceptedAt: 0 } as const;
          }),
        );
        // Taken, or not, as the runner did: its answer is lost on the way back.
        return this.answersLost
          ? Effect.andThen(
              answered,
              Effect.fail(new StartUnanswered({ reason: "the start's answer was lost" })),
            )
          : answered;
      },
      status: reached(
        Effect.suspend(() => {
          if (this.statusesLost <= 0) return Effect.void;
          this.statusesLost -= 1;
          return Effect.fail(new RunnerUnavailable({ reason: "this runner cannot be found" }));
        }),
      ).pipe(
        Effect.andThen(
          Effect.sync((): Status | undefined => {
            const at = this.held.get(k);
            return at === undefined
              ? undefined
              : { attempt: at.attempt, digest: at.digest, state: at.state };
          }),
        ),
      ),
      cancel: (digest) =>
        Effect.suspend(() => {
          if (this.cancelsLost > 0) {
            this.cancelsLost -= 1;
            return Effect.fail(new RunnerUnavailable({ reason: "the cancel did not reach it" }));
          }
          return Effect.void;
        }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              const at = this.held.get(k);
              this.call(`cancel ${at?.request.requesterId ?? k}`);
              // As the runner's: a request still being accepted takes no cancel.
              if (at?.digest === digest && at.state === "Running:working") at.state = "Stopping";
            }),
          ),
        ),
      result: (attempt) =>
        Effect.suspend((): Effect.Effect<JobRunner.Told, JobRunner.DeliveryUnreadable> => {
          this.call(`result ${this.held.get(k)?.request.requesterId ?? k} ${attempt}`);
          const at = `${k}#${attempt}`;
          if (this.purged.has(at)) return Effect.succeed({ _tag: "Gone" } as const);
          const d = this.told.get(at);
          if (d === undefined) return Effect.succeed({ _tag: "None" } as const);
          if (this.unreadable)
            return Effect.fail(new JobRunner.DeliveryUnreadable({ part: "a part the done names" }));
          return Effect.succeed({ _tag: "Delivered", delivered: d } as const);
        }),
      ack: (attempt) =>
        Effect.sync(() => {
          const at = this.held.get(k);
          this.call(`ack ${at?.request.requesterId ?? k} ${attempt}`);
          if (at !== undefined && at.attempt === attempt && at.state === "Notifying")
            at.state = "Delivered";
        }),
    };
  }

  /** The one request asked under `requesterId`. */
  request(requesterId: string): Job.Request {
    return this.find(requesterId).request;
  }

  find(requesterId: string): Held {
    const h = this.maybe(requesterId);
    if (h === undefined) throw new Error(`no request ${requesterId}`);
    return h;
  }

  maybe(requesterId: string): Held | undefined {
    return [...this.held.values()].find((x) => x.request.requesterId === requesterId);
  }

  /** The request still being accepted goes through: the runner will deliver it. */
  goesThrough(requesterId: string): void {
    const h = this.find(requesterId);
    if (!accepting(h)) throw new Error(`${requesterId} is not being accepted`);
    h.state = "Running:working";
  }

  /** The request still being accepted rolls back, as at its stale window: the runner has none. */
  rollsBack(requesterId: string): void {
    const h = this.find(requesterId);
    if (!accepting(h)) throw new Error(`${requesterId} is not being accepted`);
    this.held.delete(h.key);
  }

  /** What the runner delivers for `requesterId`'s current attempt, ended as `ending`. */
  delivery(
    requesterId: string,
    ending: Runner.Result,
    ran: JobResult | null = null,
    metered: Metered.Summary | null = null,
  ): Delivered {
    const h = this.find(requesterId);
    if (accepting(h)) throw new Error(`${requesterId} is still being accepted`);
    h.state = "Notifying";
    h.ending = ending;
    const r = h.request;
    const d: Delivered = {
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
      metered,
    };
    this.told.set(`${h.key}#${d.attempt}`, d);
    return d;
  }

  /** The deliveries told, by who and attempt, as `result` reads them. */
  readonly told = new Map<string, Delivered>();
  /** The attempts whose results are no longer kept, read as `Gone`. */
  readonly purged = new Set<string>();
  /** Whether a read of a told result fails, as one the runner cannot read whole. */
  unreadable = false;

  /** `requesterId`'s attempt `attempt` is no longer kept: its result reads `Gone`. */
  purge(requesterId: string, attempt: number): void {
    const k = `${this.find(requesterId).key}#${attempt}`;
    this.told.delete(k);
    this.purged.add(k);
  }

  /** The runner's message that `d`'s result is told, as its sender sends it. */
  message(d: Pick<Delivered, "who" | "attempt">): string {
    return Sender.encode({ who: d.who, attempt: d.attempt });
  }
}
