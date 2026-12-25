// The OAuth server MCP clients sign in through: the routes of `crates/web/src/oauth.rs`, each
// `@mergeloop/auth`'s flow over the parts the Rust's extractors read. No caller: a client signs
// in here before it has one, and the consent page reads the browser's session itself.
import { OAuthHandlers } from "@mergeloop/api/handlers";
import { Auth } from "@mergeloop/auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { fieldsOf, reply } from "./common.ts";
import { onOneClock } from "./OneClock.ts";

export const OAuthLive: Layer.Layer<OAuthHandlers, never, Auth> = Layer.effect(
  OAuthHandlers,
  Effect.map(Auth, (auth) =>
    onOneClock(
      OAuthHandlers.of({
        resource: () => reply(auth.oauthResource),
        resourceMcp: () => reply(auth.oauthResource),
        server: () => reply(auth.oauthServer),
        register: ({ payload }) => reply(auth.register(payload)),
        authorize: ({ query }) => reply(auth.authorize(fieldsOf(query))),
        token: ({ payload }) => reply(auth.token(fieldsOf(payload))),
        consent: ({ request, query }) => reply(auth.consent(request.headers, fieldsOf(query))),
        answer: ({ request, payload }) => reply(auth.answer(request.headers, fieldsOf(payload))),
      }),
    ),
  ),
);
