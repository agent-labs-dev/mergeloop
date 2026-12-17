// What the tests share: a scratch directory each, and plain git to build repositories and bundles
// with, apart from the Publisher's own runner. They run against the host's git, whose version a
// test holds to at least the one the Publisher image pins.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The git the Publisher image pins, as `git --version` says it. */
export const IMAGE_GIT = [2, 47, 3] as const;

/** A directory of its own, removed by `done`. */
export const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "mergeloop-publisher-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
};

const PLAIN_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

/** Plain git in `cwd`, for building what a test reads: its stdout, trimmed; failing loudly. */
export const plain = (cwd: string, args: ReadonlyArray<string>, input?: string | Buffer) => {
  const r = spawnSync("git", args, {
    cwd,
    env: PLAIN_ENV,
    input,
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (r.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${r.status}\n${r.stderr?.toString() ?? ""}`);
  return r.stdout.toString("utf8").trim();
};

/** The host git's version, as three numbers. */
export const hostGit = () => {
  const m = /git version (\d+)\.(\d+)\.(\d+)/.exec(plain(".", ["--version"]));
  return [Number(m?.[1]), Number(m?.[2]), Number(m?.[3])] as const;
};
