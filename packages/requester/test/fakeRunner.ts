// A job runner as a requester meets it, in memory: it holds each request by who asked, keyed as
// the runner keys it, answers a replayed start as the runner does (the same digest: accepted
// again, or a fresh attempt once the last was delivered; another: `IdReused`), stops an attempt
// before its result, by its digest, and delivers what a test says an attempt ended with.
import type { JobResult } from "@mergeloop/protocol";
import type { Job } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import { digestOf } from "../src/adapter.ts";
import type { Delivered, Ending, RunnerPort, Status, Who } from "../src/contract.ts";

export interface Held {
  readonly request: Job.Request;
  readonly digest: string;
  attempt: number;
  state: "Accepting" | "Running:agent" | "Stopping" | "Delivered" | "Acked";
}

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
  /** A new start stays in this state: `Accepting`, as a runner that has not yet leased it. */
  startsIn: Held["state"] = "Running:agent";

  static key = (who: Who) =>
    JSON.stringify([who.requesterTag, who.installationId, who.repoId, who.requesterId]);

  readonly port: RunnerPort = {
    start: (request) =>
      Effect.flatMap(digestOf(request), (digest) =>
        Effect.sync(() => {
          this.call(`start ${request.requesterId}`);
          if (this.refusing !== undefined)
            return { _tag: "Refused", reason: this.refusing } as const;
          const at = this.held.get(FakeRunner.key(request));
          if (at !== undefined && at.digest !== digest) return { _tag: "IdReused" } as const;
          if (at !== undefined && at.state !== "Delivered" && at.state !== "Acked")
            return { _tag: "Accepted", acceptedAt: 0 } as const;
          this.held.set(FakeRunner.key(request), {
            request,
            digest,
            attempt: (at?.attempt ?? 0) + 1,
            state: this.startsIn,
          });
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
        if (at?.digest === digest && at.state === "Running:agent") at.state = "Stopping";
      }),
    ack: (who, attempt) =>
      Effect.sync(() => {
        this.call(`ack ${who.requesterId} ${attempt}`);
        const at = this.held.get(FakeRunner.key(who));
        if (at !== undefined && at.attempt === attempt) at.state = "Acked";
      }),
  };

  /** The one request asked under `requesterId`. */
  request(requesterId: string): Job.Request {
    return this.find(requesterId).request;
  }

  find(requesterId: string): Held {
    const h = [...this.held.values()].find((x) => x.request.requesterId === requesterId);
    if (h === undefined) throw new Error(`no request ${requesterId}`);
    return h;
  }

  /** What the runner delivers for `requesterId`'s current attempt, ended as `ending`. */
  delivery(
    requesterId: string,
    ending: Ending,
    ran: JobResult | null = null,
    metered: unknown = null,
  ): Delivered {
    const h = this.find(requesterId);
    h.state = "Delivered";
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
      metered,
    };
  }
}
