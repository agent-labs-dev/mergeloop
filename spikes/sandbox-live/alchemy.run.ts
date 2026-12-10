// S0-live spike stack. Deploy only to `spike-*` stages; see README.md.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import Sbx from "./src/worker.ts";

export default Alchemy.Stack(
  "SandboxLive",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const w = yield* Sbx;
    return { url: w.url.as<string>() };
  }),
);
