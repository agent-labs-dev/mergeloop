// The runtime harness's Worker. Test only.
// - `POST /<object>/<call>`, the call's arguments a JSON array: calls the probe object `<object>`.
// - `POST /runner/<object>/<call>`: the same, on the test job runner `<object>`.
// - `PUT /runner/<object>/upload/<attempt>/<run>/<file>`: streams the body, as the JobBox does,
//   into that runner's mailbox, with the request's `Content-Length`.
// - `POST /gate/<method>/<object>/<attempt>/<run>/<host>/<path>`: a container's `<method>` to `<host>`,
//   with the job's props naming that runner and run, through the sandbox Worker's default fetch
//   (`gateFetch.ts`), one kept for the isolate, its leases of response bytes small. Its body, its
//   length and type, and its signal are the request's. Answered as the gate answers, streamed.
//   The model proxy's host answers what it was asked, and records it past the response
//   (`waitUntil`); the internet is a fake within the Worker that streams `UPSTREAM_BYTES` in
//   pieces, so each answer leases its bytes from the runner as it streams.
// - `GET /waited`: what the proxy recorded past its responses.
// - A request with props, as a runner object mints one through `ctx.exports.default({ props })`:
//   the Sandbox Worker's own fetch (`Worker.ts`), over the same gate.
// Each other route answers what the call returned, as JSON.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as GateFetch from "../../src/gateFetch.ts";
import * as SandboxWorker from "../../src/Worker.ts";
import RuntimeProbe, { type ProbeShape } from "./Probe.ts";
import TestRunner, { type RunnerShape } from "./Runner.ts";

type Calls<S> = Record<string, (...a: Array<never>) => Effect.Effect<unknown>> & Partial<S>;

/** What the fake internet streams for each request, in pieces of `UPSTREAM_PIECE`. */
export const UPSTREAM_BYTES = 64 * 1024;
const UPSTREAM_PIECE = 4 * 1024;
/** A lease of response bytes: one piece, so a stream leases as it goes. */
export const GATE_LEASE = UPSTREAM_PIECE;

/** The fake internet's answer: its bytes in pieces, a few milliseconds apart. */
const upstream = () => {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (sent >= UPSTREAM_BYTES) return c.close();
      await new Promise((r) => setTimeout(r, 5));
      c.enqueue(new Uint8Array(UPSTREAM_PIECE).fill(97));
      sent += UPSTREAM_PIECE;
    },
  });
  return new Response(body, { headers: { "content-length": String(UPSTREAM_BYTES) } });
};

export default class ProbeWorker extends Cloudflare.Worker<ProbeWorker>()(
  "RuntimeProbeWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const probes = yield* RuntimeProbe;
    const runners = yield* TestRunner;
    const runnerOf = (key: string): GateFetch.Runner<never> => {
      const r = runners.getByName(key) as unknown as RunnerShape;
      const notHere = () => Effect.die("not served by the runtime harness");
      return {
        grant: r.grant,
        responseBytes: r.responseBytes,
        denied: r.denied,
        spec: r.spec,
        uploadStream: r.upload,
        done: r.done,
        publisher: notHere,
        publisherMay: notHere,
        readStream: notHere,
      };
    };
    /** What the proxy recorded past its responses. */
    const waited: Array<string> = [];
    const gate = GateFetch.make<never, RuntimeContext>({
      runner: (key) => Effect.sync(() => runnerOf(key)),
      models: (p, request) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => request.body?.cancel());
          // Past the response, through the request's own execution context.
          yield* Cloudflare.waitUntil(
            Effect.andThen(
              Effect.sleep("20 millis"),
              Effect.sync(() => waited.push(`${p.host} ${request.method}`)),
            ),
          );
          return new Response(`models ${p.host} ${request.method}`);
        }),
      fetch: async (url) =>
        new URL(url).host === "registry.npmjs.org"
          ? upstream()
          : new Response("no such upstream in the runtime harness", { status: 502 }),
      lease: GATE_LEASE,
    });
    return {
      fetch: Effect.gen(function* () {
        // A request minted with props, as an intercept's: the Sandbox Worker's own fetch.
        const props = yield* (yield* Cloudflare.WorkerExecutionContext).props;
        if (Object.keys(props).length > 0) return yield* SandboxWorker.fetchOf(gate);
        const req = yield* HttpServerRequest.HttpServerRequest;
        const path = new URL(req.url, "http://probe").pathname.split("/").slice(1);
        const answer = (out: unknown) => HttpServerResponse.json(out ?? null);
        if (path[0] === "gate") {
          const [, method = "", key = "", attempt, run, host = "", ...rest] = path;
          const bodyless = method === "GET" || method === "HEAD";
          const raw = req.source as Request;
          const props = { role: "job", key, nonce: `${attempt}/${run}`, host };
          // The body's length and type, as a container sends them; the outer request's own
          // headers are the harness's, not the container's.
          const headers = ["content-length", "content-type"].flatMap((k) => {
            const v = raw.headers.get(k);
            return v === null || bodyless ? [] : [[k, v] as [string, string]];
          });
          const scheme = host === "registry.npmjs.org" ? "https" : "http";
          const res = yield* gate(
            { ...props, repo: "o/r", agent: true },
            new Request(`${scheme}://${host}/${rest.join("/")}`, {
              method,
              headers,
              body: bodyless ? null : raw.body,
              signal: raw.signal,
              ...(bodyless ? {} : { duplex: "half" }),
            } as RequestInit),
          );
          return HttpServerResponse.raw(res);
        }
        if (path[0] === "waited") return yield* answer(waited);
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
