// A job's bundle, imported: a hostile one is refused at the first bound it passes, before any blob
// of it is read; where the Rust's import would take it, the test says so.
import { createHash } from "node:crypto";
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
const blob = (bytes: Buffer | string) => {
  // A large blob goes through a file: a pipe of tens of MiB into git can stall.
  if (bytes.length < 1024 * 1024) return plain(work, ["hash-object", "-w", "--stdin"], bytes);
  const file = join(s.dir, "blob");
  writeFileSync(file, bytes);
  return plain(work, ["hash-object", "-w", file]);
};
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

describe("a bundle the Publisher takes, whose result it already has", () => {
  it("is imported as that commit, as the Rust's import takes it", async () => {
    // The trunk moved on, and the result is the trunk itself: every commit of the PR already in it.
    const base = plain(work, ["rev-parse", "main"]);
    writeFileSync(join(work, "c"), "c\n");
    plain(work, ["add", "c"]);
    plain(work, ["commit", "-q", "-m", "trunk"]);
    const trunk = plain(work, ["rev-parse", "HEAD"]);
    plain(work, ["push", "-q", repo.gitDir, "main:refs/heads/main"]);
    plain(work, ["update-ref", "refs/heads/result", trunk]);
    plain(work, ["bundle", "create", "-q", bundle, "refs/heads/result", `^${base}`]);
    expect(await Bundle.importBundle(repo, bundle, 1)).toBe(trunk);
  });

  it("is imported though its pack holds no object at all", async () => {
    const head = plain(work, ["rev-parse", "main"]);
    // Git writes no empty bundle: this one is written by hand, its pack empty.
    const pack = Buffer.alloc(12);
    pack.write("PACK", 0);
    pack.writeUInt32BE(2, 4);
    pack.writeUInt32BE(0, 8);
    const body = Buffer.concat([pack, createHash("sha1").update(pack).digest()]);
    writeFileSync(
      bundle,
      Buffer.concat([Buffer.from(`# v2 git bundle\n${head} refs/heads/result\n\n`), body]),
    );
    expect(await Bundle.importBundle(repo, bundle, 2)).toBe(head);
  });
});

describe("a bundle the Publisher refuses", HEAVY, () => {
  it("is over the bundle limit, refused before git reads it", async () => {
    const head = plain(work, ["rev-parse", "main"]);
    writeFileSync(bundle, `# v2 git bundle\n${head} refs/heads/result\n\nPACK`);
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused("the job's result holds no pack"),
    );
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
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toMatchObject({
      command: expect.stringContaining("git bundle verify"),
    });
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

  it(`declares more than ${Bundle.OBJECTS_MAX} objects in its pack, refused before git reads it`, async () => {
    bundleOf(commitOf([`100644 blob ${blob("b\n")}\tb`]));
    const bytes = readFileSync(bundle);
    const at = bytes.indexOf("PACK");
    bytes.writeUInt32BE(Bundle.OBJECTS_MAX + 1, at + 8);
    writeFileSync(bundle, bytes);
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused(
        `the job's result's pack holds ${Bundle.OBJECTS_MAX + 1} objects, over the ${Bundle.OBJECTS_MAX} limit`,
      ),
    );
  });

  it("names a second ref, whatever it holds", async () => {
    const ok = commitOf([`100644 blob ${blob("b\n")}\tb`]);
    plain(work, ["update-ref", "refs/heads/result", ok]);
    plain(work, ["update-ref", "refs/heads/other", commitOf([`100644 blob ${blob("c\n")}\tc`])]);
    plain(work, [
      "bundle",
      "create",
      "-q",
      bundle,
      "refs/heads/result",
      "refs/heads/other",
      "^main",
    ]);
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused("the job's result names a ref other than refs/heads/result, or none"),
    );
  });

  it(`holds, where no ref reaches it, a blob over ${Bundle.BLOB_MAX} bytes`, async () => {
    const ok = commitOf([`100644 blob ${blob("b\n")}\tb`]);
    const big = blob(Buffer.alloc(Bundle.BLOB_MAX + 1));
    const hidden = commitOf([`100644 blob ${big}\tbig`]);
    plain(work, ["update-ref", "refs/heads/result", ok]);
    plain(work, ["update-ref", "refs/heads/hidden", hidden]);
    plain(work, [
      "bundle",
      "create",
      "-q",
      bundle,
      "refs/heads/result",
      "refs/heads/hidden",
      "^main",
    ]);
    // The second ref struck from the header: its objects stay in the pack, named by no ref.
    const bytes = readFileSync(bundle);
    const line = Buffer.from(`${hidden} refs/heads/hidden\n`);
    const at = bytes.indexOf(line);
    writeFileSync(bundle, Buffer.concat([bytes.subarray(0, at), bytes.subarray(at + line.length)]));
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused(
        `the job's result holds a blob of ${Bundle.BLOB_MAX + 1} bytes, over the ${Bundle.BLOB_MAX} limit`,
      ),
    );
  });

  it("is a second import into one repository, after a first that was refused", async () => {
    const big = blob(Buffer.alloc(Bundle.BLOB_MAX + 1));
    bundleOf(commitOf([`100644 blob ${big}\tbig`]));
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(/over the .* limit/);
    // The refused import's pack and ref stay: a second import would bound nothing of its own.
    bundleOf(commitOf([`100644 blob ${blob("small\n")}\tsmall`]));
    await expect(Bundle.importBundle(repo, bundle, 2)).rejects.toThrow(
      new Bundle.Refused("the repository has had an import already"),
    );
  });

  it("has a header that ends past its bound, refused though it ends", async () => {
    const head = plain(work, ["rev-parse", "main"]);
    // A prerequisite line long enough to end the header just past the bound.
    // 64 KiB, written out: the bound as stated, whatever the constant says.
    const filler = "x".repeat(64 * 1024);
    writeFileSync(
      bundle,
      `# v2 git bundle\n-${head} ${filler}\n${head} refs/heads/result\n\nPACK\0\0\0\x02\0\0\0\0`,
    );
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused("the job's result has no bundle header within 65536 bytes"),
    );
  });

  it("has no header end within its bound, refused before git reads a byte of it", async () => {
    writeFileSync(bundle, "# v2 git bundle\n");
    truncateSync(bundle, 2 * 1024 * 1024);
    const start = performance.now();
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused(`the job's result has no bundle header within ${Bundle.HEADER_MAX} bytes`),
    );
    const head = plain(work, ["rev-parse", "main"]);
    writeFileSync(bundle, `# v2 git bundle\n${head} refs/heads/result\n\nPACK`);
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused("the job's result holds no pack"),
    );
    writeFileSync(bundle, "not a bundle");
    truncateSync(bundle, 2 * 1024 * 1024);
    await expect(Bundle.importBundle(repo, bundle, 1)).rejects.toThrow(
      new Bundle.Refused("the job's result is not a v2 git bundle"),
    );
    expect(performance.now() - start).toBeLessThan(200);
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
