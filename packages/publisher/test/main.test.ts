// The program's entry: its arguments, a spec it cannot take ending it with no report, and, run as
// the image runs it, the stub's contract: its usage, and SIGTERM ending it at once.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Main } from "../src/index.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

describe("the arguments", () => {
  it("are the mailbox's address, and a work directory", () => {
    expect(Main.parse(["--remote", "http://x/jobs/self"])).toEqual({
      remote: "http://x/jobs/self",
      work: "/work",
    });
    expect(Main.parse(["--remote", "r", "--work", "/w"])).toEqual({ remote: "r", work: "/w" });
    // A relative one, once, against the caller's working directory: git runs from `/`.
    expect(Main.parse(["--remote", "r", "--work", "w"])).toEqual({
      remote: "r",
      work: join(process.cwd(), "w"),
    });
    for (const args of [
      [],
      ["--remote"],
      ["--work", "/w"],
      ["--remote", "r", "--other", "x"],
      ["--remote", "r", "--work", ""],
      ["--remote", ""],
    ])
      expect(Main.parse(args)).toBeUndefined();
  });
});

describe("a run", () => {
  it("ends with 1 and no report on a spec it cannot take, saying why", async () => {
    const posted: Array<string> = [];
    const send = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") posted.push(url);
      return new Response('{"phase":"rebuilding"}');
    }) as unknown as typeof fetch;
    let said = "";
    expect(await Main.main(["--remote", "http://m/jobs/self"], { send }, (t) => (said += t))).toBe(
      1,
    );
    expect(said).toContain("the spec's phase");
    expect(posted).toEqual([]);
  });

  it("answers a preparing spec with a conflict: fetched, the report, then done", async () => {
    const posted: Array<string> = [];
    const spec = {
      phase: "preparing",
      repo: "o/r",
      pr: 7,
      head: "a".repeat(40),
      onto: "b".repeat(40),
      upstream: null,
      update: "rebase",
      refs: { head: "refs/heads/feature", onto: "refs/heads/main", upstream: null },
    };
    const send = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST")
        posted.push(`${url.slice("http://m/jobs/self/".length)} ${init.body}`);
      return new Response(init?.method === "POST" ? "{}" : JSON.stringify(spec));
    }) as unknown as typeof fetch;
    const work = mkdtempSync(join(tmpdir(), "publisher-prep-"));
    try {
      expect(await Main.main(["--remote", "http://m/jobs/self", "--work", work], { send })).toBe(0);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    expect(posted).toEqual(["fetched ", 'files/result.json {"_tag":"Conflict"}', "done "]);
  });

  it("ends with 2 and its usage without a mailbox, run as the image runs it", async () => {
    const child = spawn(process.execPath, [MAIN], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const code = await new Promise((done) => child.on("exit", done));
    expect(code).toBe(2);
    expect(err).toBe(Main.USAGE);
  });

  it("exits at once on SIGTERM while it waits for its spec", async () => {
    const server = createServer(() => {});
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const child = spawn(
        process.execPath,
        [MAIN, "--remote", `http://127.0.0.1:${port}/jobs/self`],
        {
          stdio: "ignore",
        },
      );
      await new Promise((done) => server.once("request", done));
      child.kill("SIGTERM");
      const code = await new Promise((done) => child.on("exit", (c, sig) => done(c ?? sig)));
      expect(code).toBe(143);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("ends with 0 once a phase has reported, the phase the spec names run", async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "main-"));
    try {
      const git = (gitDir: string, args: ReadonlyArray<string>, input?: string) => {
        const r = spawnSync("git", ["--git-dir", gitDir, ...args], {
          input,
          env: {
            PATH: process.env.PATH ?? "",
            GIT_AUTHOR_NAME: "T",
            GIT_AUTHOR_EMAIL: "t@e",
            GIT_COMMITTER_NAME: "T",
            GIT_COMMITTER_EMAIL: "t@e",
          },
        });
        if (r.status !== 0) throw new Error(r.stderr.toString());
        return r.stdout.toString().trim();
      };
      const base = join(dir, "base.git");
      const fork = join(dir, "fork.git");
      for (const r of [base, fork]) spawnSync("git", ["init", "-q", "--bare", r]);
      const blob = git(base, ["hash-object", "-w", "--stdin"], "x");
      const before = git(base, [
        "commit-tree",
        git(base, ["mktree"], `100644 blob ${blob}\tf\n`),
        "-m",
        "a",
      ]);
      const after = git(base, [
        "commit-tree",
        git(base, ["mktree"], `100644 blob ${blob}\tg\n`),
        "-p",
        before,
        "-m",
        "b",
      ]);
      git(base, ["update-ref", "refs/mergepatrol/publish/7", after]);
      git(base, ["push", "-q", fork, `${before}:refs/heads/feature`]);
      const spec = {
        phase: "push",
        repo: "o/r",
        pr: 7,
        fork: "someone/r",
        branch: "feature",
        before,
        after,
        ref: "refs/mergepatrol/publish/7",
      };
      const posted: Array<string> = [];
      const send = (async (url: string, init?: RequestInit) => {
        if (url.endsWith("/spec")) return new Response(JSON.stringify(spec));
        posted.push(`${url.split("/").at(-1)} ${String(init?.body ?? "")}`);
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch;
      const code = await Main.main(["--remote", "http://m/jobs/self", "--work", dir], {
        send,
        fetch: async (repo, _url, refs) => {
          git(repo.gitDir, ["fetch", "-q", base, ...refs.map((r) => `+${r}:${r}`)]);
        },
        push: async (repo, args) => {
          git(
            repo.gitDir,
            args.map((a) => (a.startsWith("https://") ? fork : a)),
          );
        },
      });
      expect(code).toBe(0);
      expect(posted).toEqual(["fetched ", 'result.json {"_tag":"Pushed"}', "done "]);
      expect(git(fork, ["rev-parse", "refs/heads/feature"])).toBe(after);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
