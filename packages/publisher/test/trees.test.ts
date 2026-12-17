// The tree walk: what it finds is what `git diff-tree -r --raw --no-renames` lists, and it stops at
// its bounds however many paths a tree makes.
import { join } from "node:path";
import { Budget } from "@mergeloop/job";
import { afterEach, beforeEach, expect, it } from "vitest";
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

/** What the walk finds, and what `diff-tree` lists, each as `from to path`. */
const both = async (a: string, b: string) => {
  const walked: Array<string> = [];
  await Trees.diff(objects, a, b, budget(), (c) => walked.push(`${c.from} ${c.to} ${c.path}`));
  const listed = git(["diff-tree", "-r", "-z", "--raw", "--no-renames", a, b])
    .split("\0")
    .filter((x) => x !== "");
  const fromGit: Array<string> = [];
  for (let i = 0; i < listed.length; i += 2) {
    const [from, to] = (listed[i] ?? "").slice(1).split(" ");
    fromGit.push(`${from} ${to} ${listed[i + 1]}`);
  }
  return { walked, fromGit };
};

it("finds what diff-tree lists: adds, deletes, modes, a file turned into a directory, a submodule", async () => {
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
