// The Publisher's streamed bundle part on workerd's actual HTTP output.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "@effect/vitest";

it("declares the whole length of a streamed Publisher bundle part on the wire", async () => {
  const dir = mkdtempSync(join(tmpdir(), "publisher-part-length-"));
  // The gate's runtime tests already install these two tools in the workspace.
  const bin = resolve(import.meta.dirname, "../../../gate/node_modules/.bin");
  const source = resolve(import.meta.dirname, "../../src/mailboxHttp.ts");
  const effect = createRequire(import.meta.url).resolve("effect/Effect");
  writeFileSync(
    join(dir, "entry.ts"),
    `import { serve } from ${JSON.stringify(source)};
     import * as Effect from ${JSON.stringify(effect)};
     const part = { name: "result.bundle", seq: 0, length: 3, sha256: "a".repeat(64) };
     const mailbox = serve({
       publisher: () => Effect.succeed({ _tag: "Part", part,
         key: { attempt: 1, run: 1, name: part.name, seq: 0 } }),
       readStream: () => Effect.succeed({ length: 3,
         stream: new ReadableStream({ start(c) {
           c.enqueue(new Uint8Array([1, 2]));
           c.enqueue(new Uint8Array([3]));
           c.close();
         } }) })
     });
     export default { fetch() {
       return Effect.runPromise(mailbox({ role: "publisher", key: "k", nonce: "1/1",
         host: "artifacts.mergeloop.internal", repo: "o/r", agent: false, phase: "publishing" },
         new Request("http://artifacts.mergeloop.internal/jobs/self/bundle/0")));
     } };`,
  );
  execFileSync(join(bin, "rolldown"), [
    join(dir, "entry.ts"),
    "--file",
    join(dir, "worker.js"),
    "--format",
    "esm",
    "--platform",
    "browser",
  ]);
  writeFileSync(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
     const config :Workerd.Config = (
       services = [(name = "mailbox", worker = (
         compatibilityDate = "2026-11-17",
         modules = [(name = "worker.js", esModule = embed "worker.js")]
       ))],
       sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "mailbox")]
     );`,
  );
  const worker = spawn(join(bin, "workerd"), [
    "serve",
    join(dir, "config.capnp"),
    "--control-fd=1",
  ]);
  const lines = createInterface({ input: worker.stdout });
  let errors = "";
  worker.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  try {
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(10_000) });
    const { port } = JSON.parse(line) as { port: number };
    const actual = await new Promise<{
      status: number | undefined;
      bytes: Buffer;
      length: string | undefined;
    }>((resolveResponse, reject) => {
      get(`http://127.0.0.1:${port}`, (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolveResponse({
            status: res.statusCode,
            bytes: Buffer.concat(chunks),
            length: res.headers["content-length"],
          }),
        );
      }).on("error", reject);
    });
    expect(actual.status, errors).toBe(200);
    expect(actual.bytes).toEqual(Buffer.from([1, 2, 3]));
    expect(actual.length).toBe("3");
  } finally {
    lines.close();
    worker.kill();
    await once(worker, "exit");
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
