// The local platform test's stack: its Worker and the runner's object, deployed into local workerd
// (`dev: true`), its state in the run's own directory. Test only.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import PlatformWorker from "./Worker.ts";

export default Alchemy.Stack(
  "SandboxPlatform",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const worker = yield* PlatformWorker;
    return { url: worker.url.as<string>() };
  }),
);
