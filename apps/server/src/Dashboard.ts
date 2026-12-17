// The dashboard (`ui/`) in the Worker's deploy: built by the deploy itself (`Command.Build`), its
// own workspace installed first, and uploaded as the Worker's static assets.
//
// What the asset layer answers before the Worker is only the dashboard's built files, by name:
// `assets/`, where Vite writes the hashed bundles, and each entry of `ui/public`, which Vite copies
// as it is. Every other path runs the Worker first (`runWorkerFirst`), the page itself among them:
// `index.html` carries the server's own address, which the Worker fills in (the Rust's `ui.rs`),
// and a client route, a sign-in or an OAuth step is the Worker's to answer, never a file's.
import { readdirSync } from "node:fs";
import * as Command from "alchemy/Command";
import * as Effect from "effect/Effect";

/** Where the dashboard is, from the repo's root, and where its build goes, from there. */
export const UI_DIR = "ui";
export const UI_OUT = "dist";
/** Where Vite writes the hashed bundles in the build: its `build.assetsDir`. */
export const ASSETS_DIR = "assets";

/** A top-level entry of the dashboard's build, and whether it is a directory. */
export interface Built {
  readonly name: string;
  readonly dir: boolean;
}

/** The build's top-level entries the asset layer serves: Vite's bundles, and `ui/public`'s. */
export const builtNames = (publicDir: string): ReadonlyArray<Built> => [
  { name: ASSETS_DIR, dir: true },
  ...readdirSync(publicDir, { withFileTypes: true })
    .map((e) => ({ name: e.name, dir: e.isDirectory() }))
    .sort((a, b) => a.name.localeCompare(b.name)),
];

/** The paths the Worker answers first: all but the built files, each by its name. */
export const workerFirst = (built: ReadonlyArray<Built>): Array<string> => [
  "/*",
  ...built.map((b) => (b.dir ? `!/${b.name}/*` : `!/${b.name}`)),
];

/**
 * The dashboard built, and the Worker's `assets` of it. Its own workspace is installed from its
 * lockfile first: the root's install does not reach it. Rebuilt only when `ui/` changes.
 */
export const dashboardAssets = (root: string) =>
  Effect.map(
    Command.Build("Dashboard", {
      command: "pnpm install --frozen-lockfile && pnpm build",
      cwd: UI_DIR,
      outdir: UI_OUT,
    }),
    (build) => ({
      directory: build.outdir,
      hash: build.hash.output,
      // An unmatched path falls through to the Worker; nothing is answered with the page here.
      notFoundHandling: "none" as const,
      runWorkerFirst: workerFirst(builtNames(`${root}/${UI_DIR}/public`)),
    }),
  );
