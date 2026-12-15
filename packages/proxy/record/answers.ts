// What each pinned CLI does with each answer the proxy makes itself: the job out of requests, over
// its spend cap, ended; a request refused by its shape; another model than the job's; and, for
// the refund, no credential left to ask the provider with. Each CLI
// runs through the job program's own driver against the proxy (`handle`), with the local fake
// (`fake.ts`) behind it: no provider is called. Run with the pinned CLIs first on PATH:
//   PATH=<dir>:$PATH node record/answers.ts && pnpm exec biome format --write record/answers.json
// It prints, per answer and CLI, how many calls reached the proxy, how long the CLI took, and how
// the driver read the run, and writes them to `answers.json`, formatted then as the repo does.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Redacted from "effect/Redacted";
import * as Claude from "../../job/src/agent/claude.ts";
import * as Codex from "../../job/src/agent/codex.ts";
import { Bodies } from "../src/bodies.ts";
import { handle } from "../src/handler.ts";
import { type Access, CAPS, memoryRecord } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { serve } from "./fake.ts";
import { WORK } from "./runs.ts";

const TOKEN = "job-token";
const shapes = shapesJson as unknown as Shapes;

/** The shapes with one header taken out of every route: any request is refused by its shape. */
const narrowed = (): Shapes =>
  Object.fromEntries(
    Object.entries(shapes).map(([route, s]) => {
      const headers = { ...s.headers };
      delete headers["user-agent"];
      return [route, { ...s, headers }];
    }),
  ) as Shapes;

interface Scenario {
  readonly access?: Partial<Access>;
  readonly requests?: number;
  readonly spent?: boolean;
  readonly shapes?: Shapes;
  readonly noCredential?: true;
}
const SCENARIOS: Record<string, Scenario> = {
  "out of requests": { requests: 0 },
  "over the spend cap": { spent: true },
  "job ended": { access: { running: false } },
  "refused by its shape": { shapes: narrowed() },
  "another model": { access: { model: "other-model" } },
  // Not the proxy's own refusal: the provider cannot be asked, which the refund counts.
  "no credential left": { noCredential: true },
};

const run = async (name: string, s: Scenario, cli: "claude" | "codex") => {
  const model = cli === "claude" ? "claude-opus-5-5" : "gpt-6.1-sol";
  const provider = cli === "claude" ? "anthropic" : "openai";
  const fake = await serve({}, model);
  const access: Access = {
    token: TOKEN,
    running: true,
    deadline: Date.now() + 600_000,
    provider,
    model,
    ...s.access,
  };
  const { record, memory } = memoryRecord(access, {
    ...CAPS,
    requests: s.requests ?? CAPS.requests,
    waitMs: 1_000,
  });
  if (s.spent === true) memory.spent = CAPS.usd;
  let hits = 0;
  const server = createServer(async (req, res) => {
    hits++;
    const chunks: Array<Buffer> = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const body = Buffer.concat(chunks);
    const request = new Request(`http://models.mergeloop.internal${req.url}`, {
      method: req.method,
      headers,
      body: req.method === "HEAD" || req.method === "GET" ? undefined : body,
    });
    const answer = await handle(
      {
        record,
        credential: async () =>
          s.noCredential === true ? null : { kind: "apiKey", key: Redacted.make("sk-fake-key") },
        shapes: s.shapes ?? shapes,
        upstreams: {
          anthropic: `${fake.url}/anthropic`,
          openai: `${fake.url}/openai/v1`,
          chatgpt: `${fake.url}/openai/v1`,
          openrouter: `${fake.url}/openai/v1`,
        },
        fetch: (url, init) => fetch(url, init),
        job: "job",
        bodies: new Bodies(),
        waitUntil: () => {},
      },
      request,
    );
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body !== null) for await (const c of answer.body) res.write(c);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  const work = realpathSync(WORK);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "proxy-home-")));
  writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
  const env = { PATH: process.env.PATH, HOME: home };
  const transcript = join(home, "transcript.jsonl");
  const started = performance.now();
  const config = {
    apiKey: TOKEN,
    model,
    effort: "low",
    timeoutMs: 240_000,
    maxTurns: 10,
  };
  const r =
    cli === "claude"
      ? await Claude.resolve(
          { ...config, baseUrl: `http://127.0.0.1:${port}/anthropic` },
          work,
          "Resolve the conflict in a.ts.",
          "Edit",
          transcript,
          env,
        )
      : await Codex.resolve(
          { ...config, provider, baseUrl: `http://127.0.0.1:${port}/openai/v1`, onPlan: false },
          work,
          "Resolve the conflict in a.ts.",
          transcript,
          env,
        );
  const ms = Math.round(performance.now() - started);
  server.close();
  await fake.close();
  const out = {
    answer: name,
    cli,
    hits,
    upstream: fake.seen.length,
    ms,
    outcome: r.outcome._tag,
    // The proxy's local port, as the recordings show it.
    why: ("why" in r.outcome ? r.outcome.why.slice(0, 200) : "").replaceAll(
      `127.0.0.1:${port}`,
      "models.mergeloop.internal",
    ),
    events: memory.events.map((e) => (e.kind === "proxy-cap" ? `proxy-cap ${e.cap}` : e.kind)),
  };
  console.log(JSON.stringify(out));
  return out;
};

const results = [];
for (const [name, s] of Object.entries(SCENARIOS))
  for (const cli of ["claude", "codex"] as const) results.push(await run(name, s, cli));
writeFileSync(
  join(new URL(".", import.meta.url).pathname, "answers.json"),
  `${JSON.stringify(results, null, 2)}\n`,
);
