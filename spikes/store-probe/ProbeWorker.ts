import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import StoreProbe from "./StoreProbe.ts";

/** The shared secret a probe call carries, generated at deploy time and never committed. */
export const SECRET = "MERGELOOP_PROBE_SECRET";

/** Whether `a` and `b` are equal, in time independent of where they differ. */
const same = (a: string, b: string) =>
  Effect.promise(async () => {
    const digest = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
    const [x, y] = await Promise.all([digest(a), digest(b)]);
    const subtle = crypto.subtle as unknown as {
      timingSafeEqual: (a: ArrayBuffer, b: ArrayBuffer) => boolean;
    };
    return subtle.timingSafeEqual(x, y);
  });

/** `POST /probe` with `Authorization: Bearer <secret>` runs the probe; anything else is 404. */
export default class ProbeWorker extends Cloudflare.Worker<ProbeWorker>()(
  "ProbeWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const probes = yield* StoreProbe;
    const secret = yield* Config.Redacted(SECRET).pipe(
      Config.withDefault(Redacted.make("")),
    );
    // Too short to be a secret: the deploy fails, and a running Worker refuses every request.
    const usable = Redacted.value(secret).length >= 32;
    if ((yield* Alchemy.ALCHEMY_PHASE) === "plan" && !usable) {
      return yield* Effect.die(`${SECRET} must be a random string of 32 characters or more`);
    }
    const notFound = HttpServerResponse.text("not found", { status: 404 });
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const path = new URL(request.url, "http://probe").pathname;
        const given = request.headers.authorization ?? "";
        const expected = `Bearer ${Redacted.value(secret)}`;
        if (
          !usable ||
          request.method !== "POST" ||
          path !== "/probe" ||
          !(yield* same(given, expected))
        ) {
          return notFound;
        }
        const report = yield* probes.getByName("store-probe").probe();
        return yield* HttpServerResponse.json(report);
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.orDie),
) {}
