// A dev stack's queue, run whole against a test's fakes: its GitHub and its sandbox forwarded,
// call by call, to the URL the plan bound in `MERGELOOP_DEV_SEAMS`, where the test serves the
// queue's own fake GitHub and scripted sandbox (`test/dev/seams.ts`).
//
// Only a dev stack has it. The plan binds the URL only into a dev stack, from its deployer's
// environment (`devSeamsForStack`), and the object reads it only where the dev routes are on
// (`MERGELOOP_DEV_ROUTES`), which the plan binds false into every deployment. Nothing a request
// carries sets either.
import { GitHub } from "@mergeloop/github";
import {
  commitOnly,
  type JobResult,
  type NotPorted,
  Sandbox,
  type SandboxError,
  type SandboxNotYet,
} from "@mergeloop/queue";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import { decode, encode, type WireAnswer, type WireCall } from "./DevWire.ts";
import { GITHUB_METHODS } from "./GitHubMethods.ts";

export const DEV_SEAMS = "MERGELOOP_DEV_SEAMS";

/** At plan time: the test's URL on a dev stack whose deployer set one; never on a deployment. */
export const devSeamsForStack = (dev: boolean) =>
  dev ? Config.String(DEV_SEAMS).pipe(Config.withDefault("")) : Effect.succeed("" as const);

/** Running: the URL the plan bound, if any. */
export const devSeamsAtRuntime = Config.String(DEV_SEAMS).pipe(
  Config.withDefault(""),
  Config.map((url) => (url === "" ? Option.none<string>() : Option.some(url))),
);

/** One call over the wire: its answer, its seam's error, or a defect. */
export const forward = (url: string, call: Omit<WireCall, "args"> & { readonly args: unknown }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client
      .post(url, {
        body: HttpBody.text(
          JSON.stringify({ ...call, args: encode(call.args) }),
          "application/json",
        ),
      })
      .pipe(Effect.orDie);
    if (response.status !== 200)
      return yield* Effect.die(`the dev seams answered ${response.status}`);
    const answer = (yield* Effect.orDie(response.json)) as WireAnswer;
    if ("ok" in answer) return decode(answer.ok);
    if ("err" in answer) return yield* Effect.fail(decode(answer.err));
    return yield* Effect.die(answer.die);
  });

/** `GitHub`, every call forwarded to the test's fake. */
export const forwardedGitHub = (url: string, installationId: number, repoId?: number) =>
  Effect.map(Effect.context<HttpClient.HttpClient>(), (context) => {
    const service: Record<string, unknown> = { installationId };
    for (const method of GITHUB_METHODS) {
      service[method] = (...args: ReadonlyArray<unknown>) =>
        forward(url, { seam: "github", method, args, repoId }).pipe(Effect.provide(context));
    }
    return GitHub.of(service as unknown as GitHub["Service"]);
  });

/** `Sandbox`, every start forwarded to the test's scripted sandbox. */
export const forwardedSandbox = (url: string, repoId?: number) =>
  Effect.map(Effect.context<HttpClient.HttpClient>(), (context) =>
    Sandbox.of({
      start: (job, counted) =>
        // Counted here, as the adapter counts a run it asks for: the count does not cross the
        // wire. Its answer as the test's sandbox gave it: a job's result at once, or none.
        // Unlike the adapter, a start the test's sandbox refuses as not ported is counted here.
        Effect.andThen(
          commitOnly(job) ? Effect.void : counted,
          forward(url, { seam: "sandbox", method: "start", args: [job], repoId }).pipe(
            Effect.provide(context),
          ) as Effect.Effect<JobResult | undefined, SandboxError | SandboxNotYet | NotPorted>,
        ),
      // Best effort, as every sandbox's: a cancel the test's fakes do not take changes nothing.
      cancel: (id) =>
        forward(url, { seam: "sandbox", method: "cancel", args: [id], repoId }).pipe(
          Effect.ignore,
          Effect.provide(context),
        ),
    }),
  );

/** The test's fakes an object answers to: only on a dev stack, never on a deployment. */
export const seamsFor = (dev: boolean) =>
  Effect.gen(function* () {
    return dev ? yield* devSeamsAtRuntime : Option.none<string>();
  });
