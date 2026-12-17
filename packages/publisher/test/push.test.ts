// A fork's push phase: the hidden ref fetched and checked, `fetched` said, one push leased on the
// branch's head as it was, and its report; a push the lease refuses is reported, never forced.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Publisher } from "@mergeloop/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Git, Mailbox, Push } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

const REMOTE = "http://job.mergeloop.internal/jobs/self";

let s: ReturnType<typeof scratch>;
beforeEach(() => {
  s = scratch();
});
afterEach(() => s.done());

const at = (gitDir: string) => (args: ReadonlyArray<string>, input?: string) =>
  plain(s.dir, ["--git-dir", gitDir, ...args], input);

/** The job's repository with the created head at the hidden ref, and the fork at its branch. */
const repos = () => {
  const base = join(s.dir, "base.git");
  const fork = join(s.dir, "fork.git");
  for (const r of [base, fork]) plain(s.dir, ["init", "-q", "--bare", r]);
  const b = at(base);
  const blob = b(["hash-object", "-w", "--stdin"], "x");
  const before = b(["commit-tree", b(["mktree"], `100644 blob ${blob}\tf\n`), "-m", "the PR"]);
  const after = b([
    "commit-tree",
    b(["mktree"], `100644 blob ${blob}\tg\n`),
    "-p",
    before,
    "-m",
    "rebased",
  ]);
  b(["update-ref", "refs/mergepatrol/publish/7", after]);
  plain(s.dir, ["--git-dir", base, "push", "-q", fork, `${before}:refs/heads/feature`]);
  return { base, fork, before, after };
};

const spec = (r: ReturnType<typeof repos>): Publisher.PushSpec => ({
  phase: "push",
  repo: "o/r",
  pr: 7,
  fork: "someone/r",
  branch: "feature",
  before: r.before,
  after: r.after,
  ref: "refs/mergepatrol/publish/7",
});

const world = (r: ReturnType<typeof repos>) => {
  const said: Array<string> = [];
  let report: unknown;
  const send = (async (url: string, init?: RequestInit) => {
    said.push(`${init?.method ?? "GET"} ${url.replace(REMOTE, "")}`);
    if (url.endsWith("/files/result.json")) report = JSON.parse(String(init?.body));
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  const pushed: Array<ReadonlyArray<string>> = [];
  const work = join(s.dir, "work");
  mkdirSync(work);
  return {
    said,
    report: () => report,
    pushed,
    w: {
      mailbox: Mailbox.mailbox(REMOTE, send),
      work,
      fetch: async (repo: Git.Repo, _url: string, refs: ReadonlyArray<string>) => {
        at(repo.gitDir)(["fetch", "-q", r.base, ...refs.map((x) => `+${x}:${x}`)]);
      },
      // The push as the Publisher makes it, to the fork's repository here in place of GitHub's.
      push: async (repo: Git.Repo, args: ReadonlyArray<string>) => {
        pushed.push(args);
        const local = args.map((a) => (a === "https://github.com/someone/r.git" ? r.fork : a));
        const run = spawnSync("git", ["--git-dir", repo.gitDir, ...local], {
          env: { PATH: process.env.PATH ?? "" },
        });
        if (run.status !== 0)
          throw new Git.GitFailed("git push", "refused", {
            code: run.status,
            stderr: run.stderr.toString(),
          });
      },
    },
  };
};

describe("a push phase", () => {
  it("pushes the created head to the fork's branch, leased on its head as it was", async () => {
    const r = repos();
    const x = world(r);
    expect(await Push.push(x.w, spec(r))).toEqual({ _tag: "Pushed" });
    expect(x.pushed).toEqual([
      [
        "push",
        "-q",
        "--no-verify",
        `--force-with-lease=refs/heads/feature:${r.before}`,
        "https://github.com/someone/r.git",
        `${r.after}:refs/heads/feature`,
      ],
    ]);
    expect(at(r.fork)(["rev-parse", "refs/heads/feature"])).toBe(r.after);
    expect(x.said).toEqual(["POST /fetched", "POST /files/result.json", "POST /done"]);
  });

  it("reports a push the lease refuses, leaving the fork's branch where it was moved", async () => {
    const r = repos();
    const f = at(r.fork);
    const moved = f(["commit-tree", f(["mktree"], ""), "-m", "the author pushed"]);
    f(["update-ref", "refs/heads/feature", moved]);
    const x = world(r);
    const report = await Push.push(x.w, spec(r));
    expect(report).toEqual({
      _tag: "Rejected",
      reason: expect.stringContaining("the push to the fork was refused"),
    });
    expect(x.report()).toEqual(report);
    expect(f(["rev-parse", "refs/heads/feature"])).toBe(moved);
  });

  it("ends before saying fetched when the hidden ref is not at the head to push", async () => {
    const r = repos();
    const x = world(r);
    await expect(Push.push(x.w, { ...spec(r), after: r.before, before: r.after })).rejects.toThrow(
      "was fetched at",
    );
    expect(x.said).toEqual([]);
    expect(x.pushed).toEqual([]);
  });

  it("ends with no report on a push past its time, or killed: only a refusal is reported", async () => {
    for (const failed of [
      new Git.GitFailed("git push", "past 600s", { bound: "time" }),
      new Git.GitFailed("git push", "killed by SIGKILL", { code: null }),
    ]) {
      const r = repos();
      const x = world(r);
      await expect(
        Push.push({ ...x.w, push: async () => Promise.reject(failed) }, spec(r)),
      ).rejects.toBe(failed);
      expect(x.said).toEqual(["POST /fetched"]);
      s.done();
      s = scratch();
    }
    expect(Push.PUSH_MS).toBe(10 * 60_000);
  });

  it("reports git's reason as printable text, its end kept within a thousand characters", async () => {
    const r = repos();
    const x = world(r);
    const said = `${"x".repeat(5000)}\u0000\u001b[31m! [rejected] feature (stale info)`;
    const report = await Push.push(
      {
        ...x.w,
        push: async () =>
          Promise.reject(new Git.GitFailed("git push", "refused", { code: 1, stderr: said })),
      },
      spec(r),
    );
    const reason = (report as { reason: string }).reason;
    expect(reason).toMatch(
      /^the push to the fork was refused: x+\?\?\[31m! \[rejected\] feature \(stale info\)$/,
    );
    expect(reason.length).toBeLessThanOrEqual("the push to the fork was refused: ".length + 1000);
  });
});
