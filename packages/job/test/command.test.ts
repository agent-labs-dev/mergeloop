// The verify commands' runner: `job.rs`'s `run_command`, held to what it keeps of the same
// commands (`commands.rust.jsonl`, from `crates/mergepatrol/src/job/fixtures.rs`).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Group from "../src/agent/group.ts";
import * as Child from "../src/child.ts";
import * as Command from "../src/command.ts";
import * as Job from "../src/job.ts";
import { escaped, escapes } from "./escapes.ts";
import { runs as alive } from "./runs.ts";

const fixtures = new URL("./fixtures/", import.meta.url).pathname;
const dir = () => mkdtempSync(join(tmpdir(), "command-"));

describe("a command, against what the Rust keeps of it", () => {
  it("passes, fails, runs not, and keeps the same tail as the Rust", async () => {
    const rust = readFileSync(join(fixtures, "commands.rust.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as { cmd: string });
    expect(rust.length).toBeGreaterThan(10);
    for (const r of rust) {
      const ran = await Command.run(dir(), r.cmd);
      expect({
        cmd: r.cmd,
        passed: ran.passed,
        timed_out: ran.timedOut,
        not_run: ran.notRun,
        tail: ran.tail,
      }).toEqual(r);
    }
  }, 60_000);
});

describe("a command", () => {
  // `job.rs`'s own tests, by name.
  it("what_a_command_starts_stops_with_it", async () => {
    const d = dir();
    const ran = await Command.run(d, "(sleep 1; touch late) >/dev/null 2>&1 & exit 1");
    expect(ran.passed).toBe(false);
    await new Promise((r) => setTimeout(r, 2_000));
    expect(existsSync(join(d, "late"))).toBe(false);
  });

  // The next command, or the bundle, starts only once its group is gone, as `group.rs` waits.
  it("answers only once what it started is gone, however fast it exits", async () => {
    for (let i = 0; i < 100; i++) {
      const d = dir();
      await Command.run(
        d,
        `sh -c 'echo $$ > pid; exec sleep 30' >/dev/null 2>&1 & while [ ! -s pid ]; do :; done; exit 0`,
      );
      expect(alive(Number(readFileSync(join(d, "pid"), "utf8")))).toBe(false);
    }
  }, 60_000);

  it("a_commands_output_is_kept_short_however_long_its_lines", async () => {
    const ran = await Command.run(dir(), "yes é | head -n 50000 | tr -d '\\n'; exit 1");
    expect(ran.passed).toBe(false);
    expect(Buffer.byteLength(ran.tail)).toBeLessThanOrEqual(Command.TAIL_BYTES);
    expect(ran.tail.endsWith("é")).toBe(true);
  });

  it("a_commands_binary_output_is_kept_as_text", async () => {
    expect((await Command.run(dir(), "printf 'a\\000b\\377c'; exit 1")).tail).toBe("a�b�c");
  });

  // Live memory, in a process of its own that collects its garbage before each look. V8 frees a
  // dead buffer's memory on another thread unless told not to, so a busy machine would count
  // buffers already dead: under load here, 2.4 MB with it and 0.4 MB without.
  it("keeps the end of 200 MiB of output without holding it", () => {
    const probe = join(fixtures, "command-memory.ts");
    const flags = ["--expose-gc", "--no-concurrent-array-buffer-sweeping"];
    const { most, tail } = JSON.parse(
      execFileSync(process.execPath, [...flags, probe, dir()], { encoding: "utf8" }),
    ) as { most: number; tail: string };
    expect(tail).toBe("\nthe end");
    expect(most).toBeLessThan(4 * 1024 * 1024);
  }, 60_000);

  it("is cut off past the bytes its budget reads, and fails saying so", async () => {
    const started = performance.now();
    const ran = await Command.run(dir(), "yes; touch never", 30_000, 1024 * 1024);
    expect(ran).toEqual({
      passed: false,
      timedOut: false,
      notRun: false,
      tail: "`yes; touch never` printed more than 1 MiB",
      left: "none",
    });
    expect(performance.now() - started).toBeLessThan(5_000);
    // Far more than any command's suite prints, and more than the 200 MiB above.
    expect(Command.VERIFY_OUTPUT_MAX).toBe(1024 * 1024 * 1024);
    // Said in the unit it is a whole number of, as its owner reads it.
    expect([1 << 30, 1 << 20, 1 << 10, 1000, 3 << 20, 1536, 0].map(Command.size)).toEqual([
      "1 GiB",
      "1 MiB",
      "1 KiB",
      "1000 bytes",
      "3 MiB",
      "1536 bytes",
      "0 bytes",
    ]);
  });

  it("is cut off at its timeout, with what it started, and says so", async () => {
    const d = dir();
    const started = performance.now();
    const ran = await Command.run(d, "(sleep 2; touch late) & sleep 30", 300);
    expect(ran).toEqual({
      passed: false,
      timedOut: true,
      notRun: false,
      tail: "`(sleep 2; touch late) & sleep 30` timed out after 0.3s",
      left: "none",
    });
    expect(performance.now() - started).toBeLessThan(5_000);
    await new Promise((r) => setTimeout(r, 2_500));
    expect(existsSync(join(d, "late"))).toBe(false);
  });

  it("ends once the command does, though something it started holds its output open", async () => {
    const started = performance.now();
    const ran = await Command.run(dir(), "echo up; sleep 30 & exit 0");
    expect(ran.passed).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("answers at its timeout though what it started escaped its group and holds its output", async () => {
    const d = dir();
    const pidFile = join(d, "pid");
    const started = performance.now();
    const ran = await Command.run(d, `${escapes(pidFile)}; exit 0`, 500);
    using left = escaped(pidFile);
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(ran).toEqual({
      passed: false,
      timedOut: true,
      notRun: false,
      tail: `\`${escapes(pidFile)}; exit 0\` timed out after 0.5s`,
      left: "held",
    });
    expect(alive(left.pid)).toBe(true);
  });

  it("is among the groups stopped at once on the job program's way out, while it runs", async () => {
    const running = Command.run(dir(), "sleep 30", 60_000);
    await new Promise((r) => setTimeout(r, 300));
    const group = [...Group.running()].at(-1);
    expect(group).toBeDefined();
    Group.stopAll();
    expect((await running).passed).toBe(false);
    // None of it can run: a process killed may stay a zombie, still signalled, until PID 1 reaps it.
    expect(Group.alive(group as Group.Group)).toBe(false);
    expect(Group.running().size).toBe(0);
  });

  it("is given none of the job program's secrets", async () => {
    const saved = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghs_secret";
    try {
      expect((await Command.run(dir(), 'echo "${GITHUB_TOKEN-none}"; exit 1')).tail).toBe("none");
    } finally {
      if (saved === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = saved;
    }
  });

  it("runs from the repository's root, with nothing on stdin", async () => {
    const d = realpathSync(dir());
    expect((await Command.run(d, "pwd; cat; exit 1")).tail).toBe(d);
  });
});

describe("the verify commands, after the agent's work", () => {
  const spec = (verify: Array<string>) =>
    ({ verify }) as unknown as Parameters<typeof Job.verify>[0];

  it("each run in turn, with an event, and the first that fails ends it as the Rust says", async () => {
    const events: Array<{ kind: string; message: string }> = [];
    const d = dir();
    await expect(
      Job.verify(
        spec(["true", "echo out; echo err >&2; exit 3", "touch never"]),
        d,
        "the resolution",
        events,
      ),
    ).rejects.toThrow(
      "`echo out; echo err >&2; exit 3` failed after the resolution:\n```\nout\nerr\n```",
    );
    expect(events).toEqual([
      { kind: "verify", message: "true" },
      { kind: "verify", message: "echo out; echo err >&2; exit 3" },
    ]);
    expect(existsSync(join(d, "never"))).toBe(false);
  });

  it("says a command timed out", async () => {
    await expect(Job.verify(spec(["sleep 30"]), dir(), "the fix", [], 200)).rejects.toThrow(
      /^`sleep 30` timed out$/,
    );
  });

  it("says in its log what a command left running, and keeps the result the Rust's", async () => {
    const d = dir();
    const pidFile = join(d, "pid");
    const said: Array<string> = [];
    const log = vi.spyOn(console, "error").mockImplementation((m: string) => void said.push(m));
    try {
      await expect(
        Job.verify(spec([`${escapes(pidFile)}; exit 0`]), d, "the fix", [], 500),
      ).rejects.toThrow(/ timed out$/);
    } finally {
      log.mockRestore();
    }
    using _ = escaped(pidFile);
    expect(said.at(-1)).toBe(
      `verify: \`${escapes(pidFile)}; exit 0\`; something it started still held its output, and is left running`,
    );
  });

  it("passes with none, or all passing", async () => {
    await expect(Job.verify(spec([]), dir(), "x", [])).resolves.toBeUndefined();
    await expect(Job.verify(spec(["true", "exit 0"]), dir(), "x", [])).resolves.toBeUndefined();
  });
});

describe("what a command left running", () => {
  it("is said for a group that did not stop, as for output something still held; nothing else", () => {
    expect(Child.leftSaid("none")).toBe("");
    expect(Child.leftSaid("held")).toBe(
      "; something it started still held its output, and is left running",
    );
    expect(Child.leftSaid("group")).toBe("; its process group did not stop, and is left running");
  });
});
