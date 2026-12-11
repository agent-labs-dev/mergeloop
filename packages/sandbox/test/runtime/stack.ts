// The runtime harness's stack: the probe's Worker and object, deployed by `runtime.test.ts` into
// local workerd (`dev: true`), its state in the run's own directory (`setup.ts`). Test only.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import ProbeWorker from "./Worker.ts";

export default Alchemy.Stack(
  "SandboxRuntime",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const worker = yield* ProbeWorker;
    return { url: worker.url.as<string>() };
  }),
);
