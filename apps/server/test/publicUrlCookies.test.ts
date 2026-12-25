import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Auth } from "@mergeloop/auth";
import { Limiter } from "@mergeloop/handlers";
import { Batch, migrate, primaryServices } from "@mergeloop/workspace";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import { checkedUrl } from "../src/PublicUrl.ts";
import { handlerServices } from "../src/Services.ts";

it("keeps setup session cookies Secure for an accepted production HTTPS URL", async () => {
  const token = "a-setup-token-of-thirty-two-chars-or-more";
  const publicUrl = await Effect.runPromise(checkedUrl("HTTPS://mergeloop.test", false));
  const stores = primaryServices.pipe(
    Layer.provideMerge(Layer.effectDiscard(migrate)),
    Layer.provideMerge(Batch.sqlite),
    Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  );
  const services = handlerServices({
    publicUrl,
    secretKey: Redacted.make("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="),
    limiter: Limiter.memory(),
  }).pipe(
    Layer.provideMerge(stores),
    Layer.provide(
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: { MERGELOOP_SETUP_TOKEN: token } })),
    ),
  );
  const reply = await Effect.runPromise(
    Effect.flatMap(Auth, (auth) => auth.unlock({ token })).pipe(Effect.provide(services)),
  );
  expect(reply._tag).toBe("NoContent");
  if (reply._tag !== "NoContent") throw new Error("setup did not unlock");
  expect(reply.cookies[0]).toContain("; Secure");
});
