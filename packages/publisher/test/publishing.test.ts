// The publishing phase as the mailbox drives it: the spec in, the refs fetched and `fetched` said
// before any of the bundle is read, the bundle's parts checked, imported, checked, created on
// GitHub, and the report out; a result the checks refuse is reported, and anything else that
// fails ends the phase with no report.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Publisher, Publisher as PublisherProtocol } from "@mergeloop/protocol";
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
  parent: string | ReadonlyArray<string>,
  exclude: ReadonlyArray<string>,
  o: { readonly message?: string; readonly ref?: string } = {},
) => {
  const job = join(s.dir, "job.git");
  plain(s.dir, ["clone", "-q", "--bare", gh.gitDir, job]);
  const g = build(at(job));
  const parents = typeof parent === "string" ? [parent] : parent;
  const result = g.commit(tree(g), o.message ?? "add p", ...parents);
  const ref = o.ref ?? "refs/heads/result";
  at(job)(["update-ref", ref, result]);
  const path = join(s.dir, "job.bundle");
  at(job)(["bundle", "create", "-q", path, ref, ...exclude.map((e) => `^${e}`)]);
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
  baseSha: null,
  update: "rebase",
  refs: { head: "refs/heads/pr", onto: "refs/heads/main", upstream: null },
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
      refs: { head: "refs/heads/pr", onto: null, upstream: null },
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

  it("ends before saying fetched when a stack layer's upstream moved, every ref pinned exactly", async () => {
    const h = github();
    const { parts } = bundled((g) => g.tree(`100644 blob ${h.A2}\ta`), h.onto, [h.onto]);
    // The layer below's branch, since moved on from the head the request named for it.
    at(gh.gitDir)(["update-ref", "refs/heads/lower", h.onto]);
    const spec: Publisher.PublishingSpec = {
      ...rebaseSpec(h, parts),
      upstream: h.head,
      baseSha: h.head,
      refs: { head: "refs/heads/pr", onto: "refs/heads/main", upstream: "refs/heads/lower" },
    };
    const box = mailboxFor(spec, parts);
    const failed = Publishing.publish(world(box), spec);
    await expect(failed).rejects.toBeInstanceOf(Publishing.Moved);
    await expect(failed).rejects.toThrow(
      `refs/heads/lower was fetched at ${h.onto}, not ${h.head}`,
    );
    expect(box.said).toEqual([]);
    // A ref at an annotated tag of the commit is not at the commit.
    const tag = at(gh.gitDir)(
      ["mktag"],
      `object ${h.head}\ntype commit\ntag t\ntagger T <t@example.com> 1700000000 +0000\n\nt\n`,
    );
    at(gh.gitDir)(["update-ref", "refs/tags/t", tag]);
    const tagged = { ...spec, refs: { ...spec.refs, upstream: "refs/tags/t" } };
    const again = mailboxFor(tagged, parts);
    const work = join(s.dir, "work-tag");
    mkdirSync(work);
    const tagWorld = {
      mailbox: again.mailbox,
      remote: Remote.remote("o/r", gh.send),
      work,
      fetch: fetchHere,
    };
    await expect(Publishing.publish(tagWorld, tagged)).rejects.toBeInstanceOf(Publishing.Moved);
    expect(again.said).toEqual([]);
  });

  it("creates a merge where the job merged and may, on the head and the base", async () => {
    const h = github();
    const { parts } = bundled(
      (g) => g.tree(`100644 blob ${h.A2}\ta`, `100644 blob ${h.P}\tp`),
      [h.head, h.onto],
      [h.onto, h.head],
      { message: "Merge main" },
    );
    const spec = { ...rebaseSpec(h, parts), update: "either" as const };
    const report = await Publishing.publish(world(mailboxFor(spec, parts)), spec);
    const created = (report as { created: string }).created;
    expect(at(gh.gitDir)(["rev-list", "--parents", "-n1", created]).split(" ").slice(1)).toEqual([
      h.head,
      h.onto,
    ]);
    expect(gh.made.commits.map((c) => c.message)).toEqual(["Merge main"]);
  });

  it("reports a bundle its bounds refuse, creating nothing", async () => {
    const h = github();
    const { parts } = bundled((g) => g.tree(`100644 blob ${h.A2}\ta`), h.onto, [h.onto], {
      ref: "refs/heads/other",
    });
    const spec = rebaseSpec(h, parts);
    const report = await Publishing.publish(world(mailboxFor(spec, parts)), spec);
    expect(report).toEqual({
      _tag: "Rejected",
      reason: expect.stringContaining("names a ref other than refs/heads/result"),
    });
    expect(gh.made).toEqual({ blobs: [], trees: [], commits: [] });
  });

  it("reports an object GitHub makes other than the one asked for: never transient", async () => {
    const h = github();
    const { parts } = bundled(
      (g) => g.tree(`100644 blob ${h.A2}\ta`, `100644 blob ${h.P}\tp`),
      h.onto,
      [h.onto, h.head],
    );
    const spec = rebaseSpec(h, parts);
    const box = mailboxFor(spec, parts);
    const wrong = (async (url: string, init: RequestInit) => {
      const res = await gh.send(url, init);
      if (!url.endsWith("/git/trees")) return res;
      const json = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...json, sha: "f".repeat(40) }), { status: 201 });
    }) as unknown as typeof fetch;
    const report = await Publishing.publish(
      { ...world(box), remote: Remote.remote("o/r", wrong) },
      spec,
    );
    expect(report).toEqual({ _tag: "Rejected", reason: expect.stringContaining("came out as") });
    expect(box.said.slice(-2)).toEqual(["POST /files/result.json", "POST /done"]);
  });

  it("reports a request GitHub refuses as it would again, as the preparing run does", async () => {
    const h = github();
    const { parts } = bundled(
      (g) => g.tree(`100644 blob ${h.A2}\ta`, `100644 blob ${h.P}\tp`),
      h.onto,
      [h.onto, h.head],
    );
    const spec = rebaseSpec(h, parts);
    const box = mailboxFor(spec, parts);
    const said = JSON.stringify({ message: "Validation Failed" });
    const refusing = (async (url: string, init: RequestInit) =>
      url.endsWith("/git/commits")
        ? new Response(said, { status: 422 })
        : gh.send(url, init)) as unknown as typeof fetch;
    const report = await Publishing.publish(
      { ...world(box), remote: Remote.remote("o/r", refusing) },
      spec,
    );
    expect(report).toEqual({
      _tag: "Rejected",
      reason: `POST /repos/o/r/git/commits: 422 ${said}`,
    });
    expect(box.said.slice(-2)).toEqual(["POST /files/result.json", "POST /done"]);
  });

  it("reports a refusal naming many long paths within the report's bound, decodably", async () => {
    const h = github();
    const long = (i: number) => `${"d".repeat(200)}/${"e".repeat(200)}/${i}`;
    const { parts } = bundled(
      (g) => {
        const b = g.blob("x");
        const dir = g.tree(...Array.from({ length: 40 }, (_, i) => `100644 blob ${b}\t${i}`));
        const e = g.tree(`040000 tree ${dir}\t${"e".repeat(200)}`);
        return g.tree(
          `100644 blob ${h.A2}\ta`,
          `100644 blob ${h.P}\tp`,
          `040000 tree ${e}\t${"d".repeat(200)}`,
        );
      },
      h.onto,
      [h.onto, h.head],
    );
    const spec = rebaseSpec(h, parts);
    const box = mailboxFor(spec, parts);
    const report = await Publishing.publish(world(box), spec);
    expect(report._tag).toBe("Rejected");
    const reason = (report as { reason: string }).reason;
    expect(reason).toContain(long(0));
    expect(reason).toContain(`and ${40 - 10} more`);
    expect(new TextEncoder().encode(reason).length).toBeLessThanOrEqual(
      PublisherProtocol.REASON_MAX,
    );
    expect(PublisherProtocol.decodePublishReport(JSON.stringify(box.report()))._tag).toBe(
      "Decoded",
    );
  });

  it("fetches with git's own bounds: no tags, a minimum speed, each ref into itself", () => {
    expect(
      Publishing.fetchArgs("https://github.com/o/r.git", ["refs/heads/a", "refs/pull/7/head"]),
    ).toEqual([
      "-c",
      "http.lowSpeedLimit=1000",
      "-c",
      "http.lowSpeedTime=60",
      "fetch",
      "-q",
      "--no-tags",
      "--no-write-fetch-head",
      "https://github.com/o/r.git",
      "+refs/heads/a:refs/heads/a",
      "+refs/pull/7/head:refs/pull/7/head",
    ]);
  });
});
