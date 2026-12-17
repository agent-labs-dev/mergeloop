// The dashboard (`ui/`) in the Worker's deploy: built by the deploy itself (`Command.Build`), its
// own workspace installed first, and uploaded as the Worker's static assets.
//
// The Worker runs first for every request (`runWorkerFirst: true`): the asset layer decides no
// path. The Worker asks the `ASSETS` binding for a path itself (`Page.ts`), and with no HTML
// handling the binding answers that exact path's file or 404, never `page.html` for `/page` nor
// `index.html` for `/`.
import { fileURLToPath } from "node:url";
import * as Command from "alchemy/Command";
import * as Effect from "effect/Effect";

/** Where the dashboard is, from the repo's root, and where its build goes, from there. */
export const UI_DIR = "ui";
export const UI_OUT = "dist";

/**
 * Its own workspace, installed from its lockfile: the root's install does not reach it. With its
 * dev dependencies, which build it, whatever `NODE_ENV` the deployer has: pnpm 9 skips them when
 * it says `production`.
 */
export const INSTALL = "pnpm install --frozen-lockfile --prod=false";
export const BUILD = "pnpm build";

/** The build, as `Command.Build` runs it: the two steps through a shell, which runs `&&`. */
export const buildProps = (root: string) => ({
  command: `${INSTALL} && ${BUILD}`,
  shell: true,
  cwd: `${root}${UI_DIR}`,
  outdir: UI_OUT,
});

/** How the asset layer is bound: never before the Worker, and each path only as itself. */
export const ASSETS_CONFIG = {
  runWorkerFirst: true,
  htmlHandling: "none",
  notFoundHandling: "none",
} as const;

/** The Worker's `assets` of a build: its files and their hash, bound as `ASSETS_CONFIG` says. */
export const assetsOf = <D, H>(build: {
  readonly outdir: D;
  readonly hash: { readonly output: H };
}) => ({
  directory: build.outdir,
  hash: build.hash.output,
  ...ASSETS_CONFIG,
});

/** The repo's root, from this file, which only the deploy loads. */
export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The dashboard built, and the Worker's `assets` of it. Rebuilt only when `ui/` changes. */
export const dashboardAssets = (root: string = ROOT) =>
  Effect.map(Command.Build("Dashboard", buildProps(root)), assetsOf);
