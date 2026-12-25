// The preparing phase past its replay: a clean one's commits created on GitHub by the publishing
// run's creation, each with its original message and author, only once `fetched` is said; the PR
// already on its trunk creating nothing; and what it reports for a conflict, when nothing is left,
// when creation refuses the result, and when GitHub refuses part-way or fails for now.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Publisher } from "@mergeloop/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Create from "../src/create.ts";
import { Bundle, Main, type Publishing, Remote } from "../src/index.ts";
import { prepare } from "../src/prepare.ts";
import { fakeGitHub } from "./fakeGitHub.ts";
import { plain, scratch } from "./support.ts";

let s: ReturnType<typeof scratch>;
let gh: ReturnType<typeof fakeGitHub>;
beforeEach(() => {
  s = scratch();
  gh = fakeGitHub(s.dir);
});
afterEach(() => s.done());

const g = (args: ReadonlyArray<string>, input?: string) =>
  plain(s.dir, ["--git-dir", gh.gitDir, ...args], input);
const blob = (text: string) => g(["hash-object", "-w", "--stdin"], text);
const tree = (files: Record<string, string>) =>
  g(
    ["mktree"],
    Object.entries(files)
      .map(([path, text]) => `100644 blob ${blob(text)}\t${path}\n`)
      .join(""),
  );
/** A commit written whole: its author as given. */
const commit = (files: Record<string, string>, parent: string, message: string, author = ANN) =>
  g(
    ["hash-object", "-t", "commit", "-w", "--stdin"],
    `tree ${tree(files)}\n${parent === "" ? "" : `parent ${parent}\n`}` +
      `author ${author} 1700000000 +0000\ncommitter C <c@example.com> 1700000000 +0000\n\n${message}`,
  );
const ANN = "Ann Example <ann@example.com>";

/** GitHub's repository: `main` moved past the base, `pr` the PR's commits on the base. */
const github = (pr: ReadonlyArray<[Record<string, string>, string]>, trunk = { t: "t\n" }) => {
  const base = commit({ a: "a\n" }, "", "base\n", "B <b@example.com>");
  const onto = commit({ a: "a\n", ...trunk }, base, "trunk\n", "B <b@example.com>");
  let head = base;
  for (const [files, message] of pr) head = commit({ a: "a\n", ...files }, head, message);
  g(["update-ref", "refs/heads/main", onto]);
  g(["update-ref", "refs/heads/pr", head]);
  return { base, onto, head };
};

const specOf = (h: { head: string; onto: string }): Publisher.PreparingSpec => ({
  phase: "preparing",
  repo: "o/r",
  pr: 7,
  head: h.head,
  onto: h.onto,
  upstream: null,
  baseSha: null,
  update: "rebase",
  refs: { head: "refs/heads/pr", onto: "refs/heads/main", upstream: null },
});

/** The fetch, here from the fake GitHub's repository, each ref into itself. */
const fetchHere: Publishing.Fetch = async (repo, _url, refs) => {
  plain(s.dir, [
    "--git-dir",
    repo.gitDir,
    "fetch",
    "-q",
    gh.gitDir,
    ...refs.map((r) => `+${r}:${r}`),
  ]);
};

/** Every request GitHub was sent, by its path's end; and `send` as given, counting them. */
const counted = (send: typeof fetch) => {
  const asked: Array<string> = [];
  const counting = (async (url: string, init?: RequestInit) => {
    asked.push(new URL(url).pathname.split("/").slice(-2).join("/"));
    return send(url, init);
  }) as unknown as typeof fetch;
  return { asked, send: counting };
};

/** A clock that waits for nothing: GitHub's retries at once. */
const atOnce: Remote.Clock = {
  now: () => 0,
  sleep: async () => {},
  deadline: Number.POSITIVE_INFINITY,
};

const run = (spec: Publisher.PreparingSpec, send: typeof fetch = gh.send) => {
  const work = join(s.dir, `work-${Math.random().toString(36).slice(2)}`);
  mkdirSync(work);
  const said: Array<string> = [];
  const report = prepare(
    {
      work,
      fetch: fetchHere,
      remote: Remote.remote("o/r", send, atOnce),
      fetched: async () => {
        said.push(
          `fetched with ${gh.made.blobs.length + gh.made.trees.length + gh.made.commits.length} made`,
        );
      },
    },
    spec,
  );
  return { report, said };
};

const nothingMade = () => expect(gh.made).toEqual({ blobs: [], trees: [], commits: [] });

describe("a clean replay", () => {
  it("is created after fetched, each commit with its original message and author, and reported by its last", async () => {
    const h = github([
      [{ p: "p\n" }, "add p\n\nwhy p\n"],
      [{ p: "p\n", q: "q\n" }, "add q\n"],
    ]);
    const { report, said } = run(specOf(h));
    const r = await report;
    expect(said).toEqual(["fetched with 0 made"]);
    if (r._tag !== "Clean") throw new Error(JSON.stringify(r));
    expect(g(["rev-parse", `${r.created}^{tree}`])).toBe(
      tree({ a: "a\n", t: "t\n", p: "p\n", q: "q\n" }),
    );
    expect(gh.made.commits.map((c) => c.message)).toEqual([
      `add p\n\nwhy p\n\nCo-authored-by: ${ANN}\n`,
      `add q\n\nCo-authored-by: ${ANN}\n`,
    ]);
    // The PR's own blobs GitHub has: none sent again.
    expect(gh.made.blobs).toEqual([]);
    // On the trunk, each on the one before, the last the head reported.
    expect(gh.made.commits[0]?.parents).toEqual([h.onto]);
    expect(g(["rev-list", "--first-parent", `${h.onto}..${r.created}`]).split("\n")).toHaveLength(
      2,
    );
  });

  it("of a PR already on its trunk creates nothing, and reports the PR's own head", async () => {
    const h = github([]);
    const head = commit({ a: "a\n", t: "t\n", p: "p\n" }, h.onto, "add p\n");
    g(["update-ref", "refs/heads/pr", head]);
    const { asked, send } = counted(gh.send);
    expect(await run(specOf({ head, onto: h.onto }), send).report).toEqual({
      _tag: "Clean",
      created: head,
    });
    expect(asked).toEqual([]);
  });

  it("carries a message and an author that begin with a byte-order mark as they are", async () => {
    const bom = "\uFEFFBo <\uFEFFbo@example.com>";
    const h = github([]);
    const head = commit({ a: "a\n", p: "p\n" }, h.base, "\uFEFFadd p\n", bom);
    g(["update-ref", "refs/heads/pr", head]);
    expect(await run(specOf({ head, onto: h.onto })).report).toMatchObject({ _tag: "Clean" });
    expect(gh.made.commits.map((c) => c.message)).toEqual([
      `\uFEFFadd p\n\nCo-authored-by: ${bom}\n`,
    ]);
  });
});

describe("a replay that is not created", () => {
  it("with a blob past the bound beside a small one is rejected, nothing asked of GitHub", async () => {
    // Both sides change each file, in lines apart: the merge makes new blobs, one too large.
    const big = (first: string, last: string) =>
      `${first}\n${"x".repeat(Bundle.BLOB_MAX)}\n${last}\n`;
    const small = (first: string, last: string) => `${first}\nmiddle\n${last}\n`;
    const base = commit({ big: big("1", "9"), small: small("1", "9") }, "", "base\n");
    const onto = commit({ big: big("1t", "9"), small: small("1t", "9") }, base, "trunk\n");
    const head = commit({ big: big("1", "9p"), small: small("1", "9p") }, base, "pr\n");
    g(["update-ref", "refs/heads/main", onto]);
    g(["update-ref", "refs/heads/pr", head]);
    const { asked, send } = counted(gh.send);
    const r = await run(specOf({ head, onto }), send).report;
    expect(r).toMatchObject({ _tag: "Rejected" });
    expect(r._tag === "Rejected" && r.reason).toContain(`over the ${Bundle.BLOB_MAX} limit`);
    expect(asked).toEqual([]);
  }, 60_000);

  it("that conflicts is reported a conflict, for the JobBox, nothing made", async () => {
    const h = github([[{ t: "the PR's t\n" }, "change t\n"]]);
    expect(await run(specOf(h)).report).toEqual({ _tag: "Conflict" });
    nothingMade();
  });

  it("with a message past its bound only by its trailing whitespace is rejected", async () => {
    // Trimmed, with its trailer, it would fit: its own bytes do not.
    const message = `${"x".repeat(65400)}${" ".repeat(150)}`;
    const h = github([[{ p: "p\n" }, message]]);
    const r = await run(specOf(h)).report;
    expect(r).toMatchObject({ _tag: "Rejected" });
    expect(r._tag === "Rejected" && r.reason).toContain(
      `has a message past ${Remote.MESSAGE_MAX} bytes`,
    );
    nothingMade();
  });

  it("with nothing left once rebased is rejected as the Rust's creation rejects it, nothing made", async () => {
    // The PR's one change is the trunk's.
    const h = github([[{ t: "t\n" }, "add t\n"]]);
    expect(await run(specOf(h)).report).toEqual({ _tag: "Rejected", reason: Create.NOTHING_LEFT });
    nothingMade();
  });

  it("past creation's bounds is rejected, saying why, before any request", async () => {
    const h = github([[{ p: "p\n" }, "add p\n"]]);
    const long = commit(
      { a: "a\n", p: "p\n" },
      h.base,
      "add p\n",
      `${"n".repeat(Create.AUTHOR_MAX)} <n@example.com>`,
    );
    g(["update-ref", "refs/heads/pr", long]);
    const r = await run(specOf({ head: long, onto: h.onto })).report;
    expect(r).toMatchObject({ _tag: "Rejected" });
    expect(r._tag === "Rejected" && r.reason).toContain(
      `an author past ${Create.AUTHOR_MAX} bytes`,
    );
    nothingMade();
  });

  it("that GitHub makes other than asked for is rejected, saying why", async () => {
    const h = github([[{ p: "p\n" }, "add p\n"]]);
    const other = fakeGitHub(join(s.dir, "other"), {
      answer: (kind, json) => (kind === "trees" ? { ...json, sha: "1".repeat(40) } : json),
    });
    // The same objects, answered wrong.
    plain(s.dir, [
      "--git-dir",
      other.gitDir,
      "fetch",
      "-q",
      gh.gitDir,
      "+refs/heads/*:refs/heads/*",
    ]);
    const r = await run(specOf(h), other.send).report;
    expect(r).toMatchObject({ _tag: "Rejected" });
    expect(r._tag === "Rejected" && r.reason).toContain(`came out as ${"1".repeat(40)} on GitHub`);
    expect(other.made.commits).toEqual([]);
  });

  /** GitHub answering the second commit's creation, every time, with `status` and `body`. */
  const refusing = (status: number, body: string) => {
    let commits = 0;
    return counted((async (url: string, init?: RequestInit) =>
      url.endsWith("/commits") && ++commits >= 2
        ? new Response(body, { status })
        : gh.send(url, init)) as unknown as typeof fetch);
  };
  const two = () =>
    github([
      [{ p: "p\n" }, "add p\n"],
      [{ p: "p\n", q: "q\n" }, "add q\n"],
    ]);
  /** Only objects were asked for: no ref of GitHub's names any of them. */
  const pointingNowhere = (h: ReturnType<typeof two>, asked: ReadonlyArray<string>) => {
    expect(new Set(asked.map((a) => a.split("/")[0]))).toEqual(new Set(["git"]));
    expect(g(["for-each-ref", "--format=%(refname) %(objectname)"]).split("\n").sort()).toEqual(
      [`refs/heads/main ${h.onto}`, `refs/heads/pr ${h.head}`].sort(),
    );
  };

  it("that GitHub refuses part-way as it would again is rejected with what it said", async () => {
    const h = two();
    const said = JSON.stringify({ message: "Validation Failed" });
    const { asked, send } = refusing(422, said);
    expect(await run(specOf(h), send).report).toEqual({
      _tag: "Rejected",
      reason: `POST /repos/o/r/git/commits: 422 ${said}`,
    });
    expect(gh.made.commits).toHaveLength(1);
    pointingNowhere(h, asked);
  });

  it("that GitHub fails part-way, for now, ends with no report, what it made pointing nowhere", async () => {
    const h = two();
    const { asked, send } = refusing(503, "{}");
    await expect(run(specOf(h), send).report).rejects.toBeInstanceOf(Remote.RemoteFailed);
    // Tried as often as a transient failure is.
    expect(asked.filter((a) => a === "git/commits")).toHaveLength(1 + Remote.ATTEMPTS);
    expect(gh.made.commits).toHaveLength(1);
    pointingNowhere(h, asked);
  });
});

describe("the program", () => {
  it("waits for GitHub by the phase's clock: none past its deadline", async () => {
    const h = github([[{ p: "p\n" }, "add p\n"]]);
    const spec = specOf(h);
    const send = (async (url: string, init?: RequestInit) => {
      if (url.startsWith("http://m/jobs/self"))
        return new Response(init?.method === "POST" ? "{}" : JSON.stringify(spec));
      return new Response("{}", { status: 503 });
    }) as unknown as typeof fetch;
    const clock: Remote.Clock = {
      now: () => 0,
      sleep: () => Promise.reject(new Error("waited")),
      deadline: 0,
    };
    const work = join(s.dir, "main-clock");
    mkdirSync(work);
    let said = "";
    expect(
      await Main.main(
        ["--remote", "http://m/jobs/self", "--work", work],
        { send, fetch: fetchHere, clock },
        (t) => (said += t),
      ),
    ).toBe(1);
    expect(said).toContain("no time is left to try again");
  });

  it("says fetched before it asks GitHub for anything, then reports the clean head, then done", async () => {
    const h = github([[{ p: "p\n" }, "add p\n"]]);
    const spec = specOf(h);
    const order: Array<string> = [];
    const send = (async (url: string, init?: RequestInit) => {
      if (url.startsWith("http://m/jobs/self")) {
        if (init?.method !== "POST") return new Response(JSON.stringify(spec));
        order.push(`${url.slice("http://m/jobs/self/".length)} ${init.body}`);
        return new Response("{}");
      }
      order.push(`github ${new URL(url).pathname.split("/").at(-1)}`);
      return gh.send(url, init);
    }) as unknown as typeof fetch;
    const work = join(s.dir, "main");
    mkdirSync(work);
    expect(
      await Main.main(["--remote", "http://m/jobs/self", "--work", work], {
        send,
        fetch: fetchHere,
      }),
    ).toBe(0);
    expect(order[0]).toBe("fetched ");
    expect(order.slice(1, -2).every((o) => o.startsWith("github "))).toBe(true);
    expect(order.slice(1, -2)).toContain("github commits");
    expect(order.at(-1)).toBe("done ");
    const reported = JSON.parse(order.at(-2)?.slice("files/result.json ".length) ?? "{}");
    expect(reported._tag).toBe("Clean");
    expect(g(["rev-parse", `${reported.created}^{tree}`])).toBe(
      tree({ a: "a\n", t: "t\n", p: "p\n" }),
    );
  });
});
