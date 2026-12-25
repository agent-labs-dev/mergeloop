// Records every request the pinned CLIs send, through the job program's own drivers, against the
// local fake in `fake.ts`: no provider is called. Run with a directory on PATH whose `claude` and
// `codex` are the pinned versions, each run with no network but this machine's:
//   PATH=<dir>:$PATH node record/record.ts [run ...]
// It writes each run's requests to `recordings/<run>.json`, with this machine's scratch paths and
// the fake's port made placeholders. `shapes.json` is then derived from them (`derive.ts`).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Claude from "../../job/src/agent/claude.ts";
import * as Codex from "../../job/src/agent/codex.ts";
import { serve } from "./fake.ts";
import { RUNS, type Run, WORK } from "./runs.ts";

const here = new URL(".", import.meta.url).pathname;
const out = join(here, "..", "recordings");

/** The token the CLI is given, as a job's proxy token: a placeholder in every recording. */
export const TOKEN = "job-token";

/** A one-pixel PNG, for a tool result with an image. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

/** The same pixel as each other kind Claude Code sends back as an image. */
const IMAGES: Record<string, Buffer> = {
  "pixel.gif": Buffer.from(
    "R0lGODdhAQABAJEAAAAAAAD/AP///wAAACH5BAkAAAMALAAAAAABAAEAAAICTAEAOw==",
    "base64",
  ),
  "pixel.webp": Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64"),
  "pixel.jpg": Buffer.from(
    "/9j/4AAQSkZJRgABAQAASABIAAD/2wBDAAICAgICAgMCAgMFAwMDBQYFBQUFBggGBgYGBggKCAgICAgICgoKCgoKCgoMDAwMDAwODg4ODg8PDw8PDw8PDw//wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
    "base64",
  ),
};

const record = async (name: string, run: Run) => {
  const fake = await serve(run.script, run.model);
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  const work = realpathSync(WORK);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "proxy-home-")));
  writeFileSync(join(work, "pixel.png"), PNG);
  for (const [name, bytes] of Object.entries(IMAGES)) writeFileSync(join(work, name), bytes);
  writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
  const transcript = join(home, "transcript.jsonl");
  const env = { PATH: process.env.PATH, HOME: home };
  const started = performance.now();
  const r =
    run.cli === "claude"
      ? await Claude.resolve(
          {
            apiKey: TOKEN,
            baseUrl: `${fake.url}/anthropic`,
            model: run.model,
            effort: run.effort,
            timeoutMs: 300_000,
            maxTurns: 10,
          },
          work,
          run.prompt,
          run.access,
          transcript,
          env,
        )
      : await Codex.resolve(
          {
            provider: run.provider,
            apiKey: TOKEN,
            baseUrl: `${fake.url}/openai/v1`,
            model: run.model,
            effort: run.effort,
            timeoutMs: 300_000,
            maxTurns: 10,
            onPlan: false,
          },
          work,
          run.prompt,
          transcript,
          env,
        );
  await fake.close();
  const place = (s: string) =>
    s
      .replaceAll(work, "/work")
      .replaceAll(home, "/home")
      .replaceAll(`127.0.0.1:${fake.port}`, "models.mergeloop.internal");
  const requests = fake.seen.map((s) => ({
    method: s.method,
    path: s.path,
    headers: Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k, place(v)])),
    body: place(s.body),
  }));
  if (!requests.some((q) => q.method === "POST"))
    throw new Error(`${name}: the CLI sent no request (${JSON.stringify(r.outcome)})`);
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, `${name}.json`),
    `${JSON.stringify({ run: name, cli: run.cli, mode: run.mode, access: run.access, model: run.model, effort: run.effort, requests }, null, 2)}\n`,
  );
  const took = Math.round((performance.now() - started) / 1000);
  console.log(name, `${took}s`, requests.length, "requests", JSON.stringify(r.outcome));
};

const only = process.argv.slice(2);
for (const [name, run] of Object.entries(RUNS))
  if (only.length === 0 || only.includes(name)) await record(name, run);
