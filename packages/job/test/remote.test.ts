// The job program over its mailbox, as the JobBox runs it: the mailbox client against a local HTTP
// mailbox (each part's length declared, read from disk part by part, in the output's order, then
// done), and `mergeloop-job --remote` from its spec to done, its usage, and SIGTERM ending it at
// once.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JobSpec } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vitest";
import { Main, Remote } from "../src/index.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const FIXTURES = fileURLToPath(new URL("./fixtures/git/", import.meta.url));

/** What the mailbox was sent: each request, its declared length and framing, and its body. */
interface Got {
  readonly method: string;
  readonly path: string;
  readonly length: string | undefined;
  readonly chunked: boolean;
  readonly body: Buffer;
}

const servers: Array<Server> = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

/** A mailbox at `/jobs/self` that answers each request by `answer`, and records it. */
const mailbox = async (
  answer: (
    g: Got,
  ) => { status: number; body?: string; headers?: Record<string, string> } | undefined,
) => {
  const got: Array<Got> = [];
  const server = createServer((req: IncomingMessage, res) => {
    const parts: Array<Buffer> = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const g: Got = {
        method: req.method ?? "",
        path: (req.url ?? "").replace(/^\/jobs\/self/, ""),
        length: req.headers["content-length"],
        chunked: req.headers["transfer-encoding"] !== undefined,
        body: Buffer.concat(parts),
      };
      got.push(g);
      const a = answer(g);
      if (a === undefined) return;
      res.writeHead(a.status, a.headers ?? {}).end(a.body ?? "{}");
    });
  });
  servers.push(server);
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  const { port } = server.address() as AddressInfo;
  return { remote: `http://127.0.0.1:${port}/jobs/self`, got, server };
};

const outDir = () => mkdtempSync(join(tmpdir(), "mergeloop-remote-test-"));

/** A rebase of the linear fixture: no conflict, so no agent. */
const linear = () => {
  const repos = JSON.parse(readFileSync(join(FIXTURES, "repos.json"), "utf8"));
  return {
    repo: "o/r",
    clone_url: join(FIXTURES, "repos/linear.bundle"),
    token: "",
    head_ref: "refs/heads/pr",
    head_sha: repos.linear.pr,
    trunk: "main",
    trunk_sha: repos.linear.main,
    base_ref: null,
    upstream: null,
    pr_title: "t",
    pr_body: "",
    verify: [],
    resolver: { model: "m", effort: "medium", timeout_secs: 60, max_turns: 5, api: null },
  };
};

describe("the mailbox client", () => {
  it("takes the spec the mailbox serves, decoded as the job reads it", async () => {
    const spec = linear();
    const m = await mailbox(() => ({ status: 200, body: JSON.stringify(spec) }));
    expect(await Remote.fetchSpec(m.remote)).toEqual(Schema.decodeUnknownSync(JobSpec)(spec));
    expect(m.got.map((g) => `${g.method} ${g.path}`)).toEqual(["GET /spec"]);
  });

  it("fails on a spec it is refused, or one it cannot read", async () => {
    const gone = await mailbox(() => ({ status: 410 }));
    await expect(Remote.fetchSpec(gone.remote)).rejects.toThrow("fetch the job spec: 410");
    const bad = await mailbox(() => ({ status: 200, body: '{"repo":1}' }));
    await expect(Remote.fetchSpec(bad.remote)).rejects.toThrow("bad job spec");
    const torn = await mailbox(() => ({ status: 200, body: "{" }));
    await expect(Remote.fetchSpec(torn.remote)).rejects.toThrow("bad job spec");
  });

  it("uploads each output file there is in parts, each with its length declared, then done", async () => {
    const m = await mailbox(() => ({ status: 200 }));
    const out = outDir();
    try {
      const bundle = Buffer.alloc(2 * 1024 + 512, 7);
      writeFileSync(join(out, "result.bundle"), bundle);
      writeFileSync(join(out, "result.json"), '{"outcome":{"type":"done"},"events":[]}');
      // An empty file sends no part; one not there is skipped.
      writeFileSync(join(out, "answer.md"), "");
      await Remote.upload(m.remote, out, 1024);
      expect(m.got.map((g) => [g.method, g.path, g.length, g.chunked])).toEqual([
        ["POST", "/files/result.bundle", "1024", false],
        ["POST", "/files/result.bundle", "1024", false],
        ["POST", "/files/result.bundle", "512", false],
        ["POST", "/files/result.json", "39", false],
        ["POST", "/done", "0", false],
      ]);
      expect(Buffer.concat(m.got.slice(0, 3).map((g) => g.body))).toEqual(bundle);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("stops at a part the mailbox refuses, and says no done", async () => {
    const m = await mailbox((g) => ({ status: g.path.startsWith("/files/") ? 413 : 200 }));
    const out = outDir();
    try {
      writeFileSync(join(out, "result.json"), "{}");
      await expect(Remote.upload(m.remote, out, 1024)).rejects.toThrow("upload result.json: 413");
      expect(m.got.map((g) => g.path)).toEqual(["/files/result.json"]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("fails when the mailbox does not take its done", async () => {
    const m = await mailbox(() => ({ status: 409 }));
    const out = outDir();
    try {
      await expect(Remote.upload(m.remote, out, 1024)).rejects.toThrow("report the job done: 409");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("mergeloop-job --remote", () => {
  it("takes only the mailbox's address", () => {
    expect(Main.parse(["--remote", "http://x/jobs/self"])).toBe("http://x/jobs/self");
    for (const args of [[], ["--remote"], ["--remote", ""], ["--x", "y"], ["--remote", "r", "x"]])
      expect(Main.parse(args)).toBeUndefined();
  });

  it("runs the job its spec names, uploads what it made, and says done", async () => {
    const m = await mailbox((g) =>
      g.path === "/spec" ? { status: 200, body: JSON.stringify(linear()) } : { status: 200 },
    );
    let said = "";
    expect(await Main.main(["--remote", m.remote], fetch, (t) => (said += t))).toBe(0);
    expect(said).toBe("");
    expect(m.got.map((g) => `${g.method} ${g.path}`)).toEqual([
      "GET /spec",
      "POST /files/result.bundle",
      "POST /files/result.json",
      "POST /done",
    ]);
    const result = JSON.parse(m.got[2]?.body.toString() ?? "{}");
    expect(result.outcome).toEqual({ type: "done" });
    expect(result.events.map((e: { kind: string }) => e.kind)).toContain("rebased");
  }, 120_000);

  it("reports a job it refuses as failed, and says done", async () => {
    const m = await mailbox((g) =>
      g.path === "/spec"
        ? { status: 200, body: JSON.stringify({ ...linear(), token: "fake-token-not-real" }) }
        : { status: 200 },
    );
    expect(await Main.main(["--remote", m.remote], fetch, () => {})).toBe(0);
    expect(m.got.map((g) => g.path)).toEqual(["/spec", "/files/result.json", "/done"]);
    expect(JSON.parse(m.got[1]?.body.toString() ?? "{}").outcome).toEqual({
      type: "failed",
      reason: "the job was given a token: the gate adds the fetch's credential",
    });
  });

  it("ends with 1 and says why when it has no spec, sending nothing", async () => {
    const m = await mailbox(() => ({ status: 410 }));
    let said = "";
    expect(await Main.main(["--remote", m.remote], fetch, (t) => (said += t))).toBe(1);
    expect(said).toBe("mergeloop-job: fetch the job spec: 410\n");
    expect(m.got.map((g) => g.path)).toEqual(["/spec"]);
  });

  it("ends with 2 and its usage without a mailbox, run as the image runs it", async () => {
    const child = spawn(process.execPath, [MAIN], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const code = await new Promise((done) => child.on("exit", done));
    expect(code).toBe(2);
    expect(err).toBe(Main.USAGE);
  });

  it("exits at once on SIGTERM while it waits for its spec, sending nothing more", async () => {
    const m = await mailbox(() => undefined);
    const child = spawn(process.execPath, [MAIN, "--remote", m.remote], { stdio: "ignore" });
    await new Promise((done) => m.server.once("request", done));
    child.kill("SIGTERM");
    const code = await new Promise((done) => child.on("exit", (c, sig) => done(c ?? sig)));
    expect(code).toBe(143);
    await new Promise((r) => setTimeout(r, 200));
    expect(m.got.map((g) => g.path)).toEqual(["/spec"]);
  });
});

/** A rebase of the conflict fixture, which an agent resolves: its CLI the fake on `PATH`. */
const conflict = () => {
  const repos = JSON.parse(readFileSync(join(FIXTURES, "repos.json"), "utf8"));
  return {
    ...linear(),
    clone_url: join(FIXTURES, "repos/conflict.bundle"),
    head_sha: repos.conflict.pr,
    trunk_sha: repos.conflict.main,
    resolver: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "medium",
      timeout_secs: 60,
      max_turns: 5,
      api: { base_url: "http://127.0.0.1:9", token: "fake-job-token", on_plan: false },
      settings_url: null,
    },
  };
};

/** A directory of fake programs, first on `PATH` while `f` runs. */
const withPath = async <A>(programs: Record<string, string>, f: (bin: string) => Promise<A>) => {
  const bin = mkdtempSync(join(tmpdir(), "mergeloop-remote-bin-"));
  for (const [name, script] of Object.entries(programs)) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ""}`;
  try {
    return await f(bin);
  } finally {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  }
};

describe("however the job ends, and whatever it leaves", () => {
  it("still uploads its result and says done when its checkout cannot be removed", async () => {
    // The job's checkout made in a directory of this test's own, so only that is cleaned after.
    const own = mkdtempSync(join(tmpdir(), "mergeloop-remote-own-"));
    const tmp = process.env.TMPDIR;
    process.env.TMPDIR = own;
    // The agent resolves the conflict, and leaves a directory it may not write with a file in it.
    const claude = `#!/bin/sh
cat >/dev/null
printf 'a\\nfrom main\\nfrom the pr\\nc\\n' > shared.txt
mkdir ro && touch ro/x && chmod 0500 ro
echo '{"type": "assistant"}'
echo '{"type": "result", "result": "Resolved.", "modelUsage": {}}'
`;
    try {
      await withPath({ claude }, async () => {
        const m = await mailbox((g) =>
          g.path === "/spec" ? { status: 200, body: JSON.stringify(conflict()) } : { status: 200 },
        );
        let said = "";
        expect(await Main.main(["--remote", m.remote], fetch, (t) => (said += t))).toBe(0);
        expect(said).toBe("");
        expect(m.got.map((g) => g.path)).toEqual([
          "/spec",
          "/files/result.bundle",
          "/files/result.json",
          "/done",
        ]);
        expect(JSON.parse(m.got[2]?.body.toString() ?? "{}").outcome).toEqual({ type: "done" });
      });
    } finally {
      // Unset again if it was: an assigned undefined would read as the word.
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
      // What the job could not remove, removed here.
      spawnSync("chmod", ["-R", "u+w", own]);
      rmSync(own, { recursive: true, force: true });
    }
  }, 120_000);

  it("fills every part but the last, however short each read", async () => {
    const data = Buffer.from("abcdefghij");
    let at = 0;
    // A reader that hands back at most three bytes at a time.
    const fh = {
      read: async (buf: Buffer, offset: number, length: number) => {
        const n = Math.min(3, length, data.length - at);
        data.copy(buf, offset, at, at + n);
        at += n;
        return { bytesRead: n, buffer: buf };
      },
    } as unknown as Parameters<typeof Remote.fill>[0];
    const buf = Buffer.alloc(4);
    const parts: Array<string> = [];
    for (let got = await Remote.fill(fh, buf); got > 0; got = await Remote.fill(fh, buf))
      parts.push(buf.subarray(0, got).toString());
    expect(parts).toEqual(["abcd", "efgh", "ij"]);
  });

  it("uploads only a regular file: a pipe, a directory, a link or one it may not read fails it", async () => {
    for (const make of [
      (p: string) => spawnSync("mkfifo", [p]),
      (p: string) => mkdirSync(p),
      (p: string) => {
        writeFileSync(`${p}.real`, "{}");
        symlinkSync(`${p}.real`, p);
      },
      (p: string) => {
        writeFileSync(p, "{}");
        chmodSync(p, 0o000);
      },
    ]) {
      const m = await mailbox(() => ({ status: 200 }));
      const out = outDir();
      try {
        make(join(out, "result.json"));
        await expect(Remote.upload(m.remote, out, 1024)).rejects.toThrow("upload result.json");
        expect(m.got).toEqual([]);
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    }
  });

  it("follows no redirect, for its spec or a part", async () => {
    const elsewhere = await mailbox(() => ({ status: 200, body: JSON.stringify(linear()) }));
    const moved = await mailbox(() => ({
      status: 302,
      headers: { location: `${elsewhere.remote}/spec` },
    }));
    await expect(Remote.fetchSpec(moved.remote)).rejects.toThrow("fetch the job spec: 302");
    const out = outDir();
    try {
      writeFileSync(join(out, "result.json"), "{}");
      await expect(Remote.upload(moved.remote, out, 1024)).rejects.toThrow(
        "upload result.json: 302",
      );
      expect(elsewhere.got).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("says why a request failed with its cause, and never the address it was sent to", async () => {
    let said = "";
    // Nothing listens there; the address carries a user and a password.
    expect(
      await Main.main(
        ["--remote", "http://someone:fake-secret@127.0.0.1:9/jobs/self"],
        fetch,
        (t) => (said += t),
      ),
    ).toBe(1);
    expect(said).not.toContain("fake-secret");
    expect(said).not.toContain("someone");
    // A request that failed says its cause: here, a port nothing listens on any more.
    const gone = createServer();
    await new Promise<void>((up) => gone.listen(0, "127.0.0.1", up));
    const { port } = gone.address() as AddressInfo;
    await new Promise((down) => gone.close(down));
    said = "";
    expect(
      await Main.main(
        ["--remote", `http://127.0.0.1:${port}/jobs/self`],
        fetch,
        (t) => (said += t),
      ),
    ).toBe(1);
    expect(said).toMatch(/^mergeloop-job: fetch failed: .*ECONNREFUSED/);
  });
});

describe("a signal", () => {
  it.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
    ["SIGHUP", 129],
  ] as const)(
    "%s stops the running child's group and exits %i",
    async (signal, status) => {
      await withPath({}, async (bin) => {
        // A git that says who it is, then waits: the job's first child, still running.
        const pid = join(bin, "pid");
        writeFileSync(join(bin, "git"), `#!/bin/sh\necho $$ > ${pid}\nexec sleep 30\n`);
        chmodSync(join(bin, "git"), 0o755);
        const m = await mailbox(() => ({ status: 200, body: JSON.stringify(linear()) }));
        const child = spawn(process.execPath, [MAIN, "--remote", m.remote], {
          stdio: "ignore",
          env: { ...process.env },
        });
        for (let i = 0; i < 200 && !existsSync(pid); i++)
          await new Promise((r) => setTimeout(r, 50));
        const gitPid = Number(readFileSync(pid, "utf8"));
        child.kill(signal);
        const code = await new Promise((done) => child.on("exit", (c, sig) => done(c ?? sig)));
        expect(code).toBe(status);
        await new Promise((r) => setTimeout(r, 200));
        expect(() => process.kill(gitPid, 0)).toThrow();
        expect(m.got.map((g) => g.path)).toEqual(["/spec"]);
      });
    },
    30_000,
  );
});
