// The container port's handles (`containerPorts.ts`'s `Handle`), over the platform's container
// client, one for each image the runner's object binds: the JobBox's and the Publisher's.
//
// - What runs is read by inspecting the container: its image and its run's label. The platform's
//   `running` flag is read beside it, and trusted only to say something runs: inspect seeing
//   nothing while the flag says a process runs is a container not ours to name (the port destroys
//   it and tries again), never nothing (on which the port would start, and the platform's start
//   do nothing). Inspect seeing a container is trusted whatever the flag says.
// - A start is labelled with its run, the internet off, its image's size, and an environment of
//   its own that is empty: nothing of the runner's reaches it. The platform's call is synchronous,
//   so once sent it is never taken back; the client's waits between its tries (no instance, rate
//   limited) are interruptible, and its tries are bounded. Its refusals before the container ran
//   are answered as values. The platform's monitor is watched after each start that went on: a
//   refusal it reports later (no instance, rate limited) calls the start's `refused`, once; a
//   container that ran and ended is no refusal.
// - Intercepts are registered one host at a time, for that host's own scheme, to the gate with
//   that registration's props; never one for every host.
// - Every other call is the client's, and interruptible.
import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { Register } from "@mergeloop/gate";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as CP from "./containerPorts.ts";
import type * as R from "./runner.ts";

/** What a handle asks of the platform's client for one image's container. */
export type Client = Pick<
  Cloudflare.ContainerClient,
  | "image"
  | "running"
  | "start"
  | "destroy"
  | "signal"
  | "monitor"
  | "inspect"
  | "setInactivityTimeout"
  | "interceptOutboundHttp"
  | "interceptOutboundHttps"
>;

/** The label a container carries its run's under. */
export const LABEL = "mergeloop.run";

/**
 * The container each image's handle views. Both images are bound to the runner's own object, which
 * has one container: either image is started in it, one at a time. A Publisher in an object of its
 * own changes this table, and that object builds the Publisher's handle.
 */
export const CONTAINER_OF: Readonly<Record<R.Container, string>> = {
  jobbox: "runner",
  publisher: "runner",
};

/** Each image's instance: a JobBox builds and runs agents; a Publisher pushes and comments. */
export const SIZE: Readonly<Record<R.Container, Cloudflare.ContainerStartupOptions["instance"]>> = {
  jobbox: { vcpu: 4, memoryMib: 8192, diskMb: 20_000 },
  publisher: { vcpu: 1, memoryMib: 2048, diskMb: 10_000 },
};

export interface Deps {
  /** The platform's client for each image. */
  readonly clients: Readonly<Record<R.Container, Client>>;
  /** The gate, as a binding the platform hands a container's requests for one host to. */
  readonly gate: (props: Register.Registration["props"]) => Cloudflare.Fetcher;
}

/** A refusal the platform makes before the container ran. */
const refusal = (e: { readonly _tag: string }): CP.Started | undefined =>
  e._tag === "NoContainerInstanceError"
    ? "noInstance"
    : e._tag === "ContainerRateLimitedError"
      ? "rateLimited"
      : undefined;

/** The handles, run inside the object, with its `RuntimeContext`. */
export const make = (deps: Deps) =>
  Effect.gen(function* () {
    const runtime = yield* RuntimeContext;
    const run = <A, E>(e: Effect.Effect<A, E, RuntimeContext>) =>
      Effect.provideService(e, RuntimeContext, runtime);
    const handle = (image: R.Container): CP.Handle => {
      const client = deps.clients[image];
      return {
        container: CONTAINER_OF[image],
        running: run(
          Effect.gen(function* () {
            const info = yield* client.inspect();
            if (info === null) return (yield* client.running) ? CP.OTHER : CP.NONE;
            const label = info.labels[LABEL];
            return info.image === (yield* client.image) && label !== undefined
              ? CP.runningAs(label)
              : CP.OTHER;
          }),
        ),
        start: (label, refused) =>
          run(
            client
              .start({
                labels: { [LABEL]: label },
                enableInternet: false,
                instance: SIZE[image],
                env: {},
              })
              .pipe(
                Effect.tap(() =>
                  // Watched for as long as the object lives: a refusal reported later.
                  Effect.forkDetach(
                    run(
                      client.monitor().pipe(
                        Effect.catch((e) => (refusal(e) === undefined ? Effect.void : refused())),
                        Effect.ignore,
                      ),
                    ),
                  ),
                ),
                Effect.as<CP.Started>("started"),
                Effect.catch((e) => {
                  const refused = refusal(e);
                  return refused === undefined ? Effect.fail(e) : Effect.succeed(refused);
                }),
              ),
          ),
        signal: (signo) => run(client.signal(signo)),
        destroy: run(client.destroy()),
        setInactivityTimeout: (ms) => run(client.setInactivityTimeout(ms)),
        intercept: (r) =>
          run(
            r.scheme === "https:"
              ? client.interceptOutboundHttps(r.host, deps.gate(r.props))
              : client.interceptOutboundHttp(r.host, deps.gate(r.props)),
          ),
      };
    };
    return { jobbox: handle("jobbox"), publisher: handle("publisher") } as const;
  });
