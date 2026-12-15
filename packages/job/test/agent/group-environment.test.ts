// The holder adds nothing to the command's output and takes nothing from its environment. For
// environments generated over every class of value, every name an environment may hold, locales
// installed, not installed and malformed, and with and without Perl's own variables: what the
// command writes on stdout and stderr, the environment it sees and how it ended are what Node's
// own spawn of the same command gives, byte for byte.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Group from "../../src/agent/group.ts";

/** The command: its environment, sorted, as JSON on stdout; a fixed line on stderr; exit 3. */
const SCRIPT = [
  "const e = Object.entries(process.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));",
  "process.stdout.write(JSON.stringify(e));",
  'process.stderr.write("the command\'s own\\n");',
  "process.exitCode = 3;",
].join(" ");

/** What Node's own spawn of the command gives with `env`. */
const truth = (env: Record<string, string>) => {
  const r = spawnSync(process.execPath, ["-e", SCRIPT], { cwd: tmpdir(), env });
  return { stdout: r.stdout, stderr: r.stderr, code: r.status, signal: r.signal };
};

/**
 * How long a command that exits at once may take, through its holder, to be reported over: far
 * past a holder's few milliseconds, so only a holder that never runs the command misses it.
 */
const DEADLINE_MS = 10_000;

/** What the command gives through its group's holder with `env`; the group stopped after. */
const held = async (env: Record<string, string>, args = ["-e", SCRIPT]) => {
  const { child, group, exited } = Group.spawn(process.execPath, args, {
    cwd: tmpdir(),
    env,
    stdin: "ignore",
  });
  const closed = new Promise<void>((done) => child.once("close", () => done()));
  const out: Array<Buffer> = [];
  const err: Array<Buffer> = [];
  child.stdout?.on("data", (b: Buffer) => out.push(b));
  child.stderr?.on("data", (b: Buffer) => err.push(b));
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((done) => {
    timer = setTimeout(() => done("late"), DEADLINE_MS);
  });
  const ended = await Promise.race([exited, late]);
  clearTimeout(timer);
  if (Option.isSome(group)) await Group.stop(group.value);
  if (ended === "late") {
    child.kill("SIGKILL");
    throw new Error(`the holder had not run the command after ${DEADLINE_MS} ms`);
  }
  await closed;
  return {
    stdout: Buffer.concat(out),
    stderr: Buffer.concat(err),
    code: ended.code,
    signal: ended.signal,
    pid: child.pid,
  };
};

/** Every class of byte a value may hold, but the NUL: each class a few variables. */
const VALUES: ReadonlyArray<[string, Record<string, string>]> = [
  ["plain", { A: "value" }],
  ["empty", { A: "", B: "" }],
  ["newlines", { A: "one\ntwo\r\nthree\n" }],
  ["equals signs", { A: "=", B: "a=b=c", C: "==" }],
  ["quotes and a shell's specials", { A: `'"\`$(x)\${y}\\;|&<>*?![]{}~#` }],
  ["spaces and tabs", { A: " \t lead and trail \t " }],
  [
    "control bytes",
    { A: Array.from({ length: 31 }, (_, i) => String.fromCharCode(i + 1)).join("") },
  ],
  ["UTF-8 of two, three and four bytes", { A: "é ü 漢字 𝄞 🎉" }],
  ["a lone surrogate, which UTF-8 cannot hold", { A: "a\ud800b", B: "\udfff" }],
  ["a value of 100 KiB", { A: "x".repeat(100 * 1024) }],
  [
    "many variables",
    Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`V${i}`, `${i}`])),
  ],
  ["a NUL-like escape that is text", { A: "\\0 and \\x00" }],
  ["Perl's syntax", { A: "%ENV; $0; @ARGV; `id`; exit 1" }],
  ["a value like a length line", { A: "12\nB=C" }],
];

/** Names an environment may hold: odd bytes, an `=` (read up to it), empty, starting with a digit. */
const NAMES: Record<string, string> = {
  "a.b": "1",
  "with space": "2",
  ü: "3",
  "x-y": "4",
  "1digit": "5",
  "A=B": "6",
  "": "7",
  lower: "8",
};

/** Locale names: none, installed everywhere, installed on most, not installed, malformed. */
const LOCALES: ReadonlyArray<string | undefined> = [
  undefined,
  "C",
  "en_US.UTF-8",
  "xx_YY.UTF-8",
  "@@!!",
  "en_US.UTF-8@=\n",
];

/** Perl's own variables, set as a job's could: each would change Perl, were the holder to see it. */
const PERL: Record<string, string> = {
  PERL5LIB: "/nowhere",
  PERL5OPT: "-Mno::such::module",
  PERLIO: ":crlf",
  PERL_UNICODE: "SDA",
};

const BASE = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

const CASES = VALUES.flatMap(([what, values]) =>
  LOCALES.flatMap((locale) =>
    [false, true].map((perl) => ({
      label: `${what}, locale ${JSON.stringify(locale)}${perl ? ", Perl's variables" : ""}`,
      env: {
        ...BASE,
        ...values,
        ...(locale === undefined ? {} : { LANG: locale, LC_ALL: locale, LC_CTYPE: locale }),
        ...(perl ? PERL : {}),
      },
    })),
  ),
);

/** Each of `cases`, a few at a time. */
const each = async <A>(cases: ReadonlyArray<A>, f: (a: A) => Promise<void>) => {
  for (let i = 0; i < cases.length; i += 4) await Promise.all(cases.slice(i, i + 4).map(f));
};

describe("the holder, whatever the command's environment", () => {
  it("runs the command at once: one that exits is over well inside its deadline", async () => {
    const got = await held(BASE, ["-e", "process.exitCode = 4"]);
    expect(got).toMatchObject({ code: 4, signal: null });
  });

  it("adds nothing to the command's output, takes nothing from its environment, and reports its exit", async () => {
    const wrong: Array<string> = [];
    const cases = [...CASES, { label: "odd names", env: { ...BASE, ...NAMES } }];
    await each(cases, async ({ label, env }) => {
      const want = truth(env);
      const got = await held(env);
      if (!got.stdout.equals(want.stdout)) wrong.push(`${label}: stdout differs`);
      if (!got.stderr.equals(want.stderr))
        wrong.push(`${label}: stderr ${JSON.stringify(got.stderr.toString().slice(0, 120))}`);
      if (got.code !== want.code || got.signal !== want.signal)
        wrong.push(`${label}: ended ${got.code}/${got.signal}, not ${want.code}/${want.signal}`);
    });
    expect(wrong).toEqual([]);
    expect(cases.length).toBeGreaterThan(150);
  }, 300_000);

  it("refuses a NUL in a name or a value, as Node's spawn refuses it, starting nothing", () => {
    const envs: ReadonlyArray<Record<string, string>> = [{ A: "a\0b" }, { "A\0B": "c" }];
    for (const env of envs) {
      const node = (() => {
        try {
          spawnSync(process.execPath, ["-e", ""], { env });
        } catch (e) {
          return (e as NodeJS.ErrnoException).code;
        }
      })();
      expect(node).toBe("ERR_INVALID_ARG_VALUE");
      expect(() =>
        Group.spawn(process.execPath, ["-e", ""], { cwd: tmpdir(), env, stdin: "ignore" }),
      ).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_VALUE" }));
    }
  });

  it("runs no command whose environment is past what execve takes: it exits 127, writing nothing", async () => {
    // Past Linux's 128 KiB for one entry and 2 MiB in all, and macOS's 1 MiB in all.
    const got = await held({ ...BASE, A: "x".repeat(4 * 1024 * 1024) });
    expect(got).toMatchObject({ code: 127, signal: null });
    expect(got.stdout.length + got.stderr.length).toBe(0);
  });

  it("puts nothing of the environment in the holder's arguments, nor, on Linux, its own environment", async () => {
    const secret = "a-value-that-must-stay-secret";
    const sleeping = Group.spawn("/bin/sleep", ["30"], {
      cwd: tmpdir(),
      env: { ...BASE, TOKEN: secret },
      stdin: "ignore",
    });
    try {
      // Once the command runs: its holder has read the environment.
      let line = "";
      for (let i = 0; i < 100 && !line.includes("sleep"); i++) {
        await new Promise((done) => setTimeout(done, 20));
        line = execFileSync("ps", [
          "-ww",
          "-o",
          "command=",
          "-p",
          String(sleeping.child.pid),
        ]).toString();
      }
      expect(line).toContain("perl");
      expect(line).not.toContain(secret);
      if (process.platform === "linux")
        expect(readFileSync(`/proc/${sleeping.child.pid}/environ`).length).toBe(0);
    } finally {
      if (Option.isSome(sleeping.group)) await Group.stop(sleeping.group.value);
    }
  });

  it("runs nothing when its pipe closes before the whole environment is read: it exits 125", async () => {
    const dir = mkdtempSync(join(tmpdir(), "holder-"));
    const marker = join(dir, "ran");
    // Every proper start of what the holder is sent, for an empty environment and fuller ones;
    // then a length line that is no length.
    const environments: ReadonlyArray<Record<string, string>> = [
      {},
      { A: "b" },
      { A: "b", C: "1\n2", "": "=" },
    ];
    const cut = environments.flatMap((env) => {
      const whole = Group.environmentOf(env);
      return Array.from({ length: whole.length }, (_, n) => whole.subarray(0, n));
    });
    const noLength = ["x\n", "\n", "-1\n", " 1\n", "1 \n", "0x1\n", "1\r\nA"].map((s) =>
      Buffer.from(s),
    );
    expect(cut.map(String)).toContain("0");
    for (const sent of [...cut, ...noLength]) {
      const holder = spawn(
        "/usr/bin/perl",
        ["-e", Group.HOLDER, "--", "/bin/sh", "-c", `echo ran > ${marker}`],
        { env: {}, stdio: ["ignore", "pipe", "pipe", "pipe"] },
      );
      const pipe = holder.stdio[3] as Writable;
      pipe.on("error", () => {});
      pipe.end(sent);
      const code = await new Promise<number | null>((done) => holder.once("exit", done));
      expect(code, JSON.stringify(String(sent))).toBe(125);
      expect(existsSync(marker), JSON.stringify(String(sent))).toBe(false);
    }
  });
});
