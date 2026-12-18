// The blobs a result needs, uploaded: which ones (as the Rust's `create_commits` picks them), each
// id GitHub answers checked against the one here, and at most so many uploads and bytes in flight.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Budget } from "@mergeloop/job";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Bundle, Git, Trees, Upload } from "../src/index.ts";
import type { Remote } from "../src/remote.ts";
import { plain, scratch } from "./support.ts";

let s: ReturnType<typeof scratch>;
let repo: Git.Repo;
beforeEach(async () => {
  s = scratch();
  repo = await Git.init(join(s.dir, "r.git"));
});
afterEach(() => s.done());

const git = (args: ReadonlyArray<string>, input?: string) =>
  plain(s.dir, ["--git-dir", repo.gitDir, ...args], input);
const blob = (text: string) => git(["hash-object", "-w", "--stdin"], text);
/** A tree of `entries`, each `mode type sha\tname`. */
const tree = (...entries: ReadonlyArray<string>) =>
  git(["mktree"], entries.map((e) => `${e}\n`).join(""));
const commit = (t: string, ...parents: ReadonlyArray<string>) =>
  git(["commit-tree", t, ...parents.flatMap((p) => ["-p", p]), "-m", "m"]);

/** The id git gives a blob of `bytes`. */
const blobId = (bytes: Uint8Array) =>
  createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/**
 * The bytes of blobs held, from their read until GitHub answers for them (`answered`): the most
 * at once, which the bound is on, not only what is in flight to GitHub.
 */
const holding = () => {
  let held = 0;
  let most = 0;
  const original = Trees.Objects.prototype.read;
  const spy = vi.spyOn(Trees.Objects.prototype, "read").mockImplementation(async function (
    this: Trees.Objects,
    oid,
    budget,
  ) {
    const o = await original.call(this, oid, budget);
    if (o.type === "blob") {
      held += o.data.length;
      most = Math.max(most, held);
    }
    return o;
  });
  return {
    answered: (n: number) => {
      held -= n;
    },
    most: () => most,
    restore: () => spy.mockRestore(),
  };
};

/** A GitHub that makes each blob it is sent, answering its id (or `answer`'s), after `ms`. */
const fake = (
  o: { ms?: number; answer?: (id: string) => string; held?: ReturnType<typeof holding> } = {},
) => {
  const sent: Array<string> = [];
  let now = 0;
  let most = 0;
  let bytes = 0;
  let mostBytes = 0;
  const remote: Pick<Remote, "createBlob"> = {
    createBlob: async (content) => {
      const id = blobId(content);
      sent.push(id);
      now += 1;
      bytes += content.length;
      most = Math.max(most, now);
      mostBytes = Math.max(mostBytes, bytes);
      await new Promise((done) => setTimeout(done, o.ms ?? 1));
      now -= 1;
      bytes -= content.length;
      o.held?.answered(content.length);
      return o.answer?.(id) ?? id;
    },
  };
  return { remote, sent, most: () => most, mostBytes: () => mostBytes };
};

/** Each change `to` makes of `from`. */
const changes = async (from: string, to: string) => {
  const objects = new Trees.Objects(repo);
  const out: Array<Trees.Change> = [];
  try {
    const budget = Budget.of("walk", { bytes: 1 << 20, entries: 1000, ms: 60_000 });
    await Trees.diff(objects, from, to, budget, (c) => out.push(c));
  } finally {
    await objects.close();
  }
  return out;
};

describe("which blobs", () => {
  it("uploads those the result adds, skipping the PR's own, a submodule's and a deleted path's, as the Rust", async () => {
    const a = blob("a");
    const base = commit(tree(`100644 blob ${a}\ta`, `100644 blob ${a}\tgone`));
    const own = blob("the PR's own file");
    const head = commit(tree(`100644 blob ${a}\ta`, `100644 blob ${own}\tp`), base);
    const a2 = blob("a, on the base branch");
    const onto = commit(tree(`100644 blob ${a2}\ta`, `100644 blob ${a}\tgone`), base);
    const resolved = blob("a resolution");
    const sub = commit(tree());
    const result = commit(
      tree(
        `100644 blob ${a2}\ta`,
        `100644 blob ${own}\tp`,
        `100644 blob ${resolved}\tr`,
        `160000 commit ${sub}\tsub`,
        // A blob of the base branch at a new path: sent, as the Rust sends it; GitHub has it.
        `100644 blob ${a2}\tcopy`,
      ),
      onto,
    );
    const found = await changes(onto, result);
    expect(found.map((c) => c.path).sort()).toEqual(["copy", "gone", "p", "r", "sub"]);
    const missing = await Upload.missing(repo, Upload.blobsOf(found), onto, head);
    expect(missing.sort()).toEqual([a2, resolved].sort());
    const gh = fake();
    await Upload.upload(repo, gh.remote, missing);
    expect(gh.sent.sort()).toEqual([a2, resolved].sort());
  });

  it("uploads nothing for a result that adds no blob", async () => {
    const a = blob("a");
    const base = commit(tree(`100644 blob ${a}\ta`));
    const result = commit(tree(), base);
    const missing = await Upload.missing(
      repo,
      Upload.blobsOf(await changes(base, result)),
      base,
      base,
    );
    expect(missing).toEqual([]);
    const gh = fake();
    await Upload.upload(repo, gh.remote, missing);
    expect(gh.sent).toEqual([]);
  });

  it("stops listing the PR's own objects past its bound", async () => {
    expect(Upload.KNOWN_MAX).toBe(1_000_000);
    const a = blob("a");
    const base = commit(tree(`100644 blob ${a}\ta`));
    const own = ["one", "two", "three"].map(blob);
    const head = commit(tree(...own.map((b, i) => `100644 blob ${b}\t${i}`)), base);
    const result = commit(tree(`100644 blob ${blob("new")}\tn`), base);
    const found = await changes(base, result);
    // The PR's commit, its tree and three blobs: five objects.
    await expect(Upload.missing(repo, Upload.blobsOf(found), base, head, 4)).rejects.toThrow(
      new Bundle.Refused("more than 4 objects in the PR's commits"),
    );
    expect(await Upload.missing(repo, Upload.blobsOf(found), base, head, 5)).toHaveLength(1);
  });
});

describe("each upload", () => {
  it("stops at a blob GitHub makes under another id, and starts none after", async () => {
    const ids = ["one", "two", "three"].map(blob);
    const gh = fake({ answer: () => "f".repeat(40) });
    const failed = Upload.upload(repo, gh.remote, ids, { uploads: 1, bytes: 1 << 20 });
    await expect(failed).rejects.toThrow(Upload.Mismatch);
    await expect(failed).rejects.toThrow(`GitHub made the blob ${ids[0]} as ${"f".repeat(40)}`);
    expect(gh.sent).toEqual([ids[0]]);
  });

  it("refuses a blob past the bundle's bound before any is sent, a small one beside it", async () => {
    const file = join(s.dir, "big");
    writeFileSync(file, Buffer.alloc(Bundle.BLOB_MAX + 1, 1));
    const big = git(["hash-object", "-w", file]);
    const gh = fake();
    await expect(Upload.upload(repo, gh.remote, [blob("small"), big])).rejects.toThrow(
      new Bundle.Refused(
        `the result holds the blob ${big} of ${Bundle.BLOB_MAX + 1} bytes, over the ${Bundle.BLOB_MAX} limit`,
      ),
    );
    expect(gh.sent).toEqual([]);
  });
});

describe("how many", () => {
  it("are refused past the bound before any is sent", async () => {
    const ids = ["one", "two"].map(blob);
    const gh = fake();
    await expect(
      Upload.upload(repo, gh.remote, ids, { uploads: 8, bytes: 1 << 20, blobs: 1 }),
    ).rejects.toThrow(new Bundle.Refused("the result has 2 blobs to upload, over the 1 limit"));
    expect(gh.sent).toEqual([]);
    await Upload.upload(repo, gh.remote, ids, { uploads: 8, bytes: 1 << 20, blobs: 2 });
    expect(gh.sent.sort()).toEqual([...ids].sort());
  });
});

describe("in flight", () => {
  it("are at most the design's: 8 uploads and 64 MiB", () => {
    expect(Upload.UPLOADS).toBe(8);
    expect(Upload.UPLOAD_BYTES).toBe(64 * 1024 * 1024);
  });

  it("are at most so many uploads", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => blob(`blob ${i}`));
    const held = holding();
    try {
      const gh = fake({ ms: 5, held });
      await Upload.upload(repo, gh.remote, ids, { uploads: 3, bytes: 1 << 20 });
      expect(gh.sent.sort()).toEqual([...ids].sort());
      expect(gh.most()).toBe(3);
      // Held from their read: no more than three blobs' bytes at once.
      expect(held.most()).toBeLessThanOrEqual(3 * "blob 10".length);
    } finally {
      held.restore();
    }
  });

  it("are at most so many bytes held, a blob larger than them going alone", async () => {
    const ids = Array.from({ length: 6 }, (_, i) => blob(`${i}`.repeat(1000)));
    const held = holding();
    try {
      const gh = fake({ ms: 5, held });
      await Upload.upload(repo, gh.remote, ids, { uploads: 8, bytes: 2500 });
      expect(gh.most()).toBe(2);
      expect(gh.mostBytes()).toBeLessThanOrEqual(2500);
      expect(held.most()).toBeLessThanOrEqual(2500);
    } finally {
      held.restore();
    }
    const big = blob("x".repeat(4000));
    const alone = holding();
    try {
      const gh = fake({ ms: 5, held: alone });
      await Upload.upload(repo, gh.remote, [big, ...ids.slice(0, 2)], { uploads: 8, bytes: 2500 });
      expect(gh.sent).toHaveLength(3);
      expect(gh.mostBytes()).toBe(4000);
      // The large one held alone: nothing else read while it was.
      expect(alone.most()).toBe(4000);
    } finally {
      alone.restore();
    }
  });
});

describe("the blobs of changes", () => {
  it("are their new objects, but no submodule's commit and no deleted path, each once", () => {
    const c = (path: string, to: string, oid: string | null) => ({ path, from: "100644", to, oid });
    const X = "1".repeat(40);
    const Y = "2".repeat(40);
    expect(
      Upload.blobsOf([
        c("a", "100644", X),
        c("b", "100755", X),
        c("s", "160000", Y),
        c("d", "000000", null),
        c("l", "120000", Y),
      ]),
    ).toEqual([X, Y]);
    expect(Upload.blobsOf([c("s", "160000", Y)])).toEqual([]);
  });
});
