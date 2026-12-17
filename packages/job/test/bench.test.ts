// The seats a panel's agents and a deep review's reviewers sit in: each a worktree of the head of
// its own, removed once the bench is done, and, however many benches sit at once, no two worktree
// commands on one checkout at a time.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Bench from "../src/bench.ts";

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  })
    .toString()
    .trim();

/** A repository of one commit, for `body`, and its head. */
const withRepo = async (body: (dir: string, head: string) => Promise<void>) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "mergeloop-bench-")));
  try {
    const dir = join(tmp, "repo");
    git(tmp, "init", "-q", "repo");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", ".");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");
    // What an earlier agent left in the checkout: no seat sees it.
    writeFileSync(join(dir, "left.txt"), "notes\n");
    await body(dir, git(dir, "rev-parse", "HEAD"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

/** Resolves once `n` callers wait on it: every seat sits at once, or the test times out. */
const barrier = (n: number) => {
  let waiting = 0;
  let open: () => void = () => {};
  const all = new Promise<void>((r) => {
    open = r;
  });
  return () => {
    if (++waiting === n) open();
    return all;
  };
};

const worktrees = (dir: string) =>
  existsSync(join(dir, ".git", "worktrees")) ? readdirSync(join(dir, ".git", "worktrees")) : [];

describe("a bench", () => {
  it("seats each run in a clean worktree of the head of its own, removed once all are done", async () => {
    await withRepo(async (dir, head) => {
      const seen = await Bench.seat({ dir, head }, "verify0", 3, async (seat, tree) => ({
        seat,
        tree,
        head: git(tree, "rev-parse", "HEAD"),
        a: existsSync(join(tree, "a.txt")),
        left: existsSync(join(tree, "left.txt")),
      }));
      expect(seen.map((s) => s.seat)).toEqual([1, 2, 3]);
      expect(new Set(seen.map((s) => s.tree)).size).toBe(3);
      for (const s of seen) {
        expect(s).toMatchObject({ head, a: true, left: false });
        expect(s.tree.endsWith(`-seat${s.seat}`)).toBe(true);
        expect(existsSync(s.tree)).toBe(false);
      }
      expect(worktrees(dir)).toEqual([]);
    });
  });

  it("of several at once, on real git, seats every run at once and leaves no worktree", async () => {
    await withRepo(async (dir, head) => {
      for (let round = 0; round < 3; round++) {
        const sat = barrier(12);
        const panels = await Promise.all(
          [0, 1, 2, 3].map((i) =>
            Bench.seat({ dir, head }, `verify${i}`, 3, async (_, tree) => {
              await sat();
              return git(tree, "rev-parse", "HEAD");
            }),
          ),
        );
        expect(panels.flat()).toEqual(Array.from({ length: 12 }, () => head));
        expect(worktrees(dir)).toEqual([]);
      }
    });
  });

  it("of several at once never runs two worktree commands on one checkout at a time", async () => {
    let now = 0;
    let most = 0;
    const log: Array<string> = [];
    const step = async (what: string) => {
      most = Math.max(most, ++now);
      log.push(what);
      await new Promise((r) => setTimeout(r, 2));
      now--;
    };
    const trees: Bench.Trees = {
      add: (_, tree) => step(`add ${tree}`),
      remove: (_, tree) => step(`remove ${tree}`),
    };
    const sat = barrier(12);
    await Promise.all(
      [0, 1, 2, 3].map((i) =>
        Bench.seat({ dir: "/job", head: "h" }, `verify${i}`, 3, () => sat(), trees),
      ),
    );
    expect(most).toBe(1);
    expect(log.filter((l) => l.startsWith("add"))).toHaveLength(12);
    expect(new Set(log.filter((l) => l.startsWith("remove"))).size).toBe(12);
    // Every add before any remove: every seat sat at once.
    expect(log.findLastIndex((l) => l.startsWith("add"))).toBeLessThan(
      log.findIndex((l) => l.startsWith("remove")),
    );
  });

  it("removes the worktrees it added when a later add fails, which the Rust leaves", async () => {
    const removed: Array<string> = [];
    const trees: Bench.Trees = {
      add: async (_, tree) => {
        if (tree.endsWith("seat3")) throw new Error("no room");
      },
      remove: async (_, tree) => {
        removed.push(tree);
      },
    };
    let ran = 0;
    await expect(
      Bench.seat({ dir: "/job", head: "h" }, "verify0", 3, async () => ran++, trees),
    ).rejects.toThrow("no room");
    expect(ran).toBe(0);
    expect(removed).toEqual(["/job.verify0-seat1", "/job.verify0-seat2"]);
  });

  it("removes every worktree only once every run has ended, when one throws", async () => {
    await withRepo(async (dir, head) => {
      let slowSawItsTree = false;
      await expect(
        Bench.seat({ dir, head }, "verify0", 3, async (seat, tree) => {
          if (seat === 1) throw new Error("the agent broke");
          await new Promise((r) => setTimeout(r, 50));
          slowSawItsTree = existsSync(join(tree, "a.txt"));
        }),
      ).rejects.toThrow("the agent broke");
      expect(slowSawItsTree).toBe(true);
      expect(worktrees(dir)).toEqual([]);
    });
  });
});

describe("a bench, however it ends", () => {
  it("waits for every started run before removing any seat, when one throws before it awaits", async () => {
    await withRepo(async (dir, head) => {
      let firstSawItsTree = false;
      await expect(
        Bench.seat({ dir, head }, "verify0", 2, (seat, tree) => {
          if (seat === 2) throw new Error("thrown at once");
          return new Promise<void>((r) =>
            setTimeout(() => {
              firstSawItsTree = existsSync(join(tree, "a.txt"));
              r();
            }, 50),
          );
        }),
      ).rejects.toThrow("thrown at once");
      expect(firstSawItsTree).toBe(true);
      expect(worktrees(dir)).toEqual([]);
    });
  });

  it("removes every other seat when one remove fails, and says the first failure", async () => {
    const removed: Array<string> = [];
    const trees: Bench.Trees = {
      add: async () => {},
      remove: async (_, tree) => {
        removed.push(tree);
        if (tree.endsWith("seat1")) throw new Error("busy");
      },
    };
    await expect(
      Bench.seat(
        { dir: "/job", head: "h" },
        "verify0",
        3,
        async (seat) => {
          if (seat === 2) throw new Error("the agent broke");
        },
        trees,
      ),
    ).rejects.toThrow("the agent broke");
    expect(removed).toEqual(["/job.verify0-seat1", "/job.verify0-seat2", "/job.verify0-seat3"]);
    // With no run failing, the remove's failure is the bench's.
    await expect(
      Bench.seat({ dir: "/job", head: "h" }, "verify1", 1, async () => {}, {
        ...trees,
        remove: async () => {
          throw new Error("busy");
        },
      }),
    ).rejects.toThrow("busy");
  });

  it("puts its seats beside the checkout, however the checkout's path is spelled", async () => {
    const added: Array<string> = [];
    const trees: Bench.Trees = {
      add: async (repo, tree) => {
        added.push(`${repo} ${tree}`);
      },
      remove: async () => {},
    };
    await Bench.seat({ dir: "/job/", head: "h" }, "verify0", 1, async () => {}, trees);
    await Bench.seat({ dir: "/x/../job/.", head: "h" }, "verify1", 1, async () => {}, trees);
    expect(added).toEqual(["/job /job.verify0-seat1", "/job /job.verify1-seat1"]);
  });
});

describe("a checkout's queue", () => {
  it("is one for each checkout, however its path is spelled", async () => {
    const order: Array<string> = [];
    const first = Bench.inTurn("/q2/", async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("first");
    });
    const second = Bench.inTurn("/q2", async () => {
      order.push("second");
    });
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
  });

  it("runs a call after the one before it, however that one ended", async () => {
    const order: Array<string> = [];
    const first = Bench.inTurn("/q", async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push("first");
      throw new Error("failed");
    });
    const second = Bench.inTurn("/q", async () => {
      order.push("second");
      return 2;
    });
    await expect(first).rejects.toThrow("failed");
    expect(await second).toBe(2);
    expect(order).toEqual(["first", "second"]);
  });
});

describe("a review's reviewers", () => {
  it("are one in the job's own checkout, or each in a seat of its own", async () => {
    await withRepo(async (dir, head) => {
      expect(await Bench.reviewers({ dir, head }, 1, async (wt, name) => [wt, name])).toEqual([
        [dir, "review"],
      ]);
      const three = await Bench.reviewers({ dir, head }, 3, async (wt, name) => [wt, name]);
      expect(three).toEqual([1, 2, 3].map((s) => [`${dir}.review-seat${s}`, `review-${s}`]));
      expect(worktrees(dir)).toEqual([]);
    });
  });
});
