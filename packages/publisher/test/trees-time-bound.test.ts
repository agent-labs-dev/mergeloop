import { join } from "node:path";
import { Budget } from "@mergeloop/job";
import { expect, it, vi } from "vitest";
import { Git, Trees } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

it("stops when time expires while scanning unchanged entries", async () => {
  const s = scratch();
  const repo = await Git.init(join(s.dir, "r.git"));
  const objects = new Trees.Objects(repo);
  const git = (args: ReadonlyArray<string>, input?: string) =>
    plain(s.dir, ["--git-dir", repo.gitDir, ...args], input);
  const now = performance.now.bind(performance);
  const compare = Buffer.compare;
  let elapsed = 0;
  try {
    const blob = git(["hash-object", "-w", "--stdin"], "x");
    const tree = (mode: string) =>
      git(["mktree"], `${mode} blob ${blob}\ta\n100644 blob ${blob}\tb\n100644 blob ${blob}\tc\n`);
    const a = tree("100644");
    const b = tree("100755");
    const budget = Budget.of("walk", { bytes: 1 << 20, entries: 100, ms: 60_000 });
    vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    // Model the deadline passing during the unchanged tail of a large flat tree.
    vi.spyOn(Buffer, "compare").mockImplementation((x, y) => {
      if (Buffer.from(x).equals(Buffer.from("b"))) elapsed = 60_001;
      return compare(x, y);
    });
    await expect(Trees.diff(objects, a, b, budget, () => {})).rejects.toMatchObject({
      bound: "time",
    });
  } finally {
    vi.restoreAllMocks();
    await objects.close();
    s.done();
  }
});

// A flat tree whose first entry changes mode and whose others do not; the clock passes the walk's
// time as the entry named `at` is compared. Answers what the walk did and the names compared after.
const expiring = async (names: ReadonlyArray<string>, at: string) => {
  const s = scratch();
  const repo = await Git.init(join(s.dir, "r.git"));
  const objects = new Trees.Objects(repo);
  const git = (args: ReadonlyArray<string>, input?: string) =>
    plain(s.dir, ["--git-dir", repo.gitDir, ...args], input);
  const now = performance.now.bind(performance);
  const compare = Buffer.compare;
  let elapsed = 0;
  const after: Array<string> = [];
  try {
    const blob = git(["hash-object", "-w", "--stdin"], "x");
    const tree = (mode: string) =>
      git(
        ["mktree"],
        names.map((n, i) => `${i === 0 ? mode : "100644"} blob ${blob}\t${n}\n`).join(""),
      );
    const a = tree("100644");
    const b = tree("100755");
    const budget = Budget.of("walk", { bytes: 1 << 20, entries: 100, ms: 60_000 });
    vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    vi.spyOn(Buffer, "compare").mockImplementation((x, y) => {
      const name = Buffer.from(x).toString();
      if (elapsed > 0) after.push(name);
      if (name === at) elapsed = 60_001;
      return compare(x, y);
    });
    const ended = await Trees.diff(objects, a, b, budget, () => {}).then(
      () => "done",
      (e: unknown) => (e instanceof Trees.Past ? e.bound : "failed"),
    );
    return { ended, after };
  } finally {
    vi.restoreAllMocks();
    await objects.close();
    s.done();
  }
};

it("reads no further entry once its time has passed, unchanged though they are", async () => {
  expect(await expiring(["a", "b", "c", "d", "e"], "b")).toEqual({ ended: "time", after: [] });
});

it("fails when its time passes on the last entry", async () => {
  expect(await expiring(["a", "b"], "b")).toEqual({ ended: "time", after: [] });
});
