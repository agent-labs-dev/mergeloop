// A GitHub for the Publisher's tests: the three object routes of the Git Data API, answered from a
// bare repository with plain git, as GitHub makes them. A blob is written; a tree is the base tree
// with the entries applied (a missing blob fails it, as GitHub refuses it); a commit is the App's,
// on the parents given. Each answer has GitHub's shape, for the ids the Publisher reads.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const APP_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "mergeloop[bot]",
  GIT_AUTHOR_EMAIL: "bot@example.com",
  GIT_COMMITTER_NAME: "GitHub",
  GIT_COMMITTER_EMAIL: "noreply@example.com",
  GIT_AUTHOR_DATE: "2026-02-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-02-01T00:00:00Z",
};

export interface Made {
  readonly blobs: Array<string>;
  readonly trees: Array<{ readonly base_tree: string; readonly tree: ReadonlyArray<unknown> }>;
  readonly commits: Array<{
    readonly message: string;
    readonly tree: string;
    readonly parents: ReadonlyArray<string>;
  }>;
}

export const fakeGitHub = (
  dir: string,
  o: {
    /** Changes an answer before it is sent. */
    readonly answer?: (kind: string, json: Record<string, unknown>) => Record<string, unknown>;
    /** A tree of more entries than this times out, as GitHub answers a large one. */
    readonly treeTimeout?: number;
  } = {},
) => {
  const gitDir = join(dir, "github.git");
  const index = join(dir, "github.index");
  const git = (
    args: ReadonlyArray<string>,
    input?: string | Buffer,
    env: Record<string, string> = {},
  ) => {
    const r = spawnSync("git", ["--git-dir", gitDir, ...args], {
      env: { ...APP_ENV, ...env },
      input,
      maxBuffer: 1024 * 1024 * 1024,
    });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr?.toString() ?? ""}`);
    return r.stdout.toString("utf8").trim();
  };
  git(["init", "-q", "--bare", gitDir]);
  const made: Made = { blobs: [], trees: [], commits: [] };
  const send = (async (url: string, init: RequestInit) => {
    const kind = new URL(url).pathname.split("/").at(-1) ?? "";
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    let json: Record<string, unknown>;
    try {
      if (kind === "blobs") {
        const sha = git(
          ["hash-object", "-w", "--stdin"],
          Buffer.from(String(body.content), "base64"),
        );
        made.blobs.push(sha);
        json = { sha, url: `https://api.github.com/blobs/${sha}` };
      } else if (kind === "trees") {
        const entries = body.tree as Array<{ path: string; mode: string; sha: string | null }>;
        made.trees.push({ base_tree: String(body.base_tree), tree: entries });
        // As GitHub: a tree with no entries is refused, and one past its time times out.
        if (entries.length === 0)
          return new Response(JSON.stringify({ message: "Invalid tree info" }), { status: 422 });
        if (o.treeTimeout !== undefined && entries.length > o.treeTimeout)
          return new Response(
            JSON.stringify({ message: "The request timed out. Try with fewer entries." }),
            { status: 422 },
          );
        const env = { GIT_INDEX_FILE: index };
        git(["read-tree", String(body.base_tree)], undefined, env);
        const lines = entries
          .map((e) =>
            e.sha === null ? `0 ${"0".repeat(40)}\t${e.path}` : `${e.mode} ${e.sha}\t${e.path}`,
          )
          .join("\n");
        git(["update-index", "--index-info"], `${lines}\n`, env);
        json = { sha: git(["write-tree"], undefined, env), tree: [], truncated: false };
      } else if (kind === "commits") {
        const parents = body.parents as Array<string>;
        made.commits.push({ message: String(body.message), tree: String(body.tree), parents });
        const sha = git(
          ["commit-tree", String(body.tree), ...parents.flatMap((p) => ["-p", p]), "-F", "-"],
          String(body.message),
        );
        json = {
          sha,
          tree: { sha: String(body.tree) },
          parents: parents.map((p) => ({ sha: p })),
          message: String(body.message),
          verification: { verified: true },
        };
      } else return new Response("{}", { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ message: String(e) }), { status: 422 });
    }
    return new Response(JSON.stringify(o.answer?.(kind, json) ?? json), { status: 201 });
  }) as unknown as typeof fetch;
  return { gitDir, git, send, made };
};
