// What only the Workers runtime shows: the sender's response on workerd's HTTP output.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "@effect/vitest";

describe("encoded responses on the Worker wire", () => {
  it("preserves the upstream gzip bytes and content length", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-encoded-response-"));
    const bin = resolve(import.meta.dirname, "../../node_modules/.bin");
    const source = resolve(import.meta.dirname, "../../src/send.ts");
    const encoded = gzipSync("upstream's original response");
    // Use the package's bundler and workerd, and the real sender. A Node Response
    // alone cannot exercise the Worker's automatic Content-Encoding handling on HTTP output.
    writeFileSync(
      join(dir, "entry.ts"),
      `import { sender } from ${JSON.stringify(source)};
       export default {
         async fetch() {
           const encoded = new Uint8Array(${JSON.stringify([...encoded])});
           const send = sender({
             grant: async () => ({ _tag: "Pass" }),
             budgets: { responseBytes: async () => true, denied: async () => true },
             fetch: async () => new Response(encoded, {
               headers: { "content-encoding": "gzip", "content-length": String(encoded.length) },
               encodeBody: "manual"
             })
           });
           return send({ role: "job", key: "job", nonce: "attempt", agent: true,
             host: "registry.npmjs.org", repo: "owner/repo" },
             new Request("https://registry.npmjs.org/package"));
         }
       };`,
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
         services = [(name = "gate", worker = (
           compatibilityDate = "2026-11-17",
           modules = [(name = "worker.js", esModule = embed "worker.js")]
         ))],
         sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "gate")]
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
      const actual = await new Promise<{ bytes: Buffer; length: string | undefined }>(
        (resolveResponse, reject) => {
          get(`http://127.0.0.1:${port}`, { headers: { "accept-encoding": "gzip" } }, (res) => {
            const chunks: Array<Buffer> = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("error", reject);
            res.on("end", () =>
              resolveResponse({
                bytes: Buffer.concat(chunks),
                length: res.headers["content-length"],
              }),
            );
          }).on("error", reject);
        },
      );
      expect(actual.bytes, errors).toEqual(encoded);
      expect(actual.length).toBe(String(encoded.length));
    } finally {
      lines.close();
      worker.kill();
      await once(worker, "exit");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
