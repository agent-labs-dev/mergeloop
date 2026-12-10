import * as Config from "effect/Config";

/** The Worker variable that turns on `/api/dev/*`: `"true"` only when the stack runs in dev. */
export const DEV_ROUTES = "MERGELOOP_DEV_ROUTES";

/** Whether this deploy serves the dev routes, read at runtime. Unset reads false: fails closed. */
export const devRoutesAtRuntime = Config.Boolean(DEV_ROUTES).pipe(Config.withDefault(false));
