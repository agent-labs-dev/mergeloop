// The dashboard in the Worker's deploy: its build, as Alchemy's own executor runs a
// `Command.Build` (its provider's `reconcile` is the executor's `run`, then the output read), and
// the assets bound with the Worker first.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandExecutor, CommandExecutorLive } from "alchemy/Command";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect, it } from "vitest";
import {
  ASSETS_CONFIG,
  assetsOf,
  buildProps,
  INSTALL,
  ROOT,
  UI_DIR,
  UI_OUT,
} from "../src/Dashboard.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = fileURLToPath(new URL("../node_modules/.cache/", import.meta.url));
const made: Array<string> = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A directory of its own inside the worktree, removed after the test. */
const fresh = () => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(`${scratch}dashboard-`);
  made.push(dir);
  return dir;
};

/** `props` run as Alchemy's executor runs a `Build`'s command. */
const run = (props: ReturnType<typeof buildProps> & { readonly env?: Record<string, string> }) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const executor = yield* CommandExecutor;
      return yield* executor.run(props, { note: () => Effect.void });
    }).pipe(Effect.provide(CommandExecutorLive().pipe(Layer.provide(NodeServices.layer)))),
  );

/** A `node -e` writing `file`, quoted for the shell. */
const writes = (file: string) => `node -e "require('fs').writeFileSync('${file}', '')"`;

describe("the dashboard's build", () => {
  it("runs from the repository's root unless told otherwise", () => {
    expect(existsSync(`${ROOT}pnpm-workspace.yaml`)).toBe(true);
    expect(ROOT).toBe(root);
  });

  it("installs then builds the dashboard's own workspace, from the repo's root", async () => {
    // A `pnpm` of the test's own on the PATH, which writes down each call, and fails the install
    // when told to: the build's own command, as Alchemy's executor runs it, with no real install.
    const bin = fresh();
    writeFileSync(
      `${bin}/pnpm`,
      '#!/bin/sh\necho "$*" >> "$PNPM_LOG"\n[ "$1" = install ] && [ -n "$FAIL_INSTALL" ] && exit 1\nexit 0\n',
      { mode: 0o755 },
    );
    const props = buildProps(root);
    expect([props.cwd, props.outdir]).toEqual([`${root}${UI_DIR}`, UI_OUT]);
    const ran = async (env: Record<string, string>) => {
      const log = `${fresh()}/calls`;
      writeFileSync(log, "");
      const done = await run({
        ...props,
        cwd: bin,
        env: { PATH: `${bin}:${process.env.PATH ?? ""}`, PNPM_LOG: log, ...env },
      }).then(
        () => "done",
        () => "failed",
      );
      return [done, readFileSync(log, "utf8").trim().split("\n")];
    };
    expect(await ran({})).toEqual(["done", ["install --frozen-lockfile --prod=false", "build"]]);
    // An install that fails stops the build.
    expect(await ran({ FAIL_INSTALL: "1" })).toEqual([
      "failed",
      ["install --frozen-lockfile --prod=false"],
    ]);
  });

  it("runs both steps of its command, as Alchemy's executor runs it", async () => {
    const dir = fresh();
    await run({ ...buildProps(root), cwd: dir, command: `${writes("one")} && ${writes("two")}` });
    expect([existsSync(`${dir}/one`), existsSync(`${dir}/two`)]).toEqual([true, true]);
  });

  // What the build's command was before: without a shell, Alchemy splits it on spaces and hands
  // `&&` and the second program to the first as its arguments.
  it("would hand `&&` to the first program as an argument, without the shell", async () => {
    const dir = fresh();
    const argv =
      "node -e require('fs').writeFileSync('argv',JSON.stringify(process.argv.slice(1)))";
    await run({ ...buildProps(root), shell: false, cwd: dir, command: `${argv} && pnpm build` });
    expect(JSON.parse(readFileSync(`${dir}/argv`, "utf8"))).toEqual(["&&", "pnpm", "build"]);
  });

  it("installs the dev dependencies that build it, with NODE_ENV=production", async () => {
    // A workspace of its own, as `ui/` is, whose one dependency is a dev one on disk: no network.
    const dir = fresh();
    mkdirSync(`${dir}/tool`);
    writeFileSync(`${dir}/tool/package.json`, '{"name":"tool","version":"1.0.0"}');
    writeFileSync(`${dir}/pnpm-workspace.yaml`, "packages: []\n");
    writeFileSync(
      `${dir}/package.json`,
      '{"name":"ui-like","private":true,"devDependencies":{"tool":"file:./tool"}}',
    );
    await run({ ...buildProps(root), cwd: dir, command: "pnpm install --lockfile-only" });
    await run({ ...buildProps(root), cwd: dir, command: INSTALL, env: { NODE_ENV: "production" } });
    expect(existsSync(`${dir}/node_modules/tool/package.json`)).toBe(true);
  });
});

describe("the dashboard's assets", () => {
  it("are the build's files and their hash, bound with the Worker first and each path as itself", () => {
    expect(assetsOf({ outdir: "ui/dist", hash: { output: "the-hash" } })).toEqual({
      directory: "ui/dist",
      hash: "the-hash",
      runWorkerFirst: true,
      htmlHandling: "none",
      notFoundHandling: "none",
    });
    expect(ASSETS_CONFIG).toEqual({
      runWorkerFirst: true,
      htmlHandling: "none",
      notFoundHandling: "none",
    });
  });
});
