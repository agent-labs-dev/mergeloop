// A job's bundle, imported: a hostile one is refused at the first bound it passes, before any blob
// of it is read; where the Rust's import would take it, the test says so.
import { spawnSync } from "node:child_process";
import { readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_BUNDLE_BYTES } from "@mergeloop/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bundle, Git } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

const HEAVY = { timeout: 300_000 };

let s: ReturnType<typeof scratch>;
let work: string;
let repo: Git.Repo;
let bundle: string;

beforeEach(async () => {
  s = scratch();
  work = join(s.dir, "work");
  bundle = join(s.dir, "result.bundle");
  plain(s.dir, ["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "a"), "a\n");
  plain(work, ["add", "a"]);
  plain(work, ["commit", "-q", "-m", "trunk"]);
  repo = await Git.init(join(s.dir, "publisher.git"));
  // What the Publisher fetched before the bundle: the trunk.
  plain(work, ["push", "-q", repo.gitDir, "main:refs/heads/main"]);
});
afterEach(() => s.done());

/** A bundle of `rev` as `refs/heads/result`, on top of the trunk, as the job writes one. */
const bundleOf = (rev: string) => {
  plain(work, ["update-ref", "refs/heads/result", rev]);
  plain(work, ["bundle", "create", "-q", bundle, "refs/heads/result", "^main"]);
  return bundle;
};
/** A blob of `bytes` in the work repository. */
const blob = (bytes: Buffer | string) => plain(work, ["hash-object", "-w", "--stdin"], bytes);
/** A commit on the trunk whose tree is `entries`, each `mode type sha\tname`. */
const commitOf = (entries: ReadonlyArray<string>) => {
  const tree = plain(work, ["mktree"], `${entries.join("\n")}\n`);
  return plain(work, ["commit-tree", tree, "-p", "main", "-m", "result"]);
};

describe("a bundle the Publisher takes", () => {
  it("is imported as the commit it holds", async () => {
    const sha = commitOf([`100644 blob ${blob("b\n")}\tb`]);
    expect(await Bundle.importBundle(repo, bundleOf(sha), 7)).toBe(sha);
    expect(await Git.text(repo, ["rev-parse", Bundle.resultRef(7)])).toBe(sha);
  });
});

describe("a bundle the Publisher refuses", HEAVY, () => {
  it("is over the bundle limit, refused before git reads it", async () => {
    writeFileSync(bundle, "not a bundle");
    truncateSync(bundle, MAX_BUNDLE_BYTES + 1);
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused(
        `the job's result is ${MAX_BUNDLE_BYTES + 1} bytes, over the ${MAX_BUNDLE_BYTES} limit`,
      ),
    );
  });

  it("lacks a commit it builds on", async () => {
    const sha = commitOf([`100644 blob ${blob("b\n")}\tb`]);
    plain(work, ["update-ref", "refs/heads/result", sha]);
    // Built on nothing the Publisher has.
    plain(work, ["commit", "-q", "--allow-empty", "-m", "later"]);
    const later = plain(work, ["rev-parse", "HEAD"]);
    const on = plain(work, ["commit-tree", `${later}^{tree}`, "-p", later, "-m", "on"]);
    plain(work, ["update-ref", "refs/heads/result", on]);
    plain(work, ["bundle", "create", "-q", bundle, "refs/heads/result", `^${later}`]);
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toBeInstanceOf(Git.GitFailed);
  });

  it("holds a tree fsck refuses, which the Rust's import, with no fsck, takes", async () => {
    // A tree entry of mode 100664, which git never writes.
    const b = blob("b\n");
    const raw = Buffer.concat([Buffer.from("100664 b\0"), Buffer.from(b, "hex")]);
    const tree = plain(work, ["hash-object", "-t", "tree", "--literally", "-w", "--stdin"], raw);
    const sha = plain(work, ["commit-tree", tree, "-p", "main", "-m", "result"]);
    bundleOf(sha);
    // As the Rust imports it: a plain fetch takes it.
    const rust = join(s.dir, "rust.git");
    plain(s.dir, ["init", "-q", "--bare", rust]);
    plain(work, ["push", "-q", rust, "main:refs/heads/main"]);
    plain(rust, ["fetch", "-q", "--no-tags", bundle, "+refs/heads/result:refs/x"]);
    const imported = Bundle.importBundle(repo, bundle, 1);
    await expect(imported).rejects.toThrow(/badFilemode/);
  });

  it("names a tag rather than a commit", async () => {
    const sha = commitOf([`100644 blob ${blob("b\n")}\tb`]);
    plain(work, ["tag", "-a", "-m", "t", "t", sha]);
    const tag = plain(work, ["rev-parse", "refs/tags/t"]);
    // Git writes no tag to a branch: the bundle's header is written by hand, as a hostile one is.
    plain(work, ["bundle", "create", "-q", bundle, "refs/tags/t", "^main"]);
    const bytes = readFileSync(bundle);
    const header = Buffer.from(`${tag} refs/tags/t\n`);
    const at = bytes.indexOf(header);
    expect(at).toBeGreaterThan(0);
    writeFileSync(
      bundle,
      Buffer.concat([
        bytes.subarray(0, at),
        Buffer.from(`${tag} refs/heads/result\n`),
        bytes.subarray(at + header.length),
      ]),
    );
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused("the job's result is not a commit"),
    );
  });

  it(`brings more than ${Bundle.OBJECTS_MAX} new objects`, async () => {
    // As many blobs as leave the tree and the commit one past the bound.
    const n = Bundle.OBJECTS_MAX - 1;
    const lines = [
      "commit refs/heads/many",
      "committer T <t@example.com> 1767225600 +0000",
      "data 1",
      "m",
      "from refs/heads/main",
    ];
    for (let i = 0; i < n; i++) {
      const body = String(i);
      lines.push(`M 100644 inline f${i}`, `data ${body.length}`, body);
    }
    lines.push("");
    const r = spawnSync("git", ["fast-import", "--quiet"], {
      cwd: work,
      input: lines.join("\n"),
      env: {
        PATH: process.env.PATH ?? "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
    expect(r.status, r.stderr.toString()).toBe(0);
    bundleOf(plain(work, ["rev-parse", "refs/heads/many"]));
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused(`the job's result brings more than ${Bundle.OBJECTS_MAX} new objects`),
    );
  });

  it(`holds a blob over ${Bundle.BLOB_MAX} bytes`, async () => {
    const big = blob(Buffer.alloc(Bundle.BLOB_MAX + 1));
    bundleOf(commitOf([`100644 blob ${big}\tbig`]));
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused(
        `the job's result holds a blob of ${Bundle.BLOB_MAX + 1} bytes, over the ${Bundle.BLOB_MAX} limit`,
      ),
    );
  });

  it(`brings blobs of more than ${Bundle.TOTAL_MAX} bytes in all, in a bundle of a few kilobytes`, async () => {
    // 51 blobs of 10 MiB each, each zeros but for its last bytes: deltas of each other.
    const entries: Array<string> = [];
    for (let i = 0; i < 51; i++) {
      const b = Buffer.alloc(10 * 1024 * 1024);
      b.write(String(i), b.length - 8);
      entries.push(`100644 blob ${blob(b)}\tz${i}`);
    }
    bundleOf(commitOf(entries));
    expect(statSync(bundle).size).toBeLessThan(64 * 1024);
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused(`the job's result's new objects come to over ${Bundle.TOTAL_MAX} bytes`),
    );
  });
});
