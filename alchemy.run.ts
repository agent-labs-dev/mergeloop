import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import Api from "./apps/server/src/Api.ts";
import { Database } from "./apps/server/src/Database.ts";
import { sandboxUnlessDev } from "./apps/server/src/Sandbox.ts";

/** What the stack declares: the database, the Api, and in a deploy the job sandbox. */
export const STACK = Effect.gen(function* () {
  const db = yield* Database;
  const api = yield* Api;
  // The job sandbox, in a deploy only (`sandboxUnlessDev`).
  yield* sandboxUnlessDev;
  return {
    url: api.url.as<string>(),
    databaseName: db.databaseName,
  };
});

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
  STACK,
);
