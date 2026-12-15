// The runtime harness's Worker: `POST /<object>/<call>` with the call's arguments as a JSON array
// calls the probe object named `<object>`, and answers what it returns as JSON. Test only.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import RuntimeProbe, { type ProbeShape } from "./Probe.ts";

type Call = Exclude<keyof ProbeShape, "alarm">;

export default class ProbeWorker extends Cloudflare.Worker<ProbeWorker>()(
  "RuntimeProbeWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const probes = yield* RuntimeProbe;
    return {
      fetch: Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const [, name = "", call = ""] = new URL(req.url, "http://probe").pathname.split("/");
        const args = (yield* req.json) as Array<never>;
        const probe = probes.getByName(name) as unknown as Record<
          Call,
          (...a: Array<never>) => Effect.Effect<unknown>
        >;
        const out = yield* probe[call as Call](...args);
        return yield* HttpServerResponse.json(out ?? null);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.succeed(HttpServerResponse.text(String(cause), { status: 500 })),
        ),
      ),
    };
  }),
) {}
