// The tree walk: what it finds is what `git diff-tree -r --raw --no-renames` lists, and it stops at
// its bounds however many paths a tree makes.
import { join } from "node:path";
import { Budget } from "@mergeloop/job";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Git, Trees } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

let s: ReturnType<typeof scratch>;
let repo: Git.Repo;
let objects: Trees.Objects;
beforeEach(async () => {
  s = scratch();
  repo = await Git.init(join(s.dir, "r.git"));
  objects = new Trees.Objects(repo);
});
afterEach(async () => {
  await objects.close();
  s.done();
});

const git = (args: ReadonlyArray<string>, input?: string) =>
  plain(s.dir, ["--git-dir", repo.gitDir, ...args], input);
const blob = (text: string) => git(["hash-object", "-w", "--stdin"], text);
/** A tree of `entries`, each `mode type sha\tname`. */
const tree = (...entries: ReadonlyArray<string>) =>
  git(["mktree"], entries.map((e) => `${e}\n`).join(""));
const budget = () => Budget.of("walk", { bytes: 1 << 20, entries: 1000, ms: 60_000 });

const ZERO = "0".repeat(40);

/** What the walk finds, and what `diff-tree` lists, each as `from to oid path`. */
const both = async (a: string, b: string) => {
  const walked: Array<string> = [];
  await Trees.diff(objects, a, b, budget(), (c) =>
    walked.push(`${c.from} ${c.to} ${c.oid ?? ZERO} ${c.path}`),
  );
  const listed = git(["diff-tree", "-r", "-z", "--raw", "--no-renames", a, b])
    .split("\0")
    .filter((x) => x !== "");
  const fromGit: Array<string> = [];
  for (let i = 0; i < listed.length; i += 2) {
    const [from, to, , oid] = (listed[i] ?? "").slice(1).split(" ");
    fromGit.push(`${from} ${to} ${oid} ${listed[i + 1]}`);
  }
  return { walked, fromGit };
};

it("finds what diff-tree lists, each path's new object too: adds, deletes, modes, a file turned into a directory, a submodule", async () => {
  const x = blob("x");
  const y = blob("y");
  const commit = git(["commit-tree", tree(`100644 blob ${x}\tf`), "-m", "m"]);
  const a = tree(
    `100644 blob ${x}\tsame`,
    `100644 blob ${x}\tchanged`,
    `100644 blob ${x}\tdeleted`,
    `100644 blob ${x}\tturns`,
    `100644 blob ${x}\tmode`,
    `040000 tree ${tree(`100644 blob ${x}\tinner`, `100644 blob ${x}\tgone`)}\tdir`,
    `040000 tree ${tree(`100644 blob ${x}\tkept`)}\tunchanged`,
    `040000 tree ${tree(`100644 blob ${x}\tf`)}\tbecomes-file`,
  );
  const b = tree(
    `100644 blob ${x}\tsame`,
    `100644 blob ${y}\tchanged`,
    `040000 tree ${tree(`100644 blob ${y}\tnow`)}\tturns`,
    `100755 blob ${x}\tmode`,
    `040000 tree ${tree(`100644 blob ${y}\tinner`, `120000 blob ${y}\tlink`)}\tdir`,
    `040000 tree ${tree(`100644 blob ${x}\tkept`)}\tunchanged`,
    `100644 blob ${y}\tbecomes-file`,
    `160000 commit ${commit}\tsub`,
    `100644 blob ${y}\tadded.txt`,
  );
  const { walked, fromGit } = await both(a, b);
  expect(walked).toEqual(fromGit);
  expect(walked.length).toBe(12);
});

it("stops a tree of a trillion paths at its bound, in a moment", async () => {
  let t = tree(`100644 blob ${blob("x")}\tf`);
  for (let i = 0; i < 40; i++) t = tree(`040000 tree ${t}\ta`, `040000 tree ${t}\tb`);
  const empty = tree();
  const start = performance.now();
  let found = 0;
  const walked = Trees.diff(objects, empty, t, budget(), () => found++);
  await expect(walked).rejects.toMatchObject({ bound: "entries" });
  expect(found).toBeLessThan(1000);
  expect(performance.now() - start).toBeLessThan(5_000);
});

it("stops at its bytes, counting each path's", async () => {
  let t = tree(`100644 blob ${blob("x")}\tf`);
  for (let i = 0; i < 10; i++) t = tree(`040000 tree ${t}\t${"n".repeat(250)}`);
  const small = Budget.of("walk", { bytes: 1000, entries: 1000, ms: 60_000 });
  await expect(Trees.diff(objects, tree(), t, small, () => {})).rejects.toMatchObject({
    bound: "bytes",
  });
});

describe("what a walk holds", () => {
  const chain = (depth: number, name: string) => {
    let t = tree();
    for (let i = 0; i < depth; i++) t = tree(`040000 tree ${t}\t${name}`);
    return t;
  };

  it("is charged for each directory it goes down, though it finds no path: a deep empty chain stops at its bytes", async () => {
    // 30 levels of 100-byte names: a path of 3,030 bytes, within the longest. Its trees come to
    // about 3,840 bytes; with the 3,030 bytes of names held as it goes down, past 5,000.
    const small = Budget.of("walk", { bytes: 5_000, entries: 1000, ms: 60_000 });
    let found = 0;
    await expect(
      Trees.diff(objects, tree(), chain(30, "d".repeat(100)), small, () => found++),
    ).rejects.toMatchObject({ bound: "bytes" });
    expect(found).toBe(0);
  });

  it(`goes no deeper than a path of ${Trees.PATH_MAX} bytes, its memory flat`, async () => {
    const deep = chain(400, "d".repeat(200));
    const before = process.memoryUsage().arrayBuffers;
    let peak = before;
    const timer = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().arrayBuffers);
    }, 1);
    const walked = Trees.diff(
      objects,
      tree(),
      deep,
      Budget.of("walk", { bytes: 64 << 20, entries: 100_000, ms: 60_000 }),
      () => {},
    );
    await expect(walked).rejects.toBeInstanceOf(Trees.TooLong);
    clearInterval(timer);
    expect(Math.max(peak, process.memoryUsage().arrayBuffers) - before).toBeLessThan(2 << 20);
  });

  it("refuses a file whose name takes its path past the longest, though its directories are within it", async () => {
    // 20 directories of 200-byte names: 4,020 bytes. A file of 100 more is past 4,096.
    let t = tree(`100644 blob ${blob("x")}\t${"f".repeat(100)}`);
    for (let i = 0; i < 20; i++) t = tree(`040000 tree ${t}\t${"d".repeat(200)}`);
    const walked = Trees.diff(
      objects,
      tree(),
      t,
      Budget.of("walk", { bytes: 1 << 20, entries: 1000, ms: 60_000 }),
      () => {},
    );
    await expect(walked).rejects.toBeInstanceOf(Trees.TooLong);
  });

  it("walks a deep chain within the longest path to its end", async () => {
    const found: Array<string> = [];
    let t = tree(`100644 blob ${blob("x")}\tf`);
    for (let i = 0; i < 300; i++) t = tree(`040000 tree ${t}\td`);
    await Trees.diff(
      objects,
      tree(),
      t,
      Budget.of("walk", { bytes: 1 << 20, entries: 2000, ms: 60_000 }),
      (c) => found.push(c.path),
    );
    expect(found).toEqual([`${"d/".repeat(300)}f`]);
  });
});

describe("the walk's bounds, each on its own", () => {
  it("counts each path it finds: one flat tree of more paths than its entries", async () => {
    const x = blob("x");
    const wide = tree(...Array.from({ length: 1001 }, (_, i) => `100644 blob ${x}\tf${i}`));
    await expect(Trees.diff(objects, tree(), wide, budget(), () => {})).rejects.toMatchObject({
      bound: "entries",
    });
  });

  it("counts each tree's bytes as it reads it, before any path in it", async () => {
    const x = blob("x");
    const big = tree(...Array.from({ length: 100 }, (_, i) => `100644 blob ${x}\tf${i}`));
    const small = Budget.of("walk", { bytes: 1_000, entries: 1000, ms: 60_000 });
    let found = 0;
    await expect(Trees.diff(objects, tree(), big, small, () => found++)).rejects.toMatchObject({
      bound: "bytes",
    });
    expect(found).toBe(0);
  });
});

describe("the object reader", () => {
  it("walks from refs, the width of an id taken from git's answer", async () => {
    const a = git(["commit-tree", tree(`100644 blob ${blob("a")}\tf`), "-m", "a"]);
    const b = git(["commit-tree", tree(`100644 blob ${blob("b")}\tf`), "-m", "b"]);
    git(["update-ref", "refs/heads/a", a]);
    git(["update-ref", "refs/heads/b", b]);
    const { walked, fromGit } = await both("refs/heads/a", "refs/heads/b");
    expect(walked).toEqual(fromGit);
    expect(walked.length).toBe(1);
  });

  it("is stopped by a read past its bound: every later read fails, none reads the bytes left", async () => {
    const x = blob("x");
    const big = tree(...Array.from({ length: 50 }, (_, i) => `100644 blob ${x}\tf${i}`));
    const tiny = Budget.of("walk", { bytes: 100, entries: 100, ms: 60_000 });
    await expect(Trees.diff(objects, tree(), big, tiny, () => {})).rejects.toBeInstanceOf(
      Trees.Past,
    );
    await expect(
      Trees.diff(objects, tree(), tree(`100644 blob ${x}\ta`), budget(), () => {}),
    ).rejects.toThrow(/stopped after a failure/);
  });
});
