// `Plans` over the workspace's D1 store: the subscription the Stripe webhook keeps, read at the
// moment of the question, and the keyed fair-use counts. Primary only, never a replica.
import { Billing } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Plans } from "./Gate.ts";

export const fromWorkspace = Layer.effect(
  Plans,
  Effect.gen(function* () {
    const b = yield* Billing;
    return Plans.of({
      subscription: (installationId) =>
        b
          .subscription(installationId)
          .pipe(Effect.map(Option.map((s) => ({ status: s.status, trialEnd: s.trialEnd })))),
      addSeat: b.addSeat,
      countOnce: b.countOnce,
      uncount: b.uncount,
      usedSince: b.fairUseSince,
    });
  }),
);
