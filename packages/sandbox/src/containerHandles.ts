// The container port's handles (`containerPorts.ts`'s `Handle`), over the platform's container
// client, one for each image the runner's object binds: the JobBox's and the Publisher's.
//
// - Every start labels its container twice: with its run, and with which of the two images it is.
//   What runs is read by inspecting the container's labels, never its image's reference: a
//   redeploy pins a rebuilt image to a new reference, and a container started before it is still
//   the run's. Ours is a container labelled with this handle's image and a run's label of the
//   run's form (`<attempt>/<run>`); anything else running is not ours to name. The platform's
//   `running` flag is read beside it, and trusted only to say something runs: inspect seeing
//   nothing while the flag says a process runs is not ours (the port destroys it and tries again),
//   never nothing (on which the port would start, and the platform's start do nothing).
// - A start is also given the internet off, its image's size, and an environment of its own that
//   is empty. With anything running, the platform's start does nothing: none is asked, and what
//   runs is the port's to read back. The platform's call is synchronous, so once sent it is never
//   taken back; the client's waits between its tries are interruptible. Its refusals before the
//   container ran are answered as values. The start is bounded by `START_MS`, well inside the
//   port's own bound: past it, its tries stop, and with nothing running it answers no instance.
// - One watch of the platform's monitor per container, the handles' own: begun by a start that
//   brought the container up, before the start answers, in the one step no interruption splits;
//   ended by a destroy and before each new start on that container, through either handle. It
//   reports only for the start that began it, and only while it is that container's watch: a
//   refusal reported later (no instance, rate limited) calls that start's `refused`, once; a
//   container that ran and ended is no refusal.
// - Intercepts are registered one host at a time, for that host's own scheme (plain or TLS, by
//   name; any other fails), to the gate with that registration's props; never one for every host.
// - Every other call is the client's, interruptible, and nothing is asked of it until it runs.
import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { Register } from "@mergeloop/gate";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as CP from "./containerPorts.ts";
import type * as R from "./runner.ts";

/** What a handle asks of the platform's client for one image's container. */
export type Client = Pick<
  Cloudflare.ContainerClient,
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
/** The label a container carries which of the two images it is under. */
export const IMAGE_LABEL = "mergeloop.image";

/** How long a start may take, its platform's tries included: well inside the port's bound. */
export const START_MS = 30_000;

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
  readonly gate: (
    props: Register.Registration["props"],
  ) => Effect.Effect<Cloudflare.Fetcher, unknown, RuntimeContext>;
}

/** A refusal the platform makes before the container ran. */
const refusal = (e: { readonly _tag: string }): CP.Started | undefined =>
  e._tag === "NoContainerInstanceError"
    ? "noInstance"
    : e._tag === "ContainerRateLimitedError"
      ? "rateLimited"
      : undefined;

/** One container's watch of its monitor: the start that began it is this object. */
interface Watch {
  fiber?: Fiber.Fiber<void>;
}

/** The handles, run inside the object, with its `RuntimeContext`. */
export const make = (deps: Deps) =>
  Effect.gen(function* () {
    const runtime = yield* RuntimeContext;
    const run = <A, E>(e: Effect.Effect<A, E, RuntimeContext>) =>
      Effect.provideService(e, RuntimeContext, runtime);
    /** Each container's watch, by the container's name. */
    const watches = new Map<string, Watch>();
    /** The container's watch ended, if it has one. */
    const unwatched = (id: string) =>
      Effect.sync(() => {
        const was = watches.get(id);
        watches.delete(id);
        was?.fiber?.interruptUnsafe();
      });

    const handle = (image: R.Container): CP.Handle => {
      const client = deps.clients[image];
      const id = CONTAINER_OF[image];
      /** A watch of the container this start brought up, reporting for it alone. */
      const watched = (refused: () => Effect.Effect<void>) =>
        Effect.gen(function* () {
          // Any watch the container already has is ended first: one watch a container.
          yield* unwatched(id);
          const watch: Watch = {};
          watches.set(id, watch);
          // Defence in depth: an ended watch is stopped as well, and never reports.
          const mine = Effect.suspend(() => (watches.get(id) === watch ? refused() : Effect.void));
          watch.fiber = yield* Effect.forkDetach(
            run(client.monitor()).pipe(
              Effect.catch((e) => (refusal(e) === undefined ? Effect.void : mine)),
              Effect.ignore,
            ),
            { startImmediately: true },
          );
        });
      return {
        container: id,
        running: run(
          Effect.gen(function* () {
            const info = yield* client.inspect();
            if (info === null) return (yield* client.running) ? CP.OTHER : CP.NONE;
            const label = info.labels[LABEL];
            return info.labels[IMAGE_LABEL] === image &&
              label !== undefined &&
              CP.runOfLabel(label) !== undefined
              ? CP.runningAs(label)
              : CP.OTHER;
          }),
        ),
        start: (label, refused) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* unwatched(id);
              // Anything running: the platform's start would do nothing.
              if (yield* run(client.running)) return "started" as CP.Started;
              const tried = yield* Effect.exit(
                restore(
                  Effect.timeoutOption(
                    run(
                      client.start({
                        labels: { [LABEL]: label, [IMAGE_LABEL]: image },
                        enableInternet: false,
                        instance: SIZE[image],
                        env: {},
                      }),
                    ),
                    START_MS,
                  ),
                ),
              );
              const e =
                tried._tag === "Failure"
                  ? (tried.cause.reasons.find((r) => r._tag === "Fail")?.error as
                      | { readonly _tag: string }
                      | undefined)
                  : undefined;
              const answered = e === undefined ? undefined : refusal(e);
              // Up now, and it was not before: this start brought it up, so it is watched first.
              // A try the platform refused brought nothing up, whatever runs now.
              const now = yield* Effect.exit(run(client.running));
              const up = now._tag === "Success" && now.value;
              if (up && answered === undefined) yield* watched(refused);
              if (tried._tag === "Success") {
                if (tried.value._tag === "Some" || up) return "started" as CP.Started;
                // Past the bound, "did not start" only when nothing is read running.
                if (now._tag === "Failure") return yield* Effect.failCause(now.cause);
                return "noInstance" as CP.Started;
              }
              return answered === undefined ? yield* Effect.failCause(tried.cause) : answered;
            }),
          ),
        signal: (signo) => Effect.suspend(() => run(client.signal(signo))),
        destroy: Effect.suspend(() => Effect.andThen(unwatched(id), run(client.destroy()))),
        setInactivityTimeout: (ms) => Effect.suspend(() => run(client.setInactivityTimeout(ms))),
        intercept: (r) =>
          Effect.suspend(() => {
            if (r.scheme !== "https:" && r.scheme !== "http:")
              return Effect.fail(new Error(`no intercept for the scheme ${String(r.scheme)}`));
            return Effect.flatMap(
              Effect.suspend(() => run(deps.gate(r.props))),
              (gate) =>
                run(
                  r.scheme === "https:"
                    ? client.interceptOutboundHttps(r.host, gate)
                    : client.interceptOutboundHttp(r.host, gate),
                ),
            );
          }),
      };
    };
    return { jobbox: handle("jobbox"), publisher: handle("publisher") } as const;
  });
