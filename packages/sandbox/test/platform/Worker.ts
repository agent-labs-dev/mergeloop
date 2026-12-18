// The local platform test's Worker (test only), in local workerd:
// - `POST /start`, a request as its body: the runner named by the request's digest, which the
//   platform binds into each box's props as the job's key, started on it; answers the name.
// - `POST /runner/<name>/<call>`, the call's arguments a JSON array: calls that runner.
// - `/gate`: a box's request, as the router hands it on, with the props bound to the box in
//   `x-mergeloop-props` and the URL it was sent to in `x-mergeloop-url`. Answered by the real gate's
//   sender (`@mergeloop/gate`'s `Send.sender`), its grant and budgets the runner's, and the mailbox
//   over HTTP its upstream for the platform's internal hosts. Nothing else is an upstream here.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Gate, Rows, Send } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as JR from "../../src/JobRunner.ts";
import * as J from "../../src/job.ts";
import * as MH from "../../src/mailboxHttp.ts";
import PlatformRunner, { type PlatformShape } from "./Runner.ts";

type Calls = Record<string, (...a: Array<never>) => Effect.Effect<unknown>>;
const INTERNAL: ReadonlyArray<string> = Object.values(Rows.INTERNAL);

export default class PlatformWorker extends Cloudflare.Worker<PlatformWorker>()(
  "PlatformTestWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const runners = yield* PlatformRunner;
    const runnerOf = (name: string) => runners.getByName(name) as unknown as PlatformShape & Calls;
    /** One sender for each container run, as the platform holds one for its intercept. */
    const senders = new Map<string, ReturnType<typeof Send.sender<void>>>();

    const gate = (raw: Request) =>
      Effect.gen(function* () {
        const props = JSON.parse(raw.headers.get("x-mergeloop-props") ?? "null") as unknown;
        const url = raw.headers.get("x-mergeloop-url") ?? "";
        const p = Gate.decodeProps(props);
        const caller = p === undefined ? undefined : MH.callerOf(p.nonce);
        if (p === undefined || caller === undefined) return new Response(null, { status: 404 });
        // Looked up on each call: a stub made in one request is no use in another.
        const runner = () => runnerOf(p.key);
        const headers = [...raw.headers.entries()].filter(
          ([k]) => !k.startsWith("x-mergeloop-") && k !== "host",
        );
        const run = `${p.key}/${p.nonce}`;
        const send =
          senders.get(run) ??
          Send.sender<void>({
            grant: (decision, external) =>
              Effect.runPromise(runner().grant(caller, decision, external)) as never,
            budgets: {
              responseBytes: (bytes) => Effect.runPromise(runner().responseBytes(caller, bytes)),
              denied: (denial) => Effect.runPromise(runner().denied(caller, denial)),
            },
            fetch: async (to, init) => {
              if (!INTERNAL.includes(new URL(to).hostname))
                return new Response("no upstream on the local platform", { status: 502 });
              // The sender names the body's declared length apart from its headers, as the platform
              // frames what it sends: the upstream is told it as the body's length.
              const headers: Array<readonly [string, string]> = [
                ...init.headers.filter(([k]) => k !== "content-length"),
                ...(init.length === null ? [] : [["content-length", String(init.length)] as const]),
              ];
              const a = await Effect.runPromise(
                runner().mailbox(
                  // The run's props, for the host this request is to: one sender serves them all.
                  { ...(props as object), host: new URL(to).hostname },
                  init.method,
                  to,
                  headers,
                  init.body,
                ),
              );
              return new Response(a.body, {
                status: a.status,
                headers: a.headers.map(([k, v]) => [k, v]),
              });
            },
          });
        senders.set(run, send);
        return yield* Effect.promise(() =>
          send(
            props,
            new Request(url, {
              method: raw.method,
              headers,
              body: raw.body,
              ...(raw.body === null ? {} : { duplex: "half" }),
            } as RequestInit),
          ),
        );
      });

    return {
      fetch: Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const raw = req.source as Request;
        const path = new URL(raw.url).pathname.split("/").slice(1);
        if (path[0] === "gate") return HttpServerResponse.raw(yield* gate(raw));
        if (path[0] === "start") {
          const decoded = J.decodeRequest(yield* req.json);
          if (decoded._tag === "Invalid")
            return HttpServerResponse.text(decoded.reason, { status: 400 });
          const name = yield* JR.digestOf(decoded.request);
          const reply = yield* runnerOf(name).start(decoded.request);
          return yield* HttpServerResponse.json({ name, reply });
        }
        const [, name = "", call = ""] = path;
        const args = (yield* req.json) as Array<never>;
        const out = yield* (runnerOf(name)[call] as Calls[string])(...args);
        return yield* HttpServerResponse.json(out ?? null);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.succeed(HttpServerResponse.text(String(cause), { status: 500 })),
        ),
      ),
    };
  }),
) {}
