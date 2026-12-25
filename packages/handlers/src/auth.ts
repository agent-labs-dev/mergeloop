// Sessions, sign-in and first-run setup: the routes of `crates/web/src/auth.rs`. Each flow is
// `@mergeloop/auth`'s, from request parts to a `Reply`; a route hands it the parts the Rust's
// extractors read (headers, the query, the JSON body) and writes its reply out byte for byte.
// None sits behind `CallerMiddleware`: each flow reads the session itself, as the Rust's do.
import { AuthHandlers } from "@mergeloop/api/handlers";
import { Auth } from "@mergeloop/auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { fieldsOf, reply } from "./common.ts";
import { onOneClock } from "./OneClock.ts";

export const AuthLive: Layer.Layer<AuthHandlers, never, Auth> = Layer.effect(
  AuthHandlers,
  Effect.map(Auth, (auth) =>
    onOneClock(
      AuthHandlers.of({
        session: ({ request }) => reply(auth.session(request.headers)),
        unlock: ({ payload }) => reply(auth.unlock(payload)),
        startManifest: ({ request, payload }) =>
          reply(auth.startManifest(request.headers, payload)),
        manifestCallback: ({ request, query }) =>
          reply(auth.manifestCallback(request.headers, fieldsOf(query))),
        installed: ({ query }) => reply(auth.installed(fieldsOf(query))),
        login: ({ query }) => reply(auth.login(fieldsOf(query))),
        loginCallback: ({ request, query }) =>
          reply(auth.loginCallback(request.headers, fieldsOf(query))),
        logout: ({ request }) => reply(auth.logout(request.headers)),
      }),
    ),
  ),
);
