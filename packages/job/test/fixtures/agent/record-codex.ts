// Records what the pinned Codex prints for each scripted run, against the local fake of the
// Responses API in `fake-openai.ts`: no provider is called. Run with the pinned CLI's directory
// on PATH:
//   PATH=<dir with codex 0.172.0>:$PATH node record-codex.ts [scenario ...]
// It runs the CLI through the driver's own `resolve`, which builds it with `command`, given only
// a parent environment as the job's image has one (PATH, and a home of its own): nothing is
// added to what the driver passes. It writes each run's output to `codex-<scenario>.jsonl` here.
//
// For our model names Codex sends its tools inside the request's first input item, not in its
// top-level `tools`; the tool scenario calls its `exec` tool, which runs a shell command.
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Codex from "../../../src/agent/codex.ts";
import { MODEL, type Reply, SCENARIOS, serve } from "./fake-openai.ts";

const here = new URL(".", import.meta.url).pathname;

const record = async (name: string, replies: ReadonlyArray<Reply>) => {
  const fake = await serve(replies);
  const work = realpathSync(mkdtempSync(join(tmpdir(), "codex-rec-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-home-")));
  const config: Codex.Config = {
    provider: "openai",
    apiKey: "job-token",
    baseUrl: fake.url,
    model: MODEL,
    effort: "low",
    timeoutMs: 600_000,
    maxTurns: 10,
    onPlan: false,
  };
  const out = join(here, `codex-${name}.jsonl`);
  const started = performance.now();
  const r = await Codex.resolve(config, work, "Resolve the conflict.", out, {
    PATH: process.env.PATH,
    HOME: home,
  });
  await fake.close();
  if (!fake.seen.some((s) => s.startsWith("POST")))
    throw new Error(`${name}: the CLI sent no request`);
  const kept = readFileSync(out, "utf8")
    .replaceAll(work, "/work")
    .replaceAll(home, "/home")
    .replaceAll(String(fake.port), "PORT");
  writeFileSync(out, kept);
  const took = Math.round((performance.now() - started) / 1000);
  console.log(
    name,
    `${took}s`,
    JSON.stringify({ turns: r.turns, outcome: r.outcome, cost: r.costUsd }),
    fake.seen.length,
    "requests",
  );
};

const only = process.argv.slice(2);
for (const [name, replies] of Object.entries(SCENARIOS))
  if (only.length === 0 || only.includes(name)) await record(name, replies);
