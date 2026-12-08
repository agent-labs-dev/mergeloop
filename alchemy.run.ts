import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import Api from "./apps/server/src/Api.ts";
import { Database } from "./apps/server/src/Database.ts";

export default Alchemy.Stack(
  "MergeLoop",
  {
    providers: Cloudflare.providers(),
    // A Stack's own `state` wins over `Test.make({ state })`, and `Cloudflare.state()` needs a
    // Cloudflare login even under `dev: true`: local state keeps the emulator test offline.
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const db = yield* Database;
    const api = yield* Api;
    return {
      url: api.url.as<string>(),
      databaseName: db.databaseName,
    };
  }),
);
