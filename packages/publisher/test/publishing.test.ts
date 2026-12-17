// The publishing phase as the mailbox drives it: the spec in, the refs fetched and `fetched` said
// before any of the bundle is read, the bundle's parts checked, imported, checked, created on
// GitHub, and the report out; a result the checks refuse is reported, and anything else that
// fails ends the phase with no report.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Publisher } from "@mergeloop/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Mailbox, Publishing, Remote } from "../src/index.ts";
import { fakeGitHub } from "./fakeGitHub.ts";
import { plain, scratch } from "./support.ts";

const REMOTE = "http://job.mergeloop.internal/jobs/self";

let s: ReturnType<typeof scratch>;
let gh: ReturnType<typeof fakeGitHub>;
beforeEach(() => {
  s = scratch();
  gh = fakeGitHub(s.dir);
});
afterEach(() => s.done());

const at = (gitDir: string) => (args: ReadonlyArray<string>, input?: string) =>
  plain(s.dir, ["--git-dir", gitDir, ...args], input);
const build = (g: ReturnType<typeof at>) => ({
  blob: (text: string) => g(["hash-object", "-w", "--stdin"], text),
  tree: (...entries: ReadonlyArray<string>) => g(["mktree"], entries.map((e) => `${e}\n`).join("")),
  commit: (t: string, message: string, ...parents: ReadonlyArray<string>) =>
    g(["commit-tree", t, ...parents.flatMap((p) => ["-p", p]), "-m", message]),
});

/** GitHub's repository: the base branch moved past the PR's one commit. */
const github = () => {
  const g = build(at(gh.gitDir));
  const A = g.blob("a");
  const base = g.commit(g.tree(`100644 blob ${A}\ta`), "base");
  const P = g.blob("p");
  const head = g.commit(g.tree(`100644 blob ${A}\ta`, `100644 blob ${P}\tp`), "add p", base);
  const A2 = g.blob("a2");
  const onto = g.commit(g.tree(`100644 blob ${A2}\ta`), "moved", base);
  at(gh.gitDir)(["update-ref", "refs/heads/main", onto]);
  at(gh.gitDir)(["update-ref", "refs/heads/pr", head]);
  return { A2, P, head, onto };
};

/** The job's result, as its program bundles it: `refs/heads/result`, past the commits it built on. */
const bundled = (
  tree: (g: ReturnType<typeof build>) => string,
  parent: string,
  exclude: ReadonlyArray<string>,
) => {
  const job = join(s.dir, "job.git");
  plain(s.dir, ["clone", "-q", "--bare", gh.gitDir, job]);
  const g = build(at(job));
  const result = g.commit(tree(g), "add p", parent);
  at(job)(["update-ref", "refs/heads/result", result]);
  const path = join(s.dir, "job.bundle");
  at(job)(["bundle", "create", "-q", path, "refs/heads/result", ...exclude.map((e) => `^${e}`)]);
  const bytes = readFileSync(path);
  // Two parts, as the mailbox would have them.
  const half = Math.floor(bytes.length / 2);
  return { result, parts: [bytes.subarray(0, half), bytes.subarray(half)] };
};

const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A mailbox and artifacts' host: the spec served, the parts, and what the Publisher posted, in order. */
const mailboxFor = (spec: Publisher.PublisherSpec, parts: ReadonlyArray<Uint8Array>) => {
  const said: Array<string> = [];
  let report: unknown;
  const send = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    said.push(`${method} ${url.replace(REMOTE, "").replace(Mailbox.ARTIFACTS, "part")}`);
    if (url === `${REMOTE}/spec`) return new Response(JSON.stringify(spec));
    if (url.startsWith(`${Mailbox.ARTIFACTS}/`)) {
      const part = parts[Number(url.split("/").at(-1))];
      return part === undefined ? new Response("", { status: 404 }) : new Response(part);
    }
    if (url === `${REMOTE}/files/result.json`) report = JSON.parse(String(init?.body));
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  return { mailbox: Mailbox.mailbox(REMOTE, send), said, report: () => report };
};

/** The fetch, here from the fake GitHub's repository, as git fetches each ref into itself. */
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

const world = (box: ReturnType<typeof mailboxFor>) => {
  const work = join(s.dir, "work");
  mkdirSync(work);
  return { mailbox: box.mailbox, remote: Remote.remote("o/r", gh.send), work, fetch: fetchHere };
};

const rebaseSpec = (
  h: ReturnType<typeof github>,
  parts: ReadonlyArray<Uint8Array>,
): Publisher.PublishingSpec => ({
  phase: "publishing",
  repo: "o/r",
  pr: 7,
  task: "rebase",
  head: h.head,
  onto: h.onto,
  upstream: null,
  update: "rebase",
  fetch: [
    { ref: "refs/heads/main", sha: h.onto },
    { ref: "refs/heads/pr", sha: h.head },
  ],
  parts: parts.map(hash),
});

describe("a publishing phase", () => {
  it("fetches and says so before reading the bundle, then creates the rebase on GitHub and reports its head", async () => {
    const h = github();
    const { parts } = bundled(
      (g) => g.tree(`100644 blob ${h.A2}\ta`, `100644 blob ${h.P}\tp`),
      h.onto,
      [h.onto, h.head],
    );
    const spec = rebaseSpec(h, parts);
    const box = mailboxFor(spec, parts);
    const report = await Publishing.publish(world(box), spec);
    expect(report._tag).toBe("Created");
    const created = (report as { created: string }).created;
    expect(box.report()).toEqual(report);
    expect(box.said).toEqual([
      "POST /fetched",
      "GET part/0",
      "GET part/1",
      "POST /files/result.json",
      "POST /done",
    ]);
    expect(at(gh.gitDir)(["rev-list", "--parents", "-n1", created]).split(" ").slice(1)).toEqual([
      h.onto,
    ]);
    expect(gh.made.commits.map((c) => c.message)).toEqual([
      "add p\n\nCo-authored-by: Test <test@example.com>\n",
    ]);
  });

  it("creates a fix as one commit on the PR's head", async () => {
    const h = github();
    const g = build(at(gh.gitDir));
    const { parts } = bundled(
      (j) =>
        j.tree(
          `100644 blob ${g.blob("a")}\ta`,
          `100644 blob ${h.P}\tp`,
          `100644 blob ${j.blob("fixed")}\tfix`,
        ),
      h.head,
      [h.head],
    );
    const spec: Publisher.PublishingSpec = {
      ...rebaseSpec(h, parts),
      task: "fix",
      onto: null,
      update: null,
      fetch: [{ ref: "refs/heads/pr", sha: h.head }],
    };
    const report = await Publishing.publish(world(mailboxFor(spec, parts)), spec);
    const created = (report as { created: string }).created;
    expect(at(gh.gitDir)(["rev-list", "--parents", "-n1", created]).split(" ").slice(1)).toEqual([
      h.head,
    ]);
  });

  it("reports a result the checks refuse, creating nothing", async () => {
    const h = github();
    // The rebase changes `a`, which the PR does not.
    const { parts } = bundled(
      (g) => g.tree(`100644 blob ${g.blob("not the PR's")}\ta`, `100644 blob ${h.P}\tp`),
      h.onto,
      [h.onto, h.head],
    );
    const spec = rebaseSpec(h, parts);
    const box = mailboxFor(spec, parts);
    const report = await Publishing.publish(world(box), spec);
    expect(report).toEqual({
      _tag: "Rejected",
      reason: expect.stringContaining("changed files outside the PR: a"),
    });
    expect(box.said.slice(-2)).toEqual(["POST /files/result.json", "POST /done"]);
    expect(gh.made).toEqual({ blobs: [], trees: [], commits: [] });
  });

  it("ends with no report on a part that is not the one the job committed", async () => {
    const h = github();
    const { parts } = bundled(
      (g) => g.tree(`100644 blob ${h.A2}\ta`, `100644 blob ${h.P}\tp`),
      h.onto,
      [h.onto, h.head],
    );
    const spec = { ...rebaseSpec(h, parts), parts: [hash(parts[0] as Uint8Array), "e".repeat(64)] };
    const box = mailboxFor(spec, parts);
    await expect(Publishing.publish(world(box), spec)).rejects.toThrow(
      "part 1 is not the one the job committed",
    );
    expect(box.said).not.toContain("POST /files/result.json");
    expect(box.said).not.toContain("POST /done");
  });

  it("ends before saying fetched when a ref is not at the commit the spec names", async () => {
    const h = github();
    const { parts } = bundled((g) => g.tree(`100644 blob ${h.A2}\ta`), h.onto, [h.onto]);
    const spec = rebaseSpec({ ...h, head: h.onto }, parts);
    const box = mailboxFor(spec, parts);
    await expect(Publishing.publish(world(box), spec)).rejects.toThrow(
      "refs/heads/pr was fetched at",
    );
    expect(box.said).toEqual([]);
  });
});
