// A job runner as a requester meets it, in memory: it holds each request by who asked, keyed as
// the runner keys it, answers a replayed start as the runner does (the same digest: accepted
// again; another: `IdReused`), stops an attempt before its result, and delivers what a test says
// an attempt ended with, until acked.
import type { Job } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import { digestOf } from "../src/adapter.ts";
import type { Delivered, Ending, Ran, RunnerPort, Status, Who } from "../src/contract.ts";

export interface Held {
  readonly request: Job.Request;
  readonly digest: string;
  attempt: number;
  state: "running" | "cancelled" | "delivered" | "acked";
}

export class FakeRunner {
  readonly held = new Map<string, Held>();
  /** Every call, in order: what a test reads of the order of things. */
  readonly calls: Array<string> = [];
  /** Starts the runner refuses, for now. */
  refusing: "AtCapacity" | "GitHubUnavailable" | undefined;

  static key = (who: Who) =>
    JSON.stringify([who.requesterTag, who.installationId, who.repoId, who.requesterId]);

  readonly port: RunnerPort = {
    start: (request) =>
      Effect.flatMap(digestOf(request), (digest) =>
        Effect.sync(() => {
          this.calls.push(`start ${request.requesterId}`);
          if (this.refusing !== undefined)
            return { _tag: "Refused", reason: this.refusing } as const;
          const at = this.held.get(FakeRunner.key(request));
          if (at !== undefined)
            return at.digest === digest
              ? ({ _tag: "Accepted", acceptedAt: 0 } as const)
              : ({ _tag: "IdReused" } as const);
          this.held.set(FakeRunner.key(request), { request, digest, attempt: 1, state: "running" });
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
        this.calls.push(`cancel ${who.requesterId}`);
        const at = this.held.get(FakeRunner.key(who));
        if (at?.digest === digest && at.state === "running") at.state = "cancelled";
      }),
    ack: (who, attempt) =>
      Effect.sync(() => {
        this.calls.push(`ack ${who.requesterId}`);
        const at = this.held.get(FakeRunner.key(who));
        if (at !== undefined && at.attempt === attempt) at.state = "acked";
      }),
  };

  /** The one request asked under `requesterId`. */
  request(requesterId: string): Job.Request {
    for (const h of this.held.values()) if (h.request.requesterId === requesterId) return h.request;
    throw new Error(`no request ${requesterId}`);
  }

  /** What the runner delivers for `requesterId`'s attempt, ended as `ending`. */
  delivery(
    requesterId: string,
    ending: Ending,
    ran: Ran | null = null,
    metered: unknown = null,
  ): Delivered {
    const h = [...this.held.values()].find((x) => x.request.requesterId === requesterId);
    if (h === undefined) throw new Error(`no request ${requesterId}`);
    h.state = "delivered";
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
