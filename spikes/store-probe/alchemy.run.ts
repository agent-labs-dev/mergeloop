// A throwaway stack that runs `@mergeloop/store/probe` in a SQLite-backed Durable Object on real
// Cloudflare. Deploy only to a `spike-*` stage, with `MERGELOOP_PROBE_SECRET` set to a random
// string, and destroy it after. State stays local: it never reads or writes the account's state.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import ProbeWorker from "./ProbeWorker.ts";

export default Alchemy.Stack(
  "MergeLoopStoreProbe",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const worker = yield* ProbeWorker;
    return { url: worker.url.as<string>() };
  }),
);
