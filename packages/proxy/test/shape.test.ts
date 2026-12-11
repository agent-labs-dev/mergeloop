// The closed shape is what the recordings make, and only that: the committed `shapes.json` is
// derived from `recordings/`, and a recording that differs in any field, header, beta, tool,
// value or route changes it, naming the place.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recorded } from "../record/derive.ts";
import { derive, differences, type Recorded } from "../src/shape.ts";
import committed from "../src/shapes.json" with { type: "json" };

const dir = join(new URL(".", import.meta.url).pathname, "..", "recordings");
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
const requests = recorded();

/** A copy of the requests with `change` applied to the last body of the Messages API. */
const changed = (change: (body: Record<string, unknown>, at: Recorded) => Partial<Recorded>) => {
  const out = requests.map((r) => ({ ...r }));
  const i = out.findLastIndex((r) => r.path.startsWith("/anthropic/v1/messages"));
  const at = out[i] as Recorded;
  out[i] = { ...at, ...change(JSON.parse(at.body) as Record<string, unknown>, at) };
  return out;
};

describe("the closed shape", () => {
  it("is what the recordings make, as committed", () => {
    expect(differences(committed, derive(requests))).toEqual([]);
  });

  it("is the same whatever order the requests come in", () => {
    expect(derive([...requests].reverse())).toEqual(derive(requests));
  });

  it("was recorded from the pinned CLIs, and holds nothing of the machine that recorded it", () => {
    const agents = new Set(
      requests.flatMap((r) => (r.method === "POST" ? [r.headers["user-agent"] ?? ""] : [])),
    );
    for (const a of agents) {
      expect(a.startsWith("claude-cli/2.1.332 ") || a.startsWith("codex_exec/0.172.0 ")).toBe(true);
    }
    for (const f of files) {
      const text = readFileSync(join(dir, f), "utf8");
      expect([f, /\/Users\/|\/private\/tmp|127\.0\.0\.1/.test(text)]).toEqual([f, false]);
    }
    // The only credential in a recording is the job's placeholder token.
    const credentials = new Set(
      requests.map((r) => r.headers["x-api-key"] ?? r.headers.authorization ?? ""),
    );
    expect([...credentials].sort()).toEqual(["", "Bearer job-token", "job-token"]);
  });

  it("covers both CLIs in every mode, both access levels, and a session's later turns", () => {
    const runs = files.map(
      (f) =>
        JSON.parse(readFileSync(join(dir, f), "utf8")) as {
          cli: string;
          mode: string;
          access: string;
        },
    );
    const seen = new Set(runs.map((r) => `${r.cli} ${r.mode} ${r.access}`));
    expect([...seen].sort()).toEqual([
      "claude anthropic Edit",
      "claude anthropic Read",
      "claude openrouter Edit",
      "claude openrouter Read",
      "codex openai Edit",
      "codex openrouter Edit",
    ]);
    const bodies = requests.map((r) => r.body).join("\n");
    for (const echoed of [
      '"signature"',
      '"redacted_thinking"',
      '"type":"image"',
      '"encrypted_content"',
      '"custom_tool_call_output"',
      '"input_image"',
      // A real session's later turns: edits and their failures, each image kind, a denied tool,
      // a message before a tool call, and a full-mode shell's output as text.
      '"name":"Edit"',
      '"is_error":true',
      '"media_type":"image/jpeg"',
      '"media_type":"image/gif"',
      '"media_type":"image/webp"',
      '"id":"msg_said_1","role":"assistant"',
      '"name":"exec_command"',
      '"type":"function_call_output"',
    ]) {
      expect([echoed, bodies.includes(echoed)]).toEqual([echoed, true]);
    }
  });

  it("changes, naming the place, when a recording differs", () => {
    const shapes = derive(requests);
    const diff = (next: Array<Recorded>) => differences(shapes, derive(next));
    // A new field, in a block.
    expect(
      diff(
        changed((b) => {
          const system = b.system as Array<Record<string, unknown>>;
          (system[0] as Record<string, unknown>).citations = [];
          return { body: JSON.stringify(b) };
        }),
      ),
    ).toEqual(["+ POST /anthropic/v1/messages.body.object.system.array.typed.text.citations"]);
    // A new value where values are kept, and a new tool.
    expect(
      diff(
        changed((b) => {
          (b.output_config as Record<string, unknown>).effort = "ultra";
          return { body: JSON.stringify(b) };
        }),
      ),
    ).toEqual([
      expect.stringMatching(
        /^~ POST \/anthropic\/v1\/messages\.body\.object\.output_config\.object\.effort\.string: .*"ultra"/,
      ),
    ]);
    expect(
      diff(
        changed((b) => {
          (b.tools as Array<Record<string, unknown>>).push({
            name: "WebFetch",
            description: "",
            input_schema: {},
          });
          return { body: JSON.stringify(b) };
        }),
      ).some((d) => d.includes("WebFetch")),
    ).toBe(true);
    // A new header, and a new beta.
    expect(diff(changed((_, at) => ({ headers: { ...at.headers, "x-new": "1" } })))).toEqual([
      "+ POST /anthropic/v1/messages.headers.x-new",
    ]);
    expect(
      diff(
        changed((_, at) => ({
          headers: {
            ...at.headers,
            "anthropic-beta": `${at.headers["anthropic-beta"]},files-api-2025-04-14`,
          },
        })),
      ),
    ).toEqual([
      expect.stringMatching(
        /^~ POST \/anthropic\/v1\/messages\.headers\.anthropic-beta: .*files-api/,
      ),
    ]);
    // A route no longer sent.
    expect(diff(requests.filter((r) => r.method !== "HEAD"))).toEqual([
      "- HEAD /anthropic/api/hello",
    ]);
    // A new route.
    expect(
      diff([
        ...requests,
        { method: "POST", path: "/openai/v1/responses/compact", headers: {}, body: "{}" },
      ]),
    ).toEqual(["+ POST /openai/v1/responses/compact"]);
  });
});
