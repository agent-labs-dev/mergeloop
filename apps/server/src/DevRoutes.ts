import * as Config from "effect/Config";

/** The Worker variable that turns on `/api/dev/*`: `"true"` only when the stack runs in dev. */
export const DEV_ROUTES = "MERGELOOP_DEV_ROUTES";

/**
 * A switch as the plan binds it: on for exactly `true`, off for anything else, unset too. Read
 * one way at plan and at runtime, so a value typed by hand never means more there than here.
 */
export const exactlyTrue = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault("false"),
    Config.map((value) => value === "true"),
  );

/** Whether this deploy serves the dev routes, read at runtime. Unset reads false: fails closed. */
export const devRoutesAtRuntime = exactlyTrue(DEV_ROUTES);
