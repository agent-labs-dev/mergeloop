// The runtime harness's Worker. Test only.
// - `POST /<object>/<call>`, the call's arguments a JSON array: calls the probe object `<object>`.
// - `POST /runner/<object>/<call>`: the same, on the test job runner `<object>`.
// - `PUT /runner/<object>/upload/<attempt>/<run>/<file>`: streams the body, as the JobBox does,
//   into that runner's mailbox, with the request's `Content-Length`.
// Each answers what the call returned, as JSON.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import RuntimeProbe, { type ProbeShape } from "./Probe.ts";
import TestRunner, { type RunnerShape } from "./Runner.ts";

type Calls<S> = Record<string, (...a: Array<never>) => Effect.Effect<unknown>> & Partial<S>;

export default class ProbeWorker extends Cloudflare.Worker<ProbeWorker>()(
  "RuntimeProbeWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const probes = yield* RuntimeProbe;
    const runners = yield* TestRunner;
    return {
      fetch: Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const path = new URL(req.url, "http://probe").pathname.split("/").slice(1);
        const answer = (out: unknown) => HttpServerResponse.json(out ?? null);
        if (path[0] !== "runner") {
          const [name = "", call = ""] = path;
          const probe = probes.getByName(name) as unknown as Calls<ProbeShape>;
          const args = (yield* req.json) as Array<never>;
          return yield* answer(yield* (probe[call] as Calls<ProbeShape>[string])(...args));
        }
        const [, name = "", call = "", attempt, run, file = ""] = path;
        const runner = runners.getByName(name) as unknown as Calls<RunnerShape>;
        if (call === "upload") {
          const raw = req.source as Request;
          // No Content-Length is no length, which the mailbox refuses as such: not a length of 0.
          const header = raw.headers.get("content-length");
          const length = header === null ? undefined : Number(header);
          const caller = { attempt: Number(attempt), run: Number(run) };
          return yield* answer(
            yield* (runner.upload as RunnerShape["upload"])(
              caller,
              file,
              length,
              raw.body as ReadableStream<Uint8Array>,
            ),
          );
        }
        const args = (yield* req.json) as Array<never>;
        return yield* answer(yield* (runner[call] as Calls<RunnerShape>[string])(...args));
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.succeed(HttpServerResponse.text(String(cause), { status: 500 })),
        ),
      ),
    };
  }),
) {}
