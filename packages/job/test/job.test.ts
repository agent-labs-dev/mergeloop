// The rebase job, against the Rust's: each scenario of `fixtures/job/scenarios.json` runs on its
// fixture repository with the commit time fixed, and must leave the result file the Rust binary
// leaves, byte for byte, and a bundle of the same commits (`crates/mergepatrol/tests/job_fixtures.rs`).
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { JobSpec } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";
import * as Job from "../src/job.ts";

const fixtures = new URL("./fixtures/", import.meta.url).pathname;
const read = (p: string) => JSON.parse(readFileSync(join(fixtures, p), "utf8"));
const git = (cwd: string, ...args: Array<string>) => execFileSync("git", args, { cwd }).toString();

/** The commit time of every commit a job makes here: the Rust check's own. */
const COMMIT_TIME = "1700500000 +0000";

type Scenario = { name: string; repo: string; spec: Record<string, unknown> };

/** The spec of a scenario, as the Rust check builds it. */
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
    if (k === "provider" || k === "settings_url" || k === "api") spec.resolver[k] = v;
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

describe("the rebase job, against the Rust binary", () => {
  it("leaves the Rust's result file, byte for byte, and a bundle of the same commits", async () => {
    const repos = read("git/repos.json");
    const scenarios = read("job/scenarios.json") as Array<Scenario>;
    const rust = readFileSync(join(fixtures, "job/job.rust.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as { name: string; result: string; bundle: unknown });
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
        await Job.runTo(specOf(repos, sc, join(tmp, "origin.git")), out);
        const result = readFileSync(join(out, "result.json"), "utf8");
        const bundled = join(out, "result.bundle");
        const bundle = existsSync(bundled) ? bundleOf(tmp, fixture, bundled) : null;
        expect(result, sc.name).toBe(rust[i]?.result);
        expect(bundle, sc.name).toEqual(rust[i]?.bundle);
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

  it("says a task other than a rebase is not part of it yet", async () => {
    expect(await outcomeOf(base({ task: { type: "fix_checks", failures: [] } }))).toEqual({
      type: "failed",
      reason: "a fix_checks job is not part of this job program yet",
    });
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
          { task: { type: "fix_checks", failures: [] } },
          "a fix_checks job is not part of this job program yet",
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
      expect(await Job.checksFromCi(dir, async () => listed)).toEqual(
        sorted.map((_, i) => `run ${i}`),
      );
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
});
