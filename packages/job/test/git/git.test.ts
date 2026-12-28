// The git a rebase job runs, against what `crates/git` makes of the same repositories: each
// scenario of `fixtures/git/ops.json` runs on a clone of its bundle, and what each step returns,
// and the state it leaves, must be what `git.rust.jsonl` holds (`crates/git/src/fixtures.rs`).
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Trailers } from "@mergeloop/core";
import * as Git from "../../src/git/git.ts";
import { GitFailed } from "../../src/git/run.ts";

const fixtures = new URL("../fixtures/git/", import.meta.url).pathname;

const plainGit = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, { cwd }).toString();

/** A value with its object keys sorted, as the Rust's `json!` writes it. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sorted)
    : v !== null && typeof v === "object"
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sorted((v as Record<string, unknown>)[k])]),
        )
      : v;

const step = (s: Git.RebaseStep) =>
  s._tag === "Done" ? { done: true } : { conflict: { commit: s.commit, files: s.files } };

const state = (wt: string, base: string) => {
  const log = plainGit(
    wt,
    "log",
    "--first-parent",
    "--format=%H%x00%T%x00%P%x00%an <%ae>%x00%cn <%ce>%x00%B%x01",
    `${base}..HEAD`,
  );
  const fields = log
    .split("\u0001")
    .map((c) => c.trimStart())
    .filter((c) => c !== "")
    .map((c) => c.split("\0"));
  // A parent made here is named by its place in the list, as its id depends on the time it was
  // made; any other by its id.
  const ids = fields.map((f) => f[0]);
  const commits = fields.map(([, tree, parents = "", author, committer, message = ""]) => ({
    tree,
    parents: parents
      .split(/\s+/)
      .filter((p) => p !== "")
      .map((p) => (ids.includes(p) ? `#${ids.indexOf(p)}` : p)),
    author,
    committer,
    message: message.trimEnd(),
  }));
  return {
    tree: plainGit(wt, "rev-parse", "HEAD^{tree}").trim(),
    status: plainGit(wt, "status", "--porcelain"),
    commits,
  };
};

const run = async (
  env: { wt: string; tmp: string; bundle: string },
  s: Array<string>,
): Promise<unknown> => {
  const [op, a = "", b = ""] = s;
  const { wt } = env;
  switch (op) {
    case "checkout":
      return Git.checkoutDetached(wt, a).then(() => null);
    case "rebase":
      return step(await Git.rebase(wt, a, s[2]));
    case "continue":
      return step(await Git.continueResolution(wt, a));
    case "abort":
      return Git.rebaseAbort(wt).then(() => null);
    case "unmerged":
      return Git.unmergedFiles(wt);
    case "untracked":
      return Git.untrackedFiles(wt);
    case "keepFix":
      return Git.keepFix(wt, s.length > 1 ? s.slice(1) : undefined);
    case "changedFiles":
      return Git.changedFiles(wt, a, b);
    case "isDirty":
      return Git.isDirty(wt);
    case "hasMerges":
      return Git.hasMerges(wt, a, b);
    case "mergesCleanly":
      return Git.mergesCleanly(wt, a, b);
    case "isAncestor":
      return Git.isAncestor(wt, a, b);
    case "mergeBase":
      return Git.mergeBase(wt, a, b);
    case "merge":
      return Git.merge(wt, a, b);
    case "commitMerge":
      return Git.commitMerge(wt, a, b).then(() => null);
    case "commitMessage":
      return Git.commitMessage(wt, a);
    case "revParse":
      return Git.revParse(wt, a);
    case "write":
      mkdirSync(dirname(join(wt, a)), { recursive: true });
      writeFileSync(join(wt, a), b);
      return null;
    case "remove":
      rmSync(join(wt, a));
      return null;
    case "bundle": {
      const file = join(env.tmp, "out.bundle");
      await Git.createBundle(wt, file, a, b);
      const head = await Git.revParse(wt, a);
      const verify = plainGit(wt, "bundle", "verify", file).split("\n");
      const from = verify.findIndex((l) => l.startsWith("The bundle requires"));
      const rest = verify.slice(from + 1);
      const end = rest.findIndex((l) => l.startsWith("The bundle"));
      return {
        heads: plainGit(wt, "bundle", "list-heads", file).replaceAll(head, "<rev>"),
        requires: rest.slice(0, end < 0 ? undefined : end).map((l) => l.trim()),
      };
    }
    case "diffFile":
      return Git.diffFile(wt, a, b, s[3] ?? "");
    case "showFile":
      return (await Git.showFile(wt, a, b)) ?? null;
    case "commitsWith":
      return Git.commitsWith(wt, a, b, s[3] === "agent" ? Trailers.AGENT_TRAILERS : []);
    case "patchOf":
      return Git.patchOf(wt, a, s.slice(2));
    case "commit":
      return Git.commit(wt, s.slice(2), a).then(() => null);
    case "resetTo":
      return Git.resetTo(wt, a).then(() => null);
    case "apply":
      return Git.apply(wt, a).then(() => null);
    case "state":
      return state(wt, a);
    case "fetchFresh": {
      const fresh = join(env.tmp, "fresh");
      await Git.init(fresh, env.bundle);
      await Git.fetch(
        fresh,
        s.slice(1).map((r) => {
          const [src = "", dst = ""] = r.replace(/^\+/, "").split(":");
          return Git.refspec(src, dst);
        }),
      );
      env.wt = fresh;
      return null;
    }
    default:
      throw new Error(`no step ${op}`);
  }
};

describe("the job's git, against the Rust's on the same repositories", () => {
  it("returns what the Rust returns at every step, and leaves what it leaves", async () => {
    const scenarios = JSON.parse(readFileSync(join(fixtures, "ops.json"), "utf8")) as Array<{
      name: string;
      repo: string;
      steps: Array<Array<string>>;
    }>;
    const rust = readFileSync(join(fixtures, "git.rust.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "");
    expect(rust.length).toBe(scenarios.length);
    for (const [i, sc] of scenarios.entries()) {
      const tmp = realpathSync(mkdtempSync(join(tmpdir(), "git-fix-")));
      const bundle = join(fixtures, "repos", `${sc.repo}.bundle`);
      plainGit(tmp, "clone", "-q", bundle, "repo");
      const env = { wt: join(tmp, "repo"), tmp, bundle };
      const results: Array<unknown> = [];
      for (const s of sc.steps) {
        let r: unknown;
        try {
          r = await run(env, s);
        } catch (e) {
          r = { error: (e as Error).message.replaceAll(tmp, "<dir>") };
        }
        results.push([s[0], r]);
      }
      expect(JSON.stringify(sorted({ name: sc.name, steps: results })), sc.name).toBe(rust[i]);
    }
  }, 60_000);
});

/**
 * Runs `body` on a repository whose PR conflicts with `main`, with a `git` on PATH that notes each
 * call's arguments and `GIT_EDITOR` before it runs the real one.
 */
const recording = async (body: (repo: string) => Promise<void>) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "git-rec-")));
  const g = (...args: Array<string>) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: repo,
    });
  g("init", "-q", "-b", "main");
  writeFileSync(join(repo, "f"), "base\n");
  g("add", "f");
  g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "pr");
  writeFileSync(join(repo, "f"), "pr\n");
  g("commit", "-q", "-am", "pr");
  g("checkout", "-q", "main");
  writeFileSync(join(repo, "f"), "main\n");
  g("commit", "-q", "-am", "main");
  g("checkout", "-q", "pr");
  g("remote", "add", "origin", repo);
  const bin = mkdtempSync(join(tmpdir(), "git-bin-"));
  const log = join(bin, "log");
  const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nprintf '%s\\0' "\${GIT_EDITOR-}" "$@" >> ${log}\nprintf '\\1' >> ${log}\nexec ${real} "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    await body(repo);
  } finally {
    process.env.PATH = path;
  }
  return readFileSync(log, "utf8")
    .split("\u0001")
    .filter((c) => c !== "")
    .map((c) => {
      const [editor = "", ...args] = c.split("\0").slice(0, -1);
      return { editor, args };
    });
};

describe("the job's git", () => {
  // `crates/git`'s own test, by name.
  it("a_fetch_that_hangs_is_cut_short", async () => {
    // A server that accepts the connection, then says nothing.
    const open: Array<Socket> = [];
    const server = createServer((c) => void open.push(c));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/r.git`;
    const repo = join(mkdtempSync(join(tmpdir(), "git-hang-")), "cache");
    await Git.init(repo, url);
    const started = performance.now();
    try {
      await expect(
        Git.fetch(repo, [Git.refspec("refs/heads/main", "refs/x")], 1_000),
      ).rejects.toThrow("git fetch: no result after 1s");
      expect(performance.now() - started).toBeLessThan(10_000);
    } finally {
      for (const c of open) c.destroy();
      server.close();
    }
  });

  it("refuses, before any git runs, anything from elsewhere git would misread", async () => {
    const repo = mkdtempSync(join(tmpdir(), "git-arg-"));
    const marker = join(repo, "ran");
    // A git that shows it ran: none of these may reach it.
    const bin = mkdtempSync(join(tmpdir(), "git-bin-"));
    writeFileSync(join(bin, "git"), `#!/bin/sh\ntouch ${marker}\nexit 1\n`);
    chmodSync(join(bin, "git"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const calls: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
        ["init's url", () => Git.init(join(repo, "a"), "--mirror")],
        ["init's url, -f", () => Git.init(join(repo, "b"), "-f")],
        ["revParse", () => Git.revParse(repo, "--output=/tmp/x")],
        ["checkoutDetached", () => Git.checkoutDetached(repo, "-b")],
        ["isAncestor, first", () => Git.isAncestor(repo, "--x", "HEAD")],
        ["isAncestor, second", () => Git.isAncestor(repo, "HEAD", "--x")],
        ["mergeBase, first", () => Git.mergeBase(repo, "--all", "HEAD")],
        ["mergeBase, second", () => Git.mergeBase(repo, "HEAD", "--all")],
        ["changedFiles, from", () => Git.changedFiles(repo, "--output=x", "HEAD")],
        ["changedFiles, to", () => Git.changedFiles(repo, "HEAD", "--output=x")],
        ["commitMessage", () => Git.commitMessage(repo, "--output=x")],
        ["rebase onto", () => Git.rebase(repo, "--exec=touch x")],
        ["rebase upstream", () => Git.rebase(repo, "main", "--root")],
        ["merge", () => Git.merge(repo, "--no-verify", "m")],
        ["hasMerges, base", () => Git.hasMerges(repo, "--all", "x")],
        ["hasMerges, head", () => Git.hasMerges(repo, "x", "--all")],
        ["mergesCleanly, a", () => Git.mergesCleanly(repo, "--x", "HEAD")],
        ["mergesCleanly, b", () => Git.mergesCleanly(repo, "HEAD", "--x")],
        ["createBundle's file", () => Git.createBundle(repo, "--x", "HEAD", "HEAD~1")],
        ["createBundle's rev", () => Git.createBundle(repo, join(repo, "b"), "-x", "HEAD")],
        ["createBundle's exclusion", () => Git.createBundle(repo, join(repo, "b"), "HEAD", "-x")],
        ["an exclusion as a revision", () => Git.revParse(repo, "^HEAD")],
        ["a NUL in a revision", () => Git.revParse(repo, "HEAD\0x")],
        ["a NUL in a value", () => Git.merge(repo, "HEAD", "a\0b")],
        ["a NUL in a trailer", () => Git.addTrailer(repo, "m", "a\0b")],
        ["a NUL in a merge's trailer", () => Git.commitMerge(repo, "m", "a\0b")],
        ["a NUL in a resolution's trailer", () => Git.continueResolution(repo, "a\0b")],
        ["an option as refspec", () => Git.fetch(repo, [Git.refspec("--upload-pack=x", "refs/x")])],
        ["a negative refspec", () => Git.fetch(repo, [Git.refspec("^refs/heads/main", "refs/x")])],
        ["a pattern refspec", () => Git.fetch(repo, [Git.refspec("refs/heads/*", "refs/x/*")])],
        ["a second refspec", () => Git.fetch(repo, [Git.refspec("refs/a:refs/b", "refs/x")])],
        ["a refspec not of a ref", () => Git.fetch(repo, [Git.refspec("main", "refs/x")])],
        [
          "a pattern as destination",
          () => Git.fetch(repo, [Git.refspec("refs/x", "refs/heads/*")]),
        ],
        [
          "a second refspec in the destination",
          () => Git.fetch(repo, [Git.refspec("refs/x", "refs/a:refs/b")]),
        ],
        ...[" ", "?", "[", "\\", "\n", "\x7f", "..", "@{", "/"].map(
          (c) =>
            [
              `a ref with ${JSON.stringify(c)}`,
              () => Git.fetch(repo, [Git.refspec(`refs/heads/a${c}`, "refs/x")]),
            ] as const,
        ),
        [
          "a refspec of a revision",
          () => Git.fetch(repo, [Git.refspec("refs/heads/a^{}", "refs/x")]),
        ],
        [
          "a refspec of an ancestor",
          () => Git.fetch(repo, [Git.refspec("refs/heads/a~1", "refs/x")]),
        ],
      ];
      for (const [name, call] of calls) {
        const e = await Promise.resolve()
          .then(call)
          .then(
            () => undefined,
            (x: unknown) => x,
          );
        expect(e instanceof GitFailed && e.reason, name).toBe("argument");
        expect(existsSync(marker), `${name}: git ran`).toBe(false);
      }
    } finally {
      process.env.PATH = path;
    }
  });

  // Each answer is what the Rust's `String::from_utf8` says of the same bytes.
  it("reads git's output as the Rust does: UTF-8, or the Rust's own error", () => {
    const read = (hex: string) => {
      try {
        return Git.utf8(Buffer.from(hex, "hex"));
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(
      [
        "e282",
        "e28241",
        "f09f41",
        "f09f9841",
        "c0af",
        "eda080",
        "41ff",
        "f4908080",
        "e08080",
        "e09080",
        "f0808080",
        "41e282ac",
      ].map(read),
    ).toEqual([
      "incomplete utf-8 byte sequence from index 0",
      "invalid utf-8 sequence of 2 bytes from index 0",
      "invalid utf-8 sequence of 2 bytes from index 0",
      "invalid utf-8 sequence of 3 bytes from index 0",
      "invalid utf-8 sequence of 1 bytes from index 0",
      "invalid utf-8 sequence of 1 bytes from index 0",
      "invalid utf-8 sequence of 1 bytes from index 1",
      "invalid utf-8 sequence of 1 bytes from index 0",
      "invalid utf-8 sequence of 1 bytes from index 0",
      "invalid utf-8 sequence of 1 bytes from index 0",
      "invalid utf-8 sequence of 1 bytes from index 0",
      "A€",
    ]);
  });

  it("takes from elsewhere what git reads as it is meant", () => {
    expect(Git.refspec("refs/pull/42/head", "refs/mergepatrol/head")).toBe(
      "+refs/pull/42/head:refs/mergepatrol/head",
    );
    expect(Git.refspec("refs/heads/fix-é.1", "refs/remotes/origin/fix-é.1")).toBe(
      "+refs/heads/fix-é.1:refs/remotes/origin/fix-é.1",
    );
  });

  it("fetches as the Rust does: no tags, forced, and a stalled connection dropped", async () => {
    const seen = await recording(async (repo) => {
      await Git.fetch(repo, [Git.refspec("refs/heads/main", "refs/x")]);
    });
    expect(seen.filter((c) => c.args.includes("fetch")).map((c) => c.args)).toEqual([
      [
        "-c",
        "core.hooksPath=/dev/null",
        "fetch",
        "-q",
        "--no-tags",
        "--force",
        "origin",
        "+refs/heads/main:refs/x",
      ],
    ]);
  });

  it("goes on with a rebase with no editor to wait on", async () => {
    const seen = await recording(async (repo) => {
      expect((await Git.rebase(repo, "main"))._tag).toBe("Conflict");
      writeFileSync(join(repo, "f"), "both\n");
      await Git.continueResolution(repo, "Resolved-by: MergeLoop, claude-code");
    });
    const going = seen.filter((c) => c.args.includes("--continue") || c.args.includes("--skip"));
    expect(going.map((c) => c.editor)).toEqual(["true"]);
  });

  it("passes a commit's author from the repository as a value, never as an option", async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "git-author-")));
    const g = (...args: Array<string>) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: repo,
      });
    g("init", "-q", "-b", "main");
    writeFileSync(join(repo, "f"), "base\n");
    g("add", "f");
    g("commit", "-q", "-m", "base");
    g("checkout", "-q", "-b", "pr");
    writeFileSync(join(repo, "f"), "pr\n");
    g("commit", "-q", "-am", "--no-verify", "--author", "--exec=touch x <x@y>");
    g("checkout", "-q", "main");
    writeFileSync(join(repo, "f"), "main\n");
    g("commit", "-q", "-am", "main");
    g("checkout", "-q", "pr");
    expect((await Git.rebase(repo, "main"))._tag).toBe("Conflict");
    writeFileSync(join(repo, "f"), "both\n");
    expect(await Git.continueResolution(repo, "Resolved-by: MergeLoop, claude-code")).toEqual({
      _tag: "Done",
    });
    expect(plainGit(repo, "log", "-1", "--format=%an <%ae>%n%B").trim()).toBe(
      "--exec=touch x <x@y>\n--no-verify\n\nResolved-by: MergeLoop, claude-code",
    );
  });

  it("trims what it reads as the Rust trims: U+0085 is whitespace to it, U+FEFF is not", async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "git-trim-")));
    const g = (...args: Array<string>) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: repo,
      });
    const edit = (text: string, ...commit: Array<string>) => {
      writeFileSync(join(repo, "f"), text);
      g("commit", "-q", "--cleanup=verbatim", "-a", ...commit);
    };
    g("init", "-q", "-b", "main");
    writeFileSync(join(repo, "f"), "base\n");
    g("add", "f");
    g("commit", "-q", "-m", "base");
    g("checkout", "-q", "-b", "pr");
    edit("pr 1\n", "-m", "one\u0085", "--author", "\u0085a <a@example.com>");
    edit("pr 2\n", "-m", "two\ufeff", "--author", "\ufeffb <b@example.com>");
    expect(await Git.commitMessage(repo, "pr~1")).toBe("one");
    expect(await Git.commitMessage(repo, "pr")).toBe("two\ufeff");
    expect(await Git.addTrailer(repo, "one\u0085", "T: x")).toBe("one\n\nT: x\n");
    expect(await Git.addTrailer(repo, "two\ufeff", "T: x")).toBe("two\ufeff\n\nT: x\n");
    g("checkout", "-q", "main");
    edit("main\n", "-m", "main");
    g("checkout", "-q", "pr");
    expect((await Git.rebase(repo, "main"))._tag).toBe("Conflict");
    writeFileSync(join(repo, "f"), "both 1\n");
    expect((await Git.continueResolution(repo, "T: x"))._tag).toBe("Conflict");
    writeFileSync(join(repo, "f"), "both 2\n");
    expect(await Git.continueResolution(repo, "T: x")).toEqual({ _tag: "Done" });
    expect(plainGit(repo, "log", "-2", "--format=%an")).toBe("\ufeffb\na\n");
  });
});
