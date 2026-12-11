import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { expect, it } from "@effect/vitest";
import * as Cli from "../../src/agent/cli.ts";

// The job's sandbox reaches the outside through the platform's intercept of the container's
// HTTP(S) requests, by host: no variable routes it, and the image sets none (`cli.test.ts`,
// IMAGE_ENV). So a proxy named in the job program's environment is no route of the sandbox's, and
// what the agent runs is never given it: a proxy's URL can carry a password.
it("an agent's git command is given no proxy from the job program's environment", async () => {
  // A local proxy refusing CONNECT shows whether git went through it, without DNS or a network.
  let tunnels = 0;
  const proxy = createServer();
  proxy.on("connect", (_request, socket) => {
    tunnels++;
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (address === null || typeof address === "string") throw new Error("proxy has no port");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  const env = {
    HOME: mkdtempSync(join(tmpdir(), "cli-proxy-")),
    PATH: process.env.PATH ?? "",
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
  };
  const run = (childEnv: Record<string, string>) =>
    Cli.stream(
      {
        command: "git",
        args: ["-c", "http.connectTimeout=2", "ls-remote", "https://agent-proxy-test.invalid/repo"],
        env: childEnv,
        cwd: env.HOME,
      },
      "git",
      5_000,
      new Writable({ write: (_chunk, _encoding, done) => done() }),
      () => undefined,
    );
  try {
    const control = await run(env);
    expect(control._tag).toBe("Exited");
    expect(tunnels, "the control git command reached the proxy").toBe(1);
    await run(Cli.inherited(env));
    expect(tunnels, "git launched by the agent went through the environment's proxy").toBe(1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      proxy.close((error) => (error ? reject(error) : resolve())),
    );
  }
}, 30_000);
