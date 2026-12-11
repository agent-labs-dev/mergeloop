// The one way the job program runs git: as `crates/git` runs it, with a bound on how long and on
// how much it says. Against real repositories built here, and a fake `git` that shows what it
// was given.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Group from "../../src/agent/group.ts";
import * as Budget from "../../src/budget.ts";
import * as Child from "../../src/child.ts";
import { fixed } from "../../src/git/arg.ts";
import * as Git from "../../src/git/run.ts";
import { runs as alive } from "../runs.ts";

const dir = () => mkdtempSync(join(tmpdir(), "git-run-"));

/** A `git` that runs `script` with its arguments, ahead of the real one on PATH. */
const fakeGit = (script: string) => {
  const bin = dir();
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "git"), 0o755);
  return { PATH: `${bin}:${process.env.PATH}`, HOME: dir() };
};

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof Git.GitFailed) return e;
    throw e;
  }
  throw new Error("git did not fail");
};

describe("git, as the job program runs it", () => {
  it("is given hooks off before its arguments, MergeLoop as committer, and no prompt", async () => {
    const parent = fakeGit('printf "%s\\n" "$@"; env');
    const out = (
      await Git.run({ cwd: dir(), args: fixed("status", "--porcelain") }, parent)
    ).stdout.toString();
    const [first, second, ...rest] = out.split("\n");
    expect([first, second, rest[0], rest[1]]).toEqual([
      "-c",
      "core.hooksPath=/dev/null",
      "status",
      "--porcelain",
    ]);
    expect(out).toContain("GIT_COMMITTER_NAME=MergeLoop\n");
    expect(out).toContain("GIT_COMMITTER_EMAIL=mergeloop@users.noreply.github.com\n");
    expect(out).toContain("GIT_TERMINAL_PROMPT=0\n");
  });

  it("holds nothing of a credential: none can be given it, and none is inherited", async () => {
    const parent = {
      ...fakeGit("env"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: "Authorization: Basic secret",
      GIT_CONFIG_PARAMETERS: "'http.extraheader=Authorization: Basic secret'",
      GIT_ASKPASS: "/bin/echo",
      GITHUB_TOKEN: "ghs_secret",
      GIT_AUTHOR_DATE: "1700000000 +0000",
    };
    const env = (await Git.run({ cwd: dir(), args: fixed("x") }, parent)).stdout.toString();
    expect(env).not.toMatch(/secret|GIT_CONFIG|ASKPASS|TOKEN/);
    // What the image and git's identity need goes through.
    expect(env).toContain("GIT_AUTHOR_DATE=1700000000 +0000\n");
  });

  it("reads no input unless given some, and takes what it is given", async () => {
    const parent = fakeGit("cat");
    expect((await Git.run({ cwd: dir(), args: fixed() }, parent)).stdout.toString()).toBe("");
    expect(
      (
        await Git.run({ cwd: dir(), args: fixed(), input: "a message\n" }, parent)
      ).stdout.toString(),
    ).toBe("a message\n");
  });

  it("runs no hook a repository holds", async () => {
    const repo = dir();
    execFileSync("git", ["init", "-q", repo]);
    const marker = join(dir(), "ran");
    writeFileSync(join(repo, ".git/hooks/pre-commit"), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(repo, ".git/hooks/pre-commit"), 0o755);
    writeFileSync(join(repo, "a.txt"), "a\n");
    await Git.run({ cwd: repo, args: fixed("add", "a.txt") });
    await Git.run({
      cwd: repo,
      args: fixed("commit", "-q", "--author", "A <a@example.com>", "-m", "a"),
    });
    expect(existsSync(marker)).toBe(false);
    expect(
      execFileSync("git", ["-C", repo, "log", "-1", "--format=%cn <%ce>"]).toString().trim(),
    ).toBe("MergeLoop <mergeloop@users.noreply.github.com>");
  });

  it("fails with git's own message, cut and made keepable, and its exit status", async () => {
    const parent = fakeGit(
      `printf 'fatal: bad\\0thing \\377 ' >&2; head -c ${Git.STDERR_KEPT * 3} /dev/zero | tr '\\0' 'x' >&2; exit 3`,
    );
    const e = await failure(Git.run({ cwd: dir(), args: fixed("log") }, parent));
    expect(e.reason).toBe("exit");
    expect(e.code).toBe(3);
    expect(e.command).toBe("git log");
    expect(e.stderr.length).toBeLessThanOrEqual(Git.STDERR_KEPT);
    expect(e.message.startsWith("git log: ")).toBe(true);
    const short = await failure(
      Git.run(
        { cwd: dir(), args: fixed("log") },
        fakeGit("printf 'fatal: bad\\0thing \\377' >&2; exit 3"),
      ),
    );
    expect(short.stderr).toBe("fatal: bad�thing �");
    // Its message trims stderr as the Rust trims: U+0085 is whitespace to it, U+FEFF is not.
    const odd = await failure(
      Git.run(
        { cwd: dir(), args: fixed("log") },
        fakeGit("printf '\\357\\273\\277fatal\\302\\205' >&2; exit 3"),
      ),
    );
    expect(odd.message).toBe("git log: \ufefffatal");
  });

  it("answers an exit status instead of failing, where the caller reads it", async () => {
    const got = await Git.run(
      { cwd: dir(), args: fixed("x"), exitIsAnswer: true },
      fakeGit("exit 1"),
    );
    expect(got.code).toBe(1);
  });

  it("is cut off at its timeout, with what it started", async () => {
    const marker = join(dir(), "late");
    const parent = fakeGit(`(sleep 1; touch ${marker}) & sleep 30`);
    const started = performance.now();
    const e = await failure(Git.run({ cwd: dir(), args: fixed("fetch"), timeoutMs: 200 }, parent));
    expect(e.reason).toBe("timeout");
    expect(e.message).toBe("git fetch: no result after 0.2s");
    expect(performance.now() - started).toBeLessThan(5_000);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(existsSync(marker)).toBe(false);
  });

  it("stops what it left running once it exits", async () => {
    const marker = join(dir(), "late");
    await Git.run(
      { cwd: dir(), args: fixed() },
      fakeGit(`(sleep 1; touch ${marker}) >/dev/null 2>&1 & exit 0`),
    );
    await new Promise((r) => setTimeout(r, 1_500));
    expect(existsSync(marker)).toBe(false);
  });

  // Its result comes only once its group is gone, as `crates/resolver/src/group.rs` waits: what
  // it started must not outlive the call into the next one.
  it("answers only once what it left running is gone, however fast it exits", async () => {
    const parent = fakeGit(
      `sh -c 'echo $$ > pid; exec sleep 30' >/dev/null 2>&1 & while [ ! -s pid ]; do :; done; exit 0`,
    );
    for (let i = 0; i < 100; i++) {
      const cwd = dir();
      await Git.run({ cwd, args: fixed() }, parent);
      expect(alive(Number(readFileSync(join(cwd, "pid"), "utf8")))).toBe(false);
    }
  }, 60_000);

  it("ends once git does, though something it started holds its output open", async () => {
    const started = performance.now();
    const got = await Git.run(
      { cwd: dir(), args: fixed() },
      fakeGit("printf done; sleep 30 & exit 0"),
    );
    expect(got.stdout.toString()).toBe("done");
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("is cut off once it says more than its bound, and reads no more of it", async () => {
    const parent = fakeGit("yes 0123456789abcdef");
    const e = await failure(
      Git.run({ cwd: dir(), args: fixed("log"), outputMax: 64 * 1024 }, parent),
    );
    expect(e.reason).toBe("output");
    expect(e.message).toBe("git log: said more than 65536 bytes");
    const exact = await Git.run(
      { cwd: dir(), args: fixed(), outputMax: 4 },
      fakeGit("printf abcd"),
    );
    expect(exact.stdout.toString()).toBe("abcd");
  });

  it("says nothing is left of a git cut at its bound that floods its own pipes, once its group is gone", async () => {
    for (const script of ["yes 0123456789abcdef", "head -c 8000000 /dev/zero; sleep 30"]) {
      const e = await failure(
        Git.run({ cwd: dir(), args: fixed("log"), outputMax: 16 }, fakeGit(script)),
      );
      expect([e.reason, e.left], script).toEqual(["output", "none"]);
    }
  });

  it("counts what it says on stderr against the same bound", async () => {
    const e = await failure(
      Git.run(
        { cwd: dir(), args: fixed("log"), outputMax: 4096 },
        fakeGit("yes 0123456789abcdef >&2"),
      ),
    );
    expect(e.reason).toBe("output");
  });

  it("fails as such when it cannot start", async () => {
    const e = await failure(Git.run({ cwd: join(dir(), "missing"), args: fixed("status") }));
    expect(e.reason).toBe("spawn");
  });

  it("names a git killed by a signal", async () => {
    const e = await failure(Git.run({ cwd: dir(), args: fixed("gc") }, fakeGit("kill -9 $$")));
    expect(e.reason).toBe("signal");
    expect(e.message).toBe("git gc: killed by SIGKILL");
  });

  it("is given what the caller adds to its environment, after the rest", async () => {
    const env = (
      await Git.run(
        { cwd: dir(), args: fixed(), env: { GIT_EDITOR: "true", GIT_COMMITTER_NAME: "Other" } },
        fakeGit("env"),
      )
    ).stdout.toString();
    expect(env).toContain("GIT_EDITOR=true\n");
    expect(env).toContain("GIT_COMMITTER_NAME=Other\n");
  });
});

/**
 * A command that starts a process in a session of its own, outside the group, holding the output
 * open for ten seconds; it goes on once that process is running. Its pid is written to `pidFile`.
 */
const escapes = (pidFile: string) =>
  `perl -MPOSIX -e 'POSIX::setsid(); open(my $f, ">", "${pidFile}.tmp"); print $f $$; close $f; rename("${pidFile}.tmp", "${pidFile}"); sleep 10' & while [ ! -e ${pidFile} ]; do sleep 0.01; done`;

const escaped = (pidFile: string) => {
  const pid = Number(readFileSync(pidFile, "utf8"));
  return {
    pid,
    [Symbol.dispose]: () => {
      try {
        // Its session: it, and what it forked.
        process.kill(-pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    },
  };
};

describe("a bound is a bound, whatever git started does", () => {
  it("answers at its timeout though what it started escaped its group and holds its output", async () => {
    const pidFile = join(dir(), "pid");
    const started = performance.now();
    const e = await failure(
      Git.run(
        { cwd: dir(), args: fixed("status"), timeoutMs: 500 },
        fakeGit(`${escapes(pidFile)}; exit 0`),
      ),
    );
    using left = escaped(pidFile);
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(e.reason).toBe("timeout");
    expect(e.left).toBe("held");
    expect(e.message).toBe(
      "git status: no result after 0.5s; something it started still held its output, and is left running",
    );
    expect(alive(left.pid)).toBe(true);
  });

  it("answers once past its output bound though what it started holds its output", async () => {
    const pidFile = join(dir(), "pid");
    const started = performance.now();
    const e = await failure(
      Git.run(
        { cwd: dir(), args: fixed("log"), outputMax: 4, timeoutMs: 30_000 },
        // Its last process is its own, run by exec: no fork races the kill (see Group.stop).
        fakeGit(`${escapes(pidFile)}; printf abcdefgh; exec sleep 30`),
      ),
    );
    using _ = escaped(pidFile);
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(e.reason).toBe("output");
    expect(e.left).toBe("held");
  });

  it("reads nothing more once it has answered, though what it started still writes", async () => {
    const pidFile = join(dir(), "pid");
    const writer = `perl -MPOSIX -e '$| = 1; POSIX::setsid(); open(my $f, ">", "${pidFile}.tmp"); print $f $$; close $f; rename("${pidFile}.tmp", "${pidFile}"); for (1..500) { print "x"; select(undef, undef, undef, 0.02) }' & while [ ! -e ${pidFile} ]; do sleep 0.01; done; exit 0`;
    let after = 0;
    let answered = false;
    const ended = await Child.run({
      file: "sh",
      args: ["-c", writer],
      cwd: dir(),
      env: { PATH: process.env.PATH ?? "" },
      budget: Budget.of("sh", { bytes: Number.MAX_SAFE_INTEGER, entries: 0, ms: 300 }),
      stdout: () => {
        if (answered) after++;
      },
      stderr: () => {},
    });
    answered = true;
    using _ = escaped(pidFile);
    expect(ended).toMatchObject({ _tag: "Cut", why: "timeout", left: "held" });
    await new Promise((done) => setTimeout(done, 400));
    expect(after).toBe(0);
  });

  it("once cut, reads fewer than DRAIN_MAX + READ_MAX bytes a pipe, however what it started writes", async () => {
    // Each write size one under and one over a buffer the bytes pass through: a pipe's (16 KiB at
    // first and 64 KiB on macOS, 64 KiB on Linux), a stream's own (64 KiB), libuv's read (64 KiB),
    // and the drain's bound.
    const sizes = [1, 4_095, 4_097, 16_383, 16_385, 65_535, 65_537, 131_071, 131_073];
    const bound = Child.DRAIN_MAX + Child.READ_MAX;
    const worst = { one: 0, both: 0 };
    for (const size of [...sizes, Child.DRAIN_MAX - 1, Child.DRAIN_MAX + 1, 1024 * 1024])
      for (const pipes of ["out", "err", "both"] as const)
        for (const why of ["output", "timeout"] as const) {
          const pidFile = join(dir(), "pid");
          const to =
            pipes === "both" ? "$err ? STDOUT : STDERR" : pipes === "out" ? "STDOUT" : "STDERR";
          const flood = `perl -MPOSIX -e 'POSIX::setsid(); my $b = "x" x ${size}; my $err = fork(); open(my $f, ">", "${pidFile}.tmp"); print $f $$; close $f; rename("${pidFile}.tmp", "${pidFile}") if $err; while (1) { syswrite(${to}, $b) or exit }' & while [ ! -e ${pidFile} ]; do sleep 0.01; done; ${why === "output" ? "exit 0" : "sleep 30"}`;
          const ended = await Child.run({
            file: "sh",
            args: ["-c", flood],
            cwd: dir(),
            env: { PATH: process.env.PATH ?? "" },
            budget: Budget.of("sh", {
              bytes: why === "output" ? 256 * 1024 : Number.MAX_SAFE_INTEGER,
              entries: 0,
              ms: why === "output" ? 30_000 : 300,
            }),
            stdout: () => {},
            stderr: () => {},
          });
          using _ = escaped(pidFile);
          const at = `${size} bytes a write, ${pipes}, ${why}`;
          if (ended._tag !== "Cut") throw new Error(`not cut: ${at}`);
          const after = ended.read - ended.before;
          expect(after, at).toBeLessThan((pipes === "both" ? 2 : 1) * bound);
          if (pipes === "both") worst.both = Math.max(worst.both, after);
          else worst.one = Math.max(worst.one, after);
        }
    console.log(`once cut, read at most: ${worst.one} B one pipe, ${worst.both} B both`);
  }, 120_000);

  it("once cut, calls no callback and reads a stated bound, though what it started floods both pipes", async () => {
    for (const why of ["output", "timeout"] as const) {
      const pidFile = join(dir(), "pid");
      // Escaped into a session of its own, two processes write 64 KiB at a time, one to each pipe,
      // as fast as they can, until their pipe is gone.
      const flood = `perl -MPOSIX -e 'POSIX::setsid(); my $b = "x" x 65536; my $err = fork(); open(my $f, ">", "${pidFile}.tmp"); print $f $$; close $f; rename("${pidFile}.tmp", "${pidFile}") if $err; while (1) { syswrite($err ? STDOUT : STDERR, $b) or exit }' & while [ ! -e ${pidFile} ]; do sleep 0.01; done; ${why === "output" ? "exit 0" : "sleep 30"}`;
      let taken = 0;
      const take = (chunk: Buffer) => {
        taken += chunk.length;
      };
      const ended = await Child.run({
        file: "sh",
        args: ["-c", flood],
        cwd: dir(),
        env: { PATH: process.env.PATH ?? "" },
        // The output bound: 1 MiB.
        budget: Budget.of("sh", {
          bytes: why === "output" ? 1024 * 1024 : Number.MAX_SAFE_INTEGER,
          entries: 0,
          ms: why === "output" ? 30_000 : 300,
        }),
        stdout: take,
        stderr: take,
      });
      using _ = escaped(pidFile);
      if (ended._tag !== "Cut") throw new Error("not cut");
      expect(ended).toMatchObject({ why, left: "held" });
      // Every byte read before the cut was taken, and none after: no callback once cut; and
      // none past the budget.
      expect(taken, why).toBe(ended.before);
      if (why === "output") expect(taken).toBeLessThanOrEqual(1024 * 1024);
      // Two pipes, each giving fewer than DRAIN_MAX + READ_MAX once cut.
      expect(ended.read - ended.before, why).toBeLessThan(2 * (Child.DRAIN_MAX + Child.READ_MAX));
    }
  });

  it("holds the end of a stream of 4-byte characters whole, wherever its window starts", () => {
    for (let suffix = 0; suffix < 4; suffix++) {
      const text = `${"\u{1F600}".repeat(3_000)}${"a".repeat(suffix)}`;
      const h = Child.held(Git.STDERR_KEPT);
      h.add(Buffer.from(text, "utf8"));
      const kept = h.text();
      expect(kept.startsWith("\uFFFD"), `suffix ${suffix}`).toBe(false);
      expect(text.endsWith(kept), `suffix ${suffix}`).toBe(true);
      expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(Git.STDERR_KEPT);
      expect(Buffer.byteLength(kept)).toBeGreaterThan(Git.STDERR_KEPT - 4);
    }
  });

  it("leaves no timer behind once it has answered: its process exits at once", () => {
    // A process of its own runs it, so the measure is when that process can exit.
    const probe = join(dir(), "probe.ts");
    const child = new URL("../../src/child.ts", import.meta.url).pathname;
    const budget = new URL("../../src/budget.ts", import.meta.url).pathname;
    writeFileSync(
      probe,
      `import * as Child from ${JSON.stringify(child)};
const t0 = performance.now();
import * as Budget from ${JSON.stringify(budget)};
const ended = await Child.run({ file: "sh", args: ["-c", "sleep 30"], cwd: "/tmp", env: { PATH: process.env.PATH ?? "" }, budget: Budget.of("sh", { bytes: 1, entries: 0, ms: 100 }), stdout: () => {}, stderr: () => {} });
const at = performance.now() - t0;
process.on("exit", () => console.log(JSON.stringify({ tag: ended._tag, after: performance.now() - t0 - at })));`,
    );
    const got = JSON.parse(execFileSync(process.execPath, [probe], { encoding: "utf8" }));
    expect(got.tag).toBe("Cut");
    expect(got.after).toBeLessThan(Child.GRACE_MS / 2);
  });

  it("a group that is still there stays counted for the way out", async () => {
    const { child, group: started } = Group.spawn("sleep", ["30"], {
      cwd: dir(),
      env: { PATH: process.env.PATH ?? "" },
      stdin: "ignore",
    });
    const group = Option.getOrThrow(started);
    Group.track(group);
    Group.untrack(group);
    Group.stopAll();
    await new Promise((done) => child.once("exit", done));
    expect(child.signalCode).toBe("SIGKILL");
    await group.proof?.closed;
    Group.untrack(group);
    expect(Group.running().has(group)).toBe(false);
  });

  it("says nothing is left when its group took all it started", async () => {
    const e = await failure(
      Git.run({ cwd: dir(), args: fixed("fetch"), timeoutMs: 200 }, fakeGit("sleep 30 & sleep 30")),
    );
    expect(e.left).toBe("none");
    expect(e.message).toBe("git fetch: no result after 0.2s");
  });

  it("is among the groups stopped at once on the job program's way out, while it runs", async () => {
    const running = failure(Git.run({ cwd: dir(), args: fixed("gc") }, fakeGit("sleep 30")));
    await new Promise((r) => setTimeout(r, 300));
    const group = [...Group.running()].at(-1);
    expect(group).toBeDefined();
    Group.stopAll();
    expect((await running).reason).toBe("signal");
    expect(Group.exists(group as Group.Group)).toBe(false);
    expect(Group.running().size).toBe(0);
  });

  it("takes input bigger than a pipe holds, from a git that reads none of it", async () => {
    const input = Buffer.alloc(8 * 1024 * 1024, 120);
    for (let i = 0; i < 5; i++) {
      const got = await Git.run({ cwd: dir(), args: fixed("apply"), input }, fakeGit("exit 0"));
      expect(got.code).toBe(0);
    }
  });
});

describe("git's message: its end, at most STDERR_KEPT bytes of whole characters", () => {
  const said = async (printf: string) =>
    (await failure(Git.run({ cwd: dir(), args: fixed("log") }, fakeGit(`${printf} >&2; exit 1`))))
      .stderr;
  const bytes = (s: string) => Buffer.byteLength(s, "utf8");

  it("decodes as the Rust does, with what is not UTF-8 as U+FFFD", async () => {
    expect(await said("printf 'a\\342\\202Ab\\377'")).toBe("a\uFFFDAb\uFFFD");
  });

  // Keeps at most STDERR_KEPT bytes of stderr, with NUL as U+FFFD.
  it("keeps NULs as U+FFFD and still no more than its bound", async () => {
    const s = await said(`head -c ${Git.STDERR_KEPT} /dev/zero`);
    expect(bytes(s)).toBeLessThanOrEqual(Git.STDERR_KEPT);
    expect(s).toBe("\uFFFD".repeat(Math.floor(Git.STDERR_KEPT / 3)));
  });

  it("never starts in the middle of a character", async () => {
    const s = await said(
      `printf a; i=0; while [ $i -lt 2000 ]; do printf '\\342\\202\\254'; i=$((i+1)); done`,
    );
    expect(bytes(s)).toBeLessThanOrEqual(Git.STDERR_KEPT);
    expect(s).toBe("€".repeat(Math.floor(Git.STDERR_KEPT / 3)));
  });

  it("holds no more than twice its bound of what git says, however much", () => {
    const held = Child.held(Git.STDERR_KEPT);
    for (let i = 0; i < 1_000; i++) held.add(Buffer.alloc(1_000, 97));
    expect(held.size()).toBeLessThanOrEqual(Git.STDERR_KEPT * 2);
    expect(held.text()).toBe("a".repeat(Git.STDERR_KEPT));
  });
});
