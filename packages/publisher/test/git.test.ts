// The Publisher's git: every git it runs is hardened as stated, as git itself reads it, and what git
// prints is read within its bounds.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Git } from "../src/index.ts";
import { hostGit, IMAGE_GIT, plain, scratch } from "./support.ts";

let s: ReturnType<typeof scratch>;
let repo: Git.Repo;
beforeEach(async () => {
  s = scratch();
  repo = await Git.init(join(s.dir, "repo.git"));
});
afterEach(() => s.done());

it("runs on a git at least as new as the one the Publisher image pins", () => {
  const [a, b, c] = hostGit();
  const [x, y, z] = IMAGE_GIT;
  expect(a * 1e6 + b * 1e3 + c).toBeGreaterThanOrEqual(x * 1e6 + y * 1e3 + z);
});

describe("every git it runs", () => {
  // Written out here, not taken from the code: dropping one there fails the test.
  const SETTINGS = {
    "core.hooksPath": "/dev/null",
    "core.attributesFile": "/dev/null",
    "core.fsmonitor": "false",
    "protocol.ext.allow": "never",
    "submodule.recurse": "false",
    "credential.helper": "",
    "transfer.fsckObjects": "true",
    "fetch.fsckObjects": "true",
    "fetch.fsck.badFilemode": "error",
    "protocol.file.allow": "never",
  };

  it("has each hardening setting, as git reads it", async () => {
    for (const [key, value] of Object.entries(SETTINGS))
      expect(await Git.text(repo, ["config", "--get", key]), key).toBe(value);
  });

  it("gives index-pack the severities fetch.fsck sets, for a bundle's import to run it with", () => {
    expect(Git.FSCK).toBe("badFilemode=error");
  });

  it("refuses, on a fetch over git's transport, a tree of a bad file mode: a warning by git's default", async () => {
    // A repository holding a tree whose entry has mode 100664, which git never writes.
    const source = join(s.dir, "source.git");
    plain(s.dir, ["init", "-q", "--bare", source]);
    const blob = plain(source, ["hash-object", "-w", "--stdin"], "payload");
    const tree = plain(
      source,
      ["hash-object", "--literally", "-w", "-t", "tree", "--stdin"],
      Buffer.concat([Buffer.from("100664 file\0"), Buffer.from(blob, "hex")]),
    );
    plain(source, [
      "update-ref",
      "refs/heads/bad",
      plain(source, ["commit-tree", tree, "-m", "m"]),
    ]);
    // The file transport, allowed here alone, stands in for GitHub's: both fetch through upload-pack.
    const fetched = Git.run(repo, [
      "-c",
      "protocol.file.allow=user",
      "fetch",
      "-q",
      "--no-tags",
      `file://${source}`,
      "refs/heads/bad",
    ]);
    await expect(fetched).rejects.toThrow(/badFilemode/);
  });

  it("has an environment of PATH, HOME, no system or global config and no prompt, nothing else", () => {
    const parent = {
      PATH: "/bin",
      HOME: "/home/git",
      GIT_DIR: "/elsewhere",
      GIT_CONFIG_PARAMETERS: "'core.hookspath'='/x'",
      GIT_SSH_COMMAND: "x",
      LD_PRELOAD: "x",
    };
    expect(Git.env(parent)).toEqual({
      PATH: "/bin",
      HOME: "/home/git",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    });
  });

  it("reads no config but the repository's own and its command line, a global one in HOME included", async () => {
    const home = join(s.dir, "home");
    plain(s.dir, ["init", "-q", home]);
    writeFileSync(join(home, ".gitconfig"), "[test]\n\tkey = global\n");
    const was = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME };
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    try {
      const scopes = (await Git.text(repo, ["config", "--list", "--show-scope"]))
        .split("\n")
        .map((l) => l.split("\t")[0]);
      expect(new Set(scopes)).toEqual(new Set(["local", "command"]));
      const got = await Git.run(repo, ["config", "--get", "test.key"], { exitIsAnswer: true });
      expect(got.code).toBe(1);
    } finally {
      process.env.HOME = was.HOME;
      if (was.XDG === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = was.XDG;
    }
  });

  it("runs no hook the repository holds", async () => {
    const ran = join(s.dir, "hook-ran");
    const hook = join(repo.gitDir, "hooks", "reference-transaction");
    mkdirSync(join(repo.gitDir, "hooks"));
    writeFileSync(hook, `#!/bin/sh\ntouch ${ran}\n`);
    chmodSync(hook, 0o755);
    const blob = await Git.text(repo, ["hash-object", "-w", "--stdin"], { input: "x" });
    const tree = await Git.text(repo, ["mktree"], { input: `100644 blob ${blob}\tf\n` });
    const commit = await Git.text(repo, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit-tree",
      tree,
      "-m",
      "m",
    ]);
    await Git.run(repo, ["update-ref", "refs/heads/x", commit]);
    expect(existsSync(ran)).toBe(false);
  });

  it("refuses the file and ext transports", async () => {
    const other = join(s.dir, "other");
    plain(s.dir, ["init", "-q", other]);
    plain(other, ["commit", "-q", "--allow-empty", "-m", "m"]);
    const file = Git.run(repo, ["fetch", "-q", "--no-tags", `file://${other}`, "HEAD"]);
    await expect(file).rejects.toThrow(/transport 'file' not allowed/);
    const ext = Git.run(repo, ["fetch", "-q", "ext::sh -c true", "HEAD"]);
    await expect(ext).rejects.toThrow(/transport 'ext' not allowed/);
  });
});

describe("a repository it makes", () => {
  it("is bare, with no template's files, and a config of its own that it may not write", () => {
    expect(readdirSync(repo.gitDir).sort()).toEqual(["HEAD", "config", "objects", "refs"]);
    const config = join(repo.gitDir, "config");
    expect(readFileSync(config, "utf8")).toBe(
      "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
    );
    expect(statSync(config).mode & 0o777).toBe(0o444);
  });
});

describe("a listing it reads", () => {
  /** `n` blobs in the repository. */
  const blobs = async (n: number) => {
    for (let i = 0; i < n; i++)
      await Git.run(repo, ["hash-object", "-w", "--stdin"], { input: `blob ${i}` });
  };
  const LIST = ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"];

  it("hands over each entry as it comes", async () => {
    await blobs(20);
    const seen: Array<string> = [];
    await Git.stream(repo, LIST, { entries: 20, sep: "\n" }, (e) => seen.push(e.toString()));
    expect(seen.length).toBe(20);
    for (const e of seen) expect(e).toMatch(/^[0-9a-f]{40}$/);
  });

  it("cuts a listing past its entries, handing over none past them", async () => {
    await blobs(50);
    let seen = 0;
    const listed = Git.stream(repo, LIST, { entries: 10, sep: "\n" }, () => seen++);
    await expect(listed).rejects.toMatchObject({ bound: "entries" });
    expect(seen).toBe(10);
  });

  it("cuts a listing past its bytes", async () => {
    await blobs(50);
    const listed = Git.stream(repo, LIST, { entries: 1000, bytes: 100, sep: "\n" }, () => {});
    await expect(listed).rejects.toMatchObject({ bound: "bytes" });
  });

  it("cuts a listing at an entry its reader refuses, with the reader's error", async () => {
    await blobs(50);
    let seen = 0;
    const listed = Git.stream(repo, LIST, { entries: 1000, sep: "\n" }, () => {
      if (++seen === 3) throw new Error("refused");
    });
    await expect(listed).rejects.toThrow("refused");
    expect(seen).toBe(3);
  });

  it("kills git as soon as a listing passes its entries or its reader refuses one, though git then says nothing", async () => {
    // A git that lists three entries at once, then waits, deaf to SIGTERM.
    const slow = [
      "-c",
      `alias.slow=!/usr/bin/perl -e '$|=1; $SIG{TERM}="IGNORE"; print "a\\nb\\nc\\n"; sleep 5'`,
      "slow",
    ];
    for (const [call, each, expected] of [
      [{ entries: 1, sep: "\n" }, () => {}, { bound: "entries" }],
      [
        { entries: 10, sep: "\n" },
        () => {
          throw new Error("refused");
        },
        { message: "refused" },
      ],
    ] as const) {
      const start = performance.now();
      await expect(Git.stream(repo, slow, call, each)).rejects.toMatchObject(expected);
      expect(performance.now() - start).toBeLessThan(2_000);
    }
  });

  it("cuts a git's whole output past its bytes", async () => {
    const blob = await Git.text(repo, ["hash-object", "-w", "--stdin"], {
      input: "x".repeat(5000),
    });
    const read = Git.run(repo, ["cat-file", "blob", blob], { bytes: 1000 });
    await expect(read).rejects.toMatchObject({ bound: "bytes" });
  });
});
