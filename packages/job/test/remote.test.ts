// The job program over its mailbox, as the JobBox runs it: the mailbox client against a local HTTP
// mailbox (each part's length declared, read from disk part by part, in the output's order, then
// done), and `mergeloop-job --remote` from its spec to done, its usage, and SIGTERM ending it at
// once.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const mailbox = async (answer: (g: Got) => { status: number; body?: string } | undefined) => {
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
      res.writeHead(a.status).end(a.body ?? "{}");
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
