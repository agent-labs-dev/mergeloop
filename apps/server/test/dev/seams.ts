// The fakes a dev stack's queue runs against (`src/DevSeams.ts`): the queue's own fake GitHub and
// scripted sandbox, served on a port of this process. The object posts each call; this answers
// it from the fakes, which the test sets up and reads, on the clock the test moves.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { GitHub } from "@mergeloop/github";
import type { SandboxJob } from "@mergeloop/queue";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { Fake, type State } from "../../../../packages/queue/test/support/FakeGitHub.ts";
import { type Completion, Scripted } from "../../../../packages/queue/test/support/Scripted.ts";
import { decode, encode, type WireAnswer, type WireCall } from "../../src/DevWire.ts";

/** One test's fakes: its repository's GitHub and sandbox, on the clock that test moves. */
export class RepoFakes {
  gh = new Fake();
  sandbox = new Scripted(this.gh);
  /** How far the test moved its clock on, as the object's: the fakes keep the same time. */
  skew = 0;
  readonly calls: Array<string> = [];

  constructor(setup: (s: State) => void) {
    // The clock first: the fake times each label change by it.
    this.gh.state.clock = { currentTimeMillisUnsafe: () => this.now() };
    setup(this.gh.state);
    this.sandbox = new Scripted(this.gh);
  }

  now(): number {
    return Date.now() + this.skew;
  }

  readonly clock: Clock.Clock = (() => {
    const now = () => this.now();
    return {
      currentTimeMillisUnsafe: now,
      currentTimeMillis: Effect.sync(now),
      currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
      monotonicTimeNanosUnsafe: () => process.hrtime.bigint(),
      monotonicTimeNanos: Effect.sync(() => process.hrtime.bigint()),
      sleep: () => Effect.void,
    };
  })();

  /** The jobs' results due by now, taken. */
  due(): Array<Completion> {
    const now = this.now();
    const due = this.sandbox.completions.filter((c) => c.at <= now);
    this.sandbox.completions = this.sandbox.completions.filter((c) => c.at > now);
    return due;
  }
}

/**
 * The fakes of every test, by the repository each is for: an object's call is answered by its
 * own repository's, so one test's alarm, firing late, never reaches another test's fakes.
 */
export class Fakes {
  private readonly repos = new Map<number, RepoFakes>();
  /** Calls from a repository no test set up: answered as defects, never by another's fakes. */
  readonly strays: Array<string> = [];
  private server: Server | undefined;

  /** Fakes for repository `repoId`, as `setup` leaves them. */
  of(repoId: number, setup: (s: State) => void): RepoFakes {
    const fakes = new RepoFakes(setup);
    this.repos.set(repoId, fakes);
    return fakes;
  }

  private answer(call: WireCall): Promise<WireAnswer> {
    const fakes = call.repoId === undefined ? undefined : this.repos.get(call.repoId);
    if (fakes === undefined) {
      this.strays.push(`${call.repoId}: ${call.seam}.${call.method}`);
      return Promise.resolve({ die: `no fakes for repository ${call.repoId}` });
    }
    const args = decode(call.args) as ReadonlyArray<unknown>;
    fakes.calls.push(`${call.seam}.${call.method}`);
    const effect: Effect.Effect<unknown, unknown> =
      call.seam === "github"
        ? Effect.flatMap(GitHub, (gh) =>
            (
              gh[call.method as keyof typeof gh] as (
                ...a: ReadonlyArray<unknown>
              ) => Effect.Effect<unknown, unknown>
            )(...args),
          ).pipe(Effect.provide(fakes.gh.layer()))
        : call.method === "cancel"
          ? fakes.sandbox.cancel(args[0] as string)
          : fakes.sandbox.start(args[0] as SandboxJob);
    return Effect.runPromiseExit(Effect.provideService(effect, Clock.Clock, fakes.clock)).then(
      (exit): WireAnswer =>
        Exit.isSuccess(exit)
          ? { ok: encode(exit.value) }
          : Option.match(Cause.findErrorOption(exit.cause), {
              onSome: (e) => ({ err: encode(e) }),
              onNone: () => ({ die: Cause.pretty(exit.cause) }),
            }),
    );
  }

  /** Serves on a free port; its URL is what the plan binds into the dev stack. */
  listen(): Promise<string> {
    const server = createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const call = JSON.parse(Buffer.concat(chunks).toString("utf8")) as WireCall;
        this.answer(call)
          .catch((e: unknown): WireAnswer => ({ die: String(e) }))
          .then((answer) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(answer));
          });
      });
    });
    this.server = server;
    return new Promise((resolve) =>
      server.listen(0, "127.0.0.1", () =>
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`),
      ),
    );
  }

  close(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}
