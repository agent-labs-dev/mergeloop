// The `Rereads` port of `@mergeloop/webhooks`, kept in `Discovered`: an ask returns once it is
// committed, and asking again is asking once.

import { type Reread, Rereads, RereadUnavailable } from "@mergeloop/webhooks";
import { Discovered, MAX_ASKS } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const key = (r: Reread) => ({
  installationId: r.installationId,
  repoId: r.kind === "installation" ? 0 : r.repoId,
});

/**
 * Keeps each of `requests`, `MAX_ASKS` a statement. Succeeds once all are committed; a failure
 * may have kept some, which asking again keeps once.
 */
export const ask = (
  requests: ReadonlyArray<Reread>,
): Effect.Effect<void, RereadUnavailable, Discovered> =>
  Effect.gen(function* () {
    const store = yield* Discovered;
    const now = yield* Clock.currentTimeMillis;
    for (let i = 0; i < requests.length; i += MAX_ASKS) {
      yield* store.ask(requests.slice(i, i + MAX_ASKS).map(key), now);
    }
  }).pipe(Effect.mapError((e) => new RereadUnavailable({ reason: e.message })));

/** `Rereads`, as the webhooks' second door calls it, on `Discovered`. */
export const rereads: Layer.Layer<Rereads, never, Discovered> = Layer.effect(
  Rereads,
  Effect.map(Discovered, (store) =>
    Rereads.of({ ask: (requests) => Effect.provideService(ask(requests), Discovered, store) }),
  ),
);
