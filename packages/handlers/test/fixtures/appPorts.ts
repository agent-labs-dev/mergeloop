// The App's credential spent subtly wrong: each a `GitHubAccess` the tests of
// `appBudget.test.ts` reject.
import * as Effect from "effect/Effect";
import { GitHubAccess } from "../../src/index.ts";

/** The caller's allowance taken after the App is asked, not before: a refusal that spent. */
export const appSpentAfter = GitHubAccess.layerSpending((spend, run) =>
  Effect.flatMap(run, (a) => Effect.as(spend, a)),
);
