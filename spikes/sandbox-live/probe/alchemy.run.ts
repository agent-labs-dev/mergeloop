// Login probe: one trivial Worker, local state. Deploy to a spike-* stage, then destroy.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export const Probe = Cloudflare.Worker("Probe", {
  main: `${import.meta.dirname}/worker.ts`,
  compatibility: { date: "2026-11-17" },
});

export default Alchemy.Stack(
  "SandboxLiveProbe",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const w = yield* Probe;
    return { url: w.url.as<string>() };
  }),
);
