import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import Api from "./apps/server/src/Api.ts";
import { Database } from "./apps/server/src/Database.ts";
import SandboxLive, { Sandbox } from "./apps/server/src/Sandbox.ts";

export default Alchemy.Stack(
  "MergeLoop",
  {
    providers: Cloudflare.providers(),
    // A Stack's own `state` wins over `Test.make({ state })`. A deploy keeps its state in
    // Cloudflare, so CI and every machine plan from the same rows; dev keeps it in `.alchemy`,
    // because `Cloudflare.state()` needs a Cloudflare login even under `dev: true`.
    state: Layer.unwrap(
      Effect.map(Alchemy.AlchemyContext, ({ dev }) =>
        dev ? Alchemy.localState() : Cloudflare.state(),
      ),
    ),
  },
  Effect.gen(function* () {
    const db = yield* Database;
    const api = yield* Api;
    // The job sandbox, in a deploy only: its images build with Docker, which a dev stack, and the
    // tests that run one, does without.
    const { dev } = yield* Alchemy.AlchemyContext;
    if (!dev) yield* Sandbox.pipe(Effect.provide(SandboxLive));
    return {
      url: api.url.as<string>(),
      databaseName: db.databaseName,
    };
  }),
);
