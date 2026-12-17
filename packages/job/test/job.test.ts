// The rebase job, against the Rust's: each scenario of `fixtures/job/scenarios.json` runs on its
// fixture repository with the commit time fixed, and must leave the result file the Rust binary
// leaves, byte for byte, and a bundle of the same commits (`crates/mergepatrol/tests/job_fixtures.rs`).
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { JobSpec } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";
import * as Budget from "../src/budget.ts";
import * as Job from "../src/job.ts";

const fixtures = new URL("./fixtures/", import.meta.url).pathname;
const read = (p: string) => JSON.parse(readFileSync(join(fixtures, p), "utf8"));
const git = (cwd: string, ...args: Array<string>) => execFileSync("git", args, { cwd }).toString();

/** The git the tests run, put on a scenario's PATH alone. */
const GIT = execFileSync("sh", ["-c", "command -v git"]).toString().trim();

/** The commit time of every commit a job makes here: the Rust check's own. */
const COMMIT_TIME = "1700500000 +0000";

type Scenario = {
  name: string;
  repo: string;
  spec: Record<string, unknown>;
  /** The fake CLI's script, and its name: `claude` unless it says. */
  agent?: string;
  cli?: string;
};

/** The spec of a scenario, as the Rust check builds it. */
/**
 * The Rust passes the prompt as an argument: Claude's after `-p`, Codex's last. Ours goes on stdin
 * (differs on purpose: one argument is bounded by the kernel). Each recorded fake reads the prompt
 * where the Rust put it, so this puts it back there first, byte for byte.
 */
const ARGV: Record<string, string> = {
  claude: 'p=$(cat; printf x); p=${p%x}\nshift\nset -- -p "$p" "$@"\n',
  codex:
    'p=$(cat; printf x); p=${p%x}\nn=$#; i=0\nfor a; do i=$((i+1)); [ "$i" -eq "$n" ] && a=$p; set -- "$@" "$a"; done\nshift "$n"\n',
};
const specOf = (repos: Record<string, Record<string, string>>, sc: Scenario, bundle: string) => {
  const commits = repos[sc.repo] as Record<string, string>;
  const at = (v: unknown) => (typeof v === "string" && commits[v] !== undefined ? commits[v] : v);
  const spec: Record<string, unknown> & { resolver: Record<string, unknown> } = {
    repo: "o/r",
    clone_url: bundle,
    token: "",
    head_ref: "refs/heads/pr",
    head_sha: commits.pr,
    trunk: "main",
    trunk_sha: commits.main,
    base_ref: null,
    upstream: null,
    pr_title: "t",
    pr_body: "",
    verify: [],
    leave_conflicts: false,
    resolver: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "medium",
      timeout_secs: 60,
      max_turns: 5,
      api: null,
      settings_url: "https://mergeloop.test/acme/settings",
    },
    task: { type: "rebase" },
    update: "rebase",
  };
  for (const [k, v] of Object.entries(sc.spec)) {
    if (["provider", "settings_url", "api", "model", "timeout_secs", "max_turns"].includes(k))
      spec.resolver[k] = v;
    else if (k === "trunk_sha" || k === "upstream" || k === "head_sha") spec[k] = at(v);
    else spec[k] = v;
  }
  return Schema.decodeUnknownSync(JobSpec)(spec);
};

/** What a bundle holds, as the Rust check reads it. */
const bundleOf = (tmp: string, fixture: string, file: string) => {
  const check = join(tmp, "check");
  git(tmp, "clone", "-q", fixture, "check");
  git(check, "fetch", "-q", file, "+refs/heads/result:refs/result");
  const verify = git(check, "bundle", "verify", file).split("\n");
  const rest = verify.slice(verify.findIndex((l) => l.startsWith("The bundle requires")) + 1);
  const end = rest.findIndex((l) => l.startsWith("The bundle"));
  const requires = rest.slice(0, end < 0 ? undefined : end).map((l) => l.trim());
  const log = git(
    check,
    "log",
    "--format=%H %T %P%x00%an <%ae> %ad%x00%cn <%ce> %cd%x00%B%x01",
    "--date=raw",
    "refs/result",
    `^${requires[0] ?? "HEAD"}`,
  );
  return {
    commits: log
      .split("\u0001")
      .map((c) => c.trimStart())
      .filter((c) => c !== ""),
    heads: git(check, "bundle", "list-heads", file),
    requires,
  };
};

describe("the job, against the Rust binary", () => {
  it("leaves the Rust's result and review files, byte for byte, and a bundle of the same commits", async () => {
    const repos = read("git/repos.json");
    const scenarios = read("job/scenarios.json") as Array<Scenario>;
    const rust = readFileSync(join(fixtures, "job/job.rust.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map(
        (l) => JSON.parse(l) as { name: string; result: string; bundle: unknown; review?: string },
      );
    expect(rust.map((r) => r.name)).toEqual(scenarios.map((s) => s.name));
    const saved = { ...process.env };
    process.env.GIT_AUTHOR_DATE = COMMIT_TIME;
    process.env.GIT_COMMITTER_DATE = COMMIT_TIME;
    try {
      for (const [i, sc] of scenarios.entries()) {
        const tmp = realpathSync(mkdtempSync(join(tmpdir(), "job-fix-")));
        process.env.HOME = tmp;
        const fixture = join(fixtures, "git/repos", `${sc.repo}.bundle`);
        // Served as GitHub serves it: a fetch gets what its refspecs reach, not every object.
        git(tmp, "clone", "-q", "--mirror", fixture, "origin.git");
        const out = join(tmp, "out");
        // The scenario's agent, a fake CLI, and git, on a PATH with no real agent on it.
        const bin = join(tmp, "bin");
        mkdirSync(bin);
        symlinkSync(GIT, join(bin, "git"));
        if (sc.agent !== undefined) {
          const name = sc.cli ?? "claude";
          const cli = join(bin, name);
          writeFileSync(cli, `#!/bin/sh\n${ARGV[name]}${sc.agent.replaceAll("$BIN", bin)}`);
          chmodSync(cli, 0o755);
        }
        process.env.PATH = `${bin}:/usr/bin:/bin`;
        await Job.runTo(specOf(repos, sc, join(tmp, "origin.git")), out);
        const result = readFileSync(join(out, "result.json"), "utf8");
        const bundled = join(out, "result.bundle");
        const bundle = existsSync(bundled) ? bundleOf(tmp, fixture, bundled) : null;
        expect(result, sc.name).toBe(rust[i]?.result);
        expect(bundle, sc.name).toEqual(rust[i]?.bundle);
        const reviewed = join(out, "review.json");
        const review = existsSync(reviewed) ? readFileSync(reviewed, "utf8") : undefined;
        expect(review, sc.name).toBe(rust[i]?.review);
      }
    } finally {
      process.env = saved;
    }
  }, 120_000);
});

describe("the rebase job", () => {
  const repos = read("git/repos.json");
  const base = (more: Record<string, unknown>) =>
    specOf(
      repos,
      { name: "", repo: "linear", spec: more },
      join(fixtures, "git/repos/linear.bundle"),
    );
  const outcomeOf = async (spec: ReturnType<typeof base>) => {
    const out = join(realpathSync(mkdtempSync(join(tmpdir(), "job-unit-"))), "out");
    await Job.runTo(spec, out);
    return JSON.parse(readFileSync(join(out, "result.json"), "utf8")).outcome;
  };

  it("takes each path it is given from where its caller is: its checkout, its output, its clone URL", async () => {
    const here = mkdtempSync(join(process.cwd(), "job-relative-"));
    const rel = (p: string) => relative(process.cwd(), p);
    try {
      const spec = { ...base({}), clone_url: rel(join(fixtures, "git/repos/linear.bundle")) };
      const events: Parameters<typeof Job.run>[3] = [];
      mkdirSync(join(here, "out"));
      await Job.run(spec, rel(join(here, "checkout")), rel(join(here, "out")), events);
      expect(events.at(-1)?.kind).toBe("rebased");
      expect(existsSync(join(here, "out", "result.bundle"))).toBe(true);
      expect(git(join(here, "checkout"), "remote", "get-url", "origin").trim()).toBe(
        join(fixtures, "git/repos/linear.bundle"),
      );
    } finally {
      rmSync(here, { recursive: true, force: true });
    }
  });

  it("keeps a clone URL that is a URL as it is", async () => {
    const here = realpathSync(mkdtempSync(join(tmpdir(), "job-url-")));
    const url = `file://${join(here, "none.git")}`;
    await expect(
      Job.run({ ...base({}), clone_url: url }, join(here, "checkout"), here, []),
    ).rejects.toThrow(/^git fetch: /);
    expect(git(join(here, "checkout"), "remote", "get-url", "origin").trim()).toBe(url);
  });

  it("says a task it does not run yet is not part of it yet", async () => {
    expect(
      await outcomeOf(
        base({
          task: {
            type: "question",
            finding: { title: "t", confidence: 80, lean: "change", finding: "f" },
            question: "Why?",
            sent_back: false,
          },
        }),
      ),
    ).toEqual({
      type: "failed",
      reason: "a question job is not part of this job program yet",
    });
  });

  it("leaves, for a task it refuses, a failed result and nothing a completed job leaves", async () => {
    const finding = { title: "t", confidence: 80, lean: "change", finding: "f" };
    for (const task of [{ type: "question", finding, question: "Why?", sent_back: false }]) {
      const out = join(realpathSync(mkdtempSync(join(tmpdir(), "job-refused-"))), "out");
      await Job.runTo(base({ task }), out);
      // No bundle, no review, no answer: only the result, which says it failed.
      expect(readdirSync(out)).toEqual(["result.json"]);
      expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8"))).toEqual({
        outcome: {
          type: "failed",
          reason: `a ${task.type} job is not part of this job program yet`,
        },
        events: [],
      });
    }
  });

  it("writes a result whatever fails, the fetch included", async () => {
    const outcome = await outcomeOf({
      ...base({}),
      clone_url: join(tmpdir(), "no-such-repository"),
    });
    expect(outcome.type).toBe("failed");
    expect(outcome.reason).toMatch(/^git fetch: /);
  });

  it("refuses a spec it must refuse before it makes a checkout or a connection", async () => {
    const connections: Array<Socket> = [];
    const server = createServer((c) => void connections.push(c));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/r.git`;
    try {
      for (const [more, reason] of [
        [{ token: "ghs_x" }, "the job was given a token: the gate adds the fetch's credential"],
        [
          { head_ref: "refs/heads/a:refs/heads/b" },
          'git: refused a refspec of that ref: "refs/heads/a:refs/heads/b"',
        ],
        [{ trunk: "*" }, 'git: refused a refspec of that ref: "refs/heads/*"'],
        [{ head_sha: "--all" }, 'git: refused an argument it would read as an option: "--all"'],
        [{ trunk_sha: "--all" }, 'git: refused an argument it would read as an option: "--all"'],
        [{ upstream: "^main" }, 'git: refused an argument it would read as an exclusion: "^main"'],
        [
          {
            task: {
              type: "question",
              finding: { title: "t", confidence: 80, lean: "change", finding: "f" },
              question: "Why?",
              sent_back: false,
            },
          },
          "a question job is not part of this job program yet",
        ],
      ] as const) {
        expect(await outcomeOf({ ...base(more), clone_url: url }), reason).toEqual({
          type: "failed",
          reason,
        });
      }
      expect(await outcomeOf({ ...base({ token: "ghs_x" }), clone_url: "--mirror" })).toEqual({
        type: "failed",
        reason: "the job was given a token: the gate adds the fetch's credential",
      });
      expect(await outcomeOf({ ...base({}), clone_url: "--mirror" })).toEqual({
        type: "failed",
        reason: 'git: refused an argument it would read as an option: "--mirror"',
      });
    } finally {
      server.close();
    }
    expect(connections.length).toBe(0);
  });

  it("runs in a checkout of its own, whatever an earlier run left", async () => {
    // Where a job of this process once ran, left as a crash leaves it.
    const left = join(tmpdir(), `mergepatrol-job-${process.pid}`);
    execFileSync("git", ["init", "-q", left]);
    execFileSync("git", ["-C", left, "remote", "add", "origin", "/nowhere"]);
    try {
      const outcomes = await Promise.all([outcomeOf(base({})), outcomeOf(base({}))]);
      expect(outcomes).toEqual([{ type: "done" }, { type: "done" }]);
    } finally {
      rmSync(left, { recursive: true, force: true });
    }
  });

  /** The marker check's budget, with `bounds` in place of its own, its time `ms` from now. */
  const markerScan = (bounds: Partial<Budget.Bounds>, ms: number = Job.MARKER_READ.ms) =>
    Budget.of("the marker check", { ...Job.MARKER_READ, ...bounds, ms });

  it("finds a conflict marker only at a line's start, wherever the reads of the file fall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-markers-"));
    const at = (name: string, text: string | Buffer) => {
      writeFileSync(join(dir, name), text);
      return Job.markersIn(dir, name);
    };
    expect(await at("first", "<<<<<<< HEAD\nx\n")).toBe(true);
    expect(await at("closing", "a\n>>>>>>> pr\nb\n")).toBe(true);
    expect(await at("crlf", "a\r\n<<<<<<< HEAD\r\n")).toBe(true);
    expect(await at("no-space", "a\n<<<<<<<\n>>>>>>>\n")).toBe(false);
    expect(await at("inside", "a <<<<<<< b\nc >>>>>>> d\n")).toBe(false);
    expect(await at("separator", "a\n=======\nb\n")).toBe(false);
    expect(await at("empty", "")).toBe(false);
    // A marker across the end of one read and the start of the next, at each place it can be.
    for (let cut = -10; cut <= 10; cut++) {
      const pad = "x".repeat(Job.MARKER_CHUNK + cut);
      expect(await at(`cut${cut}`, `${pad}\n>>>>>>> pr\n`), `cut ${cut}`).toBe(true);
      expect(await at(`half${cut}`, `${pad}\n>>>>>>>\n `), `half ${cut}`).toBe(false);
    }
  });

  it("looks for conflict markers only in a regular file, never what blocks or never ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-markers-"));
    execFileSync("mkfifo", [join(dir, "fifo")]);
    symlinkSync("/dev/zero", join(dir, "zero"));
    mkdirSync(join(dir, "dir"));
    const elsewhere = join(mkdtempSync(join(tmpdir(), "job-markers-")), "linked");
    writeFileSync(elsewhere, "<<<<<<< HEAD\n");
    symlinkSync(elsewhere, join(dir, "linked"));
    const looked = await Promise.race([
      Promise.all(["fifo", "zero", "dir", "gone", "linked"].map((f) => Job.markersIn(dir, f))),
      new Promise((r) => setTimeout(() => r("still reading"), 5_000)),
    ]);
    // A link to a regular file is read, as the Rust's `read_to_string` follows it.
    expect(looked).toEqual([false, false, false, false, true]);
  }, 10_000);

  it("reads at most its bound of a file, and fails the job past it, however sparse the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-markers-"));
    // A gibibyte that takes no disk, as an agent can leave in an instant.
    const sparse = join(dir, "sparse");
    writeFileSync(sparse, "");
    truncateSync(sparse, 1024 * 1024 * 1024);
    const started = performance.now();
    // Named as the repository names it, never by where the job's checkout is.
    const within = markerScan({});
    await expect(Job.markersIn(dir, "sparse", within)).rejects.toThrow(
      `conflict markers could not be checked in sparse: past ${Job.MARKER_FILE_MAX} bytes`,
    );
    // Read to one past its bound, and no further.
    expect(within.bytes).toBe(Job.MARKER_FILE_MAX + 1);
    expect(performance.now() - started).toBeLessThan(1_000);
    // At the bound, it is read.
    const at = join(dir, "at");
    writeFileSync(at, Buffer.concat([Buffer.alloc(16), Buffer.from("\n<<<<<<< HEAD\n")]));
    expect(await Job.markersIn(dir, "at", undefined, 30)).toBe(true);
    await expect(Job.markersIn(dir, "at", undefined, 29)).rejects.toThrow("past 29 bytes");
  });

  it("reads at most its bound in all, and stops at its deadline, failing the job either way", async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-markers-"));
    for (const f of ["a", "b"]) writeFileSync(join(dir, f), "x".repeat(100));
    const within = markerScan({ bytes: 150 });
    await expect(Job.markersLeft(dir, ["a", "b"], within)).rejects.toThrow(
      "conflict markers could not be checked in b: past 150 bytes in all",
    );
    // Its last read asked for what was left and one more.
    expect(within.bytes).toBe(151);
    expect(await Job.markersLeft(dir, ["a", "b"], markerScan({ bytes: 200 }))).toBeUndefined();
    await expect(Job.markersIn(dir, "a", markerScan({}, -1))).rejects.toThrow(
      "conflict markers could not be checked in a: past its time",
    );
  });

  it("checks its time and counts an entry before each file it opens, whatever the file is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-markers-"));
    // What an agent can leave in a resolution's files' place: nothing, pipes, and links that
    // resolve through 31 links to nothing.
    const missing = Array.from({ length: 20_000 }, (_, i) => `gone${i}`);
    const fifos = Array.from({ length: 5_000 }, (_, i) => `fifo${i}`);
    execFileSync("xargs", ["mkfifo"], { cwd: dir, input: fifos.join("\n") });
    for (let i = 0; i < 30; i++) symlinkSync(`hop${i + 1}`, join(dir, `hop${i}`));
    const chains = Array.from({ length: 10_000 }, (_, i) => `chain${i}`);
    for (const c of chains) symlinkSync("hop0", join(dir, c));
    for (const files of [missing, fifos, chains]) {
      // Its time already up: it fails at the first, and opens none.
      const expired = markerScan({}, -1);
      const started = performance.now();
      await expect(Job.markersLeft(dir, files, expired)).rejects.toThrow(
        `conflict markers could not be checked in ${files[0]}: past its time`,
      );
      expect(expired.entries).toBe(1);
      // With its time: each counted, so past MARKER_READ's entries it fails.
      const fresh = markerScan({});
      const at = files.length > Job.MARKER_READ.entries ? files : [...files, ...missing];
      await expect(Job.markersLeft(dir, at, fresh)).rejects.toThrow(
        `conflict markers could not be checked in ${at[Job.MARKER_READ.entries]}: past ${Job.MARKER_READ.entries} files`,
      );
      console.log(
        `${files[0]?.replace(/[0-9]+$/, "")} x${files.length}: expired, 1 entry; fresh, past ${fresh.entries - 1} in ${Math.round(performance.now() - started)} ms`,
      );
    }
  }, 60_000);

  it("spends an entry on each file, read or not, and reads within one budget across them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-markers-"));
    writeFileSync(join(dir, "a"), "x".repeat(100));
    mkdirSync(join(dir, "d"));
    const within = markerScan({});
    expect(await Job.markersLeft(dir, ["a", "d", "gone", "a"], within)).toBeUndefined();
    expect([within.entries, within.bytes]).toEqual([4, 200]);
  });

  // Bytes that are not UTF-8 are checked too.
  it("finds a conflict marker in a file that is not all UTF-8", async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-markers-"));
    writeFileSync(join(dir, "f"), Buffer.from("\xff\n<<<<<<< HEAD\n", "latin1"));
    expect(await Job.markersIn(dir, "f")).toBe(true);
  });

  const workflow = (cmd: string) =>
    `on: pull_request\njobs:\n  t:\n    runs-on: x\n    steps:\n      - run: ${cmd}\n`;
  const workflows = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "job-ci-"));
    const at = join(dir, ".github/workflows");
    mkdirSync(at, { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(at, name), text);
    return { dir, at };
  };

  it("reads only a workflow that is a regular file, never what blocks or never ends", async () => {
    const { dir, at } = workflows({ "ci.yml": workflow("npm test") });
    execFileSync("mkfifo", [join(at, "fifo.yml")]);
    symlinkSync(join(at, "fifo.yml"), join(at, "to-fifo.yml"));
    symlinkSync("/dev/zero", join(at, "zero.yml"));
    const elsewhere = join(mkdtempSync(join(tmpdir(), "job-ci-")), "linked.yml");
    writeFileSync(elsewhere, workflow("npm run linked"));
    symlinkSync(elsewhere, join(at, "to-linked.yml"));
    mkdirSync(join(at, "dir.yml"));
    const read = await Promise.race([
      Job.checksFromCi(dir),
      new Promise((r) => setTimeout(() => r("still reading"), 5_000)),
    ]);
    // A link to a regular file is read, as the Rust's `is_file` follows it.
    expect(read).toEqual(["npm test", "npm run linked"]);
  });

  it("reads a workflow only when all of it is UTF-8, as the Rust does", async () => {
    const { dir, at } = workflows({ "ci.yml": workflow("npm test") });
    writeFileSync(
      join(at, "bad.yml"),
      Buffer.concat([Buffer.from(workflow("npm run bad")), Buffer.from([0x23, 0xff, 0x0a])]),
    );
    writeFileSync(join(at, "bom.yml"), `\uFEFF${workflow("npm run bom")}`);
    expect(await Job.checksFromCi(dir)).toEqual(["npm run bom", "npm test"]);
  });

  it("reads a workflow of WORKFLOW_MAX bytes, and none past it", async () => {
    const pad = (text: string, size: number) => `${text}#${"x".repeat(size - text.length - 2)}\n`;
    const { dir } = workflows({
      "at.yml": pad(workflow("npm run at"), Job.WORKFLOW_MAX),
      "big.yml": pad(workflow("npm run big"), Job.WORKFLOW_MAX + 1),
      "ci.yml": workflow("npm test"),
    });
    expect(await Job.checksFromCi(dir)).toEqual(["npm run at", "npm test"]);
  });

  it("opens only a regular file, and never waits on what it opens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-open-"));
    const fifo = join(dir, "fifo");
    execFileSync("mkfifo", [fifo]);
    writeFileSync(join(dir, "file"), "x");
    expect(await Job.openRegular(fifo)).toBeUndefined();
    expect(await Job.openRegular("/dev/zero")).toBeUndefined();
    expect(await Job.openRegular(dir)).toBeUndefined();
    expect(await Job.openRegular(join(dir, "none"))).toBeUndefined();
    const file = await Job.openRegular(join(dir, "file"));
    expect(file).toBeDefined();
    await file?.close();
  });

  it("orders the workflows by the bytes of their names, whatever order they are listed in", async () => {
    // U+FF01 sorts before U+1F600 by UTF-8 bytes, as the Rust sorts, and after it by UTF-16's.
    // At most five, as only five commands are kept.
    const sorted = ["B.yml", "a.yml", "é.yml", "\uFF01.yml", "\u{1F600}.yml"];
    const names = ["a.yml", "\u{1F600}.yml", "B.yml", "\uFF01.yml", "é.yml"];
    const { dir } = workflows(
      Object.fromEntries(names.map((n) => [n, workflow(`run ${sorted.indexOf(n)}`)])),
    );
    for (const listed of [names, [...names].reverse(), sorted, [...sorted].reverse()])
      expect(await Job.checksFromCi(dir, () => listed)).toEqual(sorted.map((_, i) => `run ${i}`));
  });

  it("reads the CI's workflows in the order of their names, past what it cannot read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-ci-"));
    execFileSync("mkdir", ["-p", join(dir, ".github/workflows/sub.yml")]);
    const job = (cmd: string) =>
      `on: pull_request\njobs:\n  t:\n    runs-on: x\n    steps:\n      - run: ${cmd}\n`;
    // By bytes, as the Rust sorts names: `B` before `a`, whatever order the file system lists.
    execFileSync(
      "sh",
      [
        "-c",
        `printf '%s' "$1" > a.yml; printf '%s' "$2" > B.yml`,
        "sh",
        job("lower"),
        job("upper"),
      ],
      {
        cwd: join(dir, ".github/workflows"),
      },
    );
    expect(await Job.checksFromCi(dir)).toEqual(["upper", "lower"]);
    expect(await Job.checksFromCi(mkdtempSync(join(tmpdir(), "job-ci-")))).toEqual([]);
  });

  /** A workflow of exactly `size` bytes that runs `cmd`. */
  const sized = (cmd: string, size: number) => {
    const text = workflow(cmd);
    return `${text}#${"x".repeat(size - text.length - 2)}\n`;
  };
  const failure = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof Budget.Spent) return e;
      throw e;
    }
    throw new Error("read it all");
  };

  it("holds one workflow at a time, and fails past CI_READ's bytes in all", () => {
    // As one blob checked out at many paths is: names for one file of WORKFLOW_MAX bytes, just
    // past the bound and far past it. Each in a process of its own, so its peak memory is its own.
    const job = new URL("../src/job.ts", import.meta.url).pathname;
    const peaks: Array<number> = [];
    for (const n of [17, 600]) {
      const { dir, at } = workflows({ "w000.yml": sized("npm test", Job.WORKFLOW_MAX) });
      for (let i = 1; i < n; i++)
        linkSync(join(at, "w000.yml"), join(at, `w${String(i).padStart(3, "0")}.yml`));
      const probe = join(dir, "probe.ts");
      writeFileSync(
        probe,
        `import * as Job from ${JSON.stringify(job)};
const rss = process.memoryUsage().rss;
const t0 = performance.now();
let said = "read it all";
try { await Job.checksFromCi(${JSON.stringify(dir)}); } catch (e) { said = e.message; }
console.log(JSON.stringify({ said, ms: performance.now() - t0, rss, peak: process.resourceUsage().maxRSS * 1024 }));`,
      );
      const got = JSON.parse(execFileSync(process.execPath, [probe], { encoding: "utf8" }));
      const grew = got.peak - got.rss;
      console.log(
        `${n} workflows of 1 MiB: ${got.said}, ${Math.round(got.ms)} ms, peak RSS ${Math.round(grew / 2 ** 20)} MiB over its start`,
      );
      expect(got.said).toBe(`reading the CI's workflows: past ${Job.CI_READ.bytes} bytes`);
      peaks.push(grew);
    }
    // What it holds follows its budget, not how many workflows there are: the parse of each is
    // garbage once its commands are taken.
    for (const grew of peaks) expect(grew).toBeLessThan(8 * Job.CI_READ.bytes);
  }, 60_000);

  it("fails past CI_READ's entries, counting each it cannot read as one", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < Job.CI_READ.entries - 3; i++) files[`w${i}.yml`] = "";
    const { dir, at } = workflows(files);
    mkdirSync(join(at, "dir.yml"));
    execFileSync("mkfifo", [join(at, "fifo.yml")]);
    symlinkSync(join(at, "none"), join(at, "missing.yml"));
    expect(await Job.checksFromCi(dir)).toEqual([]);
    writeFileSync(join(at, "one-more.yml"), "");
    const e = await failure(Job.checksFromCi(dir));
    expect(e.message).toBe(`reading the CI's workflows: past ${Job.CI_READ.entries} entries`);
  });

  it("fails once its time is up, before it lists anything", async () => {
    const { dir, at } = workflows({});
    mkdirSync(join(at, "dir.yml"));
    symlinkSync(join(at, "none"), join(at, "missing.yml"));
    const expired = Budget.of(
      "reading the CI's workflows",
      Job.CI_READ,
      performance.now() - 60_000,
    );
    const e = await failure(Job.checksFromCi(dir, undefined, expired));
    expect([e.bound, expired.entries]).toEqual(["time", 0]);
  });

  it("spends the bytes of every name listed, and asks a read for no more than is left", async () => {
    const { dir, at } = workflows({ "a-long-name.yml": "" });
    const names = Budget.of("reading the CI's workflows", { ...Job.CI_READ, bytes: 10 });
    expect((await failure(Job.checksFromCi(dir, undefined, names))).bound).toBe("bytes");
    writeFileSync(join(at, "a-long-name.yml"), "x".repeat(10_000));
    const reads = Budget.of("reading the CI's workflows", { ...Job.CI_READ, bytes: 100 });
    expect((await failure(Job.checksFromCi(dir, undefined, reads))).bound).toBe("bytes");
    // The name's 15 bytes, and the file read to one past what was left.
    expect(reads.bytes).toBe(101);
  });

  it("checks its time before it opens each entry, whatever the entry is", async () => {
    const { dir, at } = workflows({});
    for (const name of ["a.yml", "b.yml"]) mkdirSync(join(at, name));
    const within = Budget.of("reading the CI's workflows", { ...Job.CI_READ, ms: 20 });
    // Listed within its time, which is up before the first is opened.
    async function* slow() {
      yield "a.yml";
      yield "b.yml";
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await failure(Job.checksFromCi(dir, slow, within))).bound).toBe("time");
  });

  it("takes the commands of the first workflows by name, Ci.MAX of them, and stops", async () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const { dir } = workflows(
      Object.fromEntries(names.map((n) => [`${n}.yml`, workflow(`run ${n}`)])),
    );
    expect(await Job.checksFromCi(dir)).toEqual(names.slice(0, 5).map((n) => `run ${n}`));
  });

  it("past CI_READ's bytes, from a bundle far smaller than what it checks out, goes on with no CI checks and says why", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "job-ci-")));
    const repo = join(tmp, "repo");
    git(tmp, "init", "-q", "-b", "main", "repo");
    writeFileSync(join(repo, "a"), "a\n");
    git(repo, "add", "a");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");
    const main = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "checkout", "-qb", "pr");
    // One blob of WORKFLOW_MAX bytes, at 20 paths.
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: sized("npm test", Job.WORKFLOW_MAX),
    })
      .toString()
      .trim();
    const index = Array.from(
      { length: 20 },
      (_, i) => `100644 ${blob}\t.github/workflows/w${i}.yml`,
    );
    execFileSync("git", ["update-index", "--index-info"], { cwd: repo, input: index.join("\n") });
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ci");
    const pr = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "bundle", "create", "-q", join(tmp, "r.bundle"), "--all");
    console.log(
      `a bundle of ${statSync(join(tmp, "r.bundle")).size} bytes checks out 20 MiB of workflows`,
    );
    const out = join(tmp, "out");
    await Job.runTo(
      { ...base({}), clone_url: join(tmp, "r.bundle"), head_sha: pr, trunk_sha: main },
      out,
    );
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(result.outcome).toEqual({ type: "done" });
    expect(result.events[0]).toEqual({
      kind: "verify",
      message:
        "the repo sets no verify commands, and its CI's checks were not read: .github/workflows holds past 16 MiB of workflows. Set verify to name the checks to run.",
    });
  }, 60_000);
});
