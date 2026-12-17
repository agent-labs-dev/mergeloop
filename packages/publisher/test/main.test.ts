// The program's entry: its arguments, a spec it cannot take ending it with no report, and, run as
// the image runs it, the stub's contract: its usage, and SIGTERM ending it at once.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Main } from "../src/index.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

describe("the arguments", () => {
  it("are the mailbox's address, and a work directory", () => {
    expect(Main.parse(["--remote", "http://x/jobs/self"])).toEqual({
      remote: "http://x/jobs/self",
      work: "/work",
    });
    expect(Main.parse(["--remote", "r", "--work", "/w"])).toEqual({ remote: "r", work: "/w" });
    for (const args of [[], ["--remote"], ["--work", "/w"], ["--remote", "r", "--other", "x"]])
      expect(Main.parse(args)).toBeUndefined();
  });
});

describe("a run", () => {
  it("ends with 1 and no report on a spec it cannot take, saying why", async () => {
    const posted: Array<string> = [];
    const send = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") posted.push(url);
      return new Response('{"phase":"preparing"}');
    }) as unknown as typeof fetch;
    let said = "";
    expect(await Main.main(["--remote", "http://m/jobs/self"], { send }, (t) => (said += t))).toBe(
      1,
    );
    expect(said).toContain("the spec's phase");
    expect(posted).toEqual([]);
  });

  it("ends with 2 and its usage without a mailbox, run as the image runs it", async () => {
    const child = spawn(process.execPath, [MAIN], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const code = await new Promise((done) => child.on("exit", done));
    expect(code).toBe(2);
    expect(err).toBe(Main.USAGE);
  });

  it("exits at once on SIGTERM while it waits for its spec", async () => {
    const server = createServer(() => {});
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const child = spawn(
        process.execPath,
        [MAIN, "--remote", `http://127.0.0.1:${port}/jobs/self`],
        {
          stdio: "ignore",
        },
      );
      await new Promise((done) => server.once("request", done));
      child.kill("SIGTERM");
      const code = await new Promise((done) => child.on("exit", (c, sig) => done(c ?? sig)));
      expect(code).toBe(143);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
