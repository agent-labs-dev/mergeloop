// Records what the pinned Claude Code prints for each scripted run, against the local fake of the
// Anthropic Messages API in `fake-anthropic.ts`: no provider is called. Run with the pinned CLI's
// directory on PATH:
//   PATH=<dir with claude 2.1.332>:$PATH node record-claude.ts
// It runs the CLI through the driver's own `resolve`, which builds it with `command`, given only
// a parent environment as the job's image has one (PATH, and a home of its own): nothing is
// added to what the driver passes. It writes each run's output to `claude-<scenario>.jsonl` here.
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Claude from "../../../src/agent/claude.ts";
import { MODEL, type Reply, SCENARIOS, serve } from "./fake-anthropic.ts";

const here = new URL(".", import.meta.url).pathname;

const record = async (name: string, replies: ReadonlyArray<Reply>) => {
  const fake = await serve(replies);
  const work = realpathSync(mkdtempSync(join(tmpdir(), "claude-rec-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "claude-home-")));
  // A refused or overloaded run is retried by the CLI with its own backoff, for minutes.
  const config = {
    apiKey: "job-token",
    baseUrl: fake.url,
    model: MODEL,
    effort: "low",
    timeoutMs: 600_000,
    maxTurns: 10,
  };
  const out = join(here, `claude-${name}.jsonl`);
  const started = performance.now();
  const r = await Claude.resolve(config, work, "Resolve the conflict.", "Edit", out, {
    PATH: process.env.PATH,
    HOME: home,
  });
  await fake.close();
  if (!fake.seen.some((s) => s.startsWith("POST /v1/messages")))
    throw new Error(`${name}: the CLI sent no request`);
  // Nothing of this machine's in a fixture: its scratch paths become placeholders.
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

for (const [name, replies] of Object.entries(SCENARIOS)) await record(name, replies);
