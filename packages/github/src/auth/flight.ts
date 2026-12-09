// One request for many callers: what the token mint and the App's identity share.
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { type GitHubError, isBudgetExceeded } from "../errors.ts";

type Outcome<A> =
  | { readonly kind: "value"; readonly value: A }
  | { readonly kind: "failed"; readonly error: GitHubError }
  | { readonly kind: "again" };

/**
 * `run`, shared: a caller takes `kept`'s value when there is one; else, while a run is under way,
 * waits for it and shares its value, or its failure as GitHub answered it; else runs it. The run is
 * charged to the caller that started it, whose `RequestCount` its requests count in; waiters pay
 * nothing. A run that ends for its own caller's sake, its budget spent or the caller interrupted,
 * says nothing of GitHub: its waiters start again, and one of them runs it, charged to itself.
 */
export const sharedFlight = <A>(
  kept: Effect.Effect<A | undefined>,
  run: Effect.Effect<A, GitHubError>,
): Effect.Effect<A, GitHubError> => {
  let flying: Deferred.Deferred<Outcome<A>> | undefined;
  return Effect.gen(function* () {
    for (;;) {
      const value = yield* kept;
      if (value !== undefined) return value;
      if (flying === undefined) {
        // Set before any yield, so a caller that comes next waits on it.
        const shared = Deferred.makeUnsafe<Outcome<A>>();
        flying = shared;
        return yield* run.pipe(
          Effect.onExit((exit) => {
            flying = undefined;
            const outcome: Outcome<A> = Exit.isSuccess(exit)
              ? { kind: "value", value: exit.value }
              : Option.match(Exit.findErrorOption(exit), {
                  onNone: () => ({ kind: "again" }),
                  onSome: (error) =>
                    isBudgetExceeded(error) ? { kind: "again" } : { kind: "failed", error },
                });
            return Deferred.succeed(shared, outcome);
          }),
        );
      }
      const outcome = yield* Deferred.await(flying);
      if (outcome.kind === "value") return outcome.value;
      if (outcome.kind === "failed") return yield* outcome.error;
    }
  });
};
