// A job runner as a requester meets it, in memory, keeping to the runner's own machine
// (`packages/sandbox/src/runner.ts`): it holds each request by who asked, keyed as the runner
// keys it, in the runner's states. A start of a request it holds with another digest is
// `IdReused`; one it is still accepting (`Accepting`, `Leased`) is refused as such; one delivered
// and acked whose attempt never started (`NotStarted`, `BootFailed`) begins a fresh attempt; any
// other is accepted again. A cancel stops an attempt before its result, but one still being
// accepted takes none. It delivers what a test says an attempt ended with, until acked.
import type { Metered } from "@mergeloop/core";
import type { JobResult } from "@mergeloop/protocol";
import type { Job, Runner } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import { digestOf } from "../src/adapter.ts";
import type { Delivered, RunnerPort, Status, Who } from "../src/contract.ts";

export interface Held {
  readonly request: Job.Request;
  readonly digest: string;
  attempt: number;
  /** As `Runner.stateOf` names them; `Notifying` until acked, then `Delivered`. */
  state: "Accepting" | "Leased" | "Running:agent" | "Stopping" | "Notifying" | "Delivered";
  /** How its attempt ended, once delivered. */
  ending?: Runner.Result;
}

const accepting = (h: Held | undefined) => h?.state === "Accepting" || h?.state === "Leased";

export class FakeRunner {
  readonly held = new Map<string, Held>();
  /** Every call, in order: what a test reads of the order of things. */
  readonly calls: Array<string> = [];

  /** `log`, if given, has every call too: a test's one log of what each side did, in order. */
  constructor(private readonly log?: Array<string>) {}

  private call(c: string) {
    this.calls.push(c);
    this.log?.push(c);
  }
  /** Starts the runner refuses, for now. */
  refusing: "AtCapacity" | "GitHubUnavailable" | undefined;
  /**
   * A new request stays in this state: `Accepting`, as a runner that has yet to lease it, its
   * start answered `Refused("Accepting")` until a test says it went through or rolled back.
   */
  startsIn: Held["state"] = "Running:agent";

  static key = (who: Who) =>
    JSON.stringify([who.requesterTag, who.installationId, who.repoId, who.requesterId]);

  /** How many runner jobs began: each new record and each fresh attempt. */
  began = 0;

  readonly port: RunnerPort = {
    start: (request) =>
      Effect.flatMap(digestOf(request), (digest) =>
        Effect.sync(() => {
          this.call(`start ${request.requesterId}`);
          if (this.refusing !== undefined)
            return { _tag: "Refused", reason: this.refusing } as const;
          const k = FakeRunner.key(request);
          const at = this.held.get(k);
          const retryable =
            at?.state === "Delivered" &&
            at.ending?._tag === "Failure" &&
            (at.ending.failure === "NotStarted" || at.ending.failure === "BootFailed");
          if (at === undefined || (retryable && at.digest === digest)) {
            this.began += 1;
            const h: Held = {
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
      ),
    status: (who) =>
      Effect.sync((): Status | undefined => {
        const at = this.held.get(FakeRunner.key(who));
        return at === undefined
          ? undefined
          : { attempt: at.attempt, digest: at.digest, state: at.state };
      }),
    cancel: (who, digest) =>
      Effect.sync(() => {
        this.call(`cancel ${who.requesterId}`);
        const at = this.held.get(FakeRunner.key(who));
        // As the runner's: a request still being accepted takes no cancel.
        if (at?.digest === digest && at.state === "Running:agent") at.state = "Stopping";
      }),
    ack: (who, attempt) =>
      Effect.sync(() => {
        this.call(`ack ${who.requesterId} ${attempt}`);
        const at = this.held.get(FakeRunner.key(who));
        if (at !== undefined && at.attempt === attempt && at.state === "Notifying")
          at.state = "Delivered";
      }),
  };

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
    h.state = "Running:agent";
  }

  /** The request still being accepted rolls back, as at its stale window: the runner has none. */
  rollsBack(requesterId: string): void {
    const h = this.find(requesterId);
    if (!accepting(h)) throw new Error(`${requesterId} is not being accepted`);
    this.held.delete(FakeRunner.key(h.request));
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
    return {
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
  }
}
