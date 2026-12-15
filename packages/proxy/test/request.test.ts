// A request, decided: the Rust proxy's routing ported by name, then what this proxy does on
// purpose that the Rust did not: the closed shape, the exact model, no provider tools, rebuilt
// headers, and the bytes checked as the bytes sent.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { denied } from "../src/deny.ts";
import type { Credential, Grant, Provider } from "../src/grant.ts";
import { UPSTREAMS } from "../src/grant.ts";
import type { Json } from "../src/json.ts";
import { type Decided, decide, type Incoming } from "../src/request.ts";
import type { Recorded, Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };

const shapes = shapesJson as unknown as Shapes;
const dir = join(new URL(".", import.meta.url).pathname, "..", "recordings");
const runs = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .map(
    (f) =>
      JSON.parse(readFileSync(join(dir, f), "utf8")) as {
        run: string;
        mode: Provider;
        model: string;
        requests: Array<Recorded>;
      },
  );

const KEY = "sk-ant-PLANTED0workspace0key0q7";
const key = (k: string = KEY) => ({ kind: "apiKey", key: Redacted.make(k) }) as const;
const chatgpt = {
  kind: "chatgpt",
  accessToken: Redacted.make("chatgpt-access"),
  accountId: "acct",
} as const;

const incoming = (r: Recorded): Incoming => ({
  method: r.method,
  path: r.path,
  headers: Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v])),
  body: r.body === "" ? undefined : new TextEncoder().encode(r.body),
});

/** A recorded request of `run`, the last POST. */
const recorded = (run: string): Recorded => {
  const r = runs.find((x) => x.run === run);
  if (r === undefined) throw new Error(`no run ${run}`);
  return r.requests.findLast((q) => q.method === "POST") as Recorded;
};
const claude = recorded("claude-anthropic-edit-signed");
const codex = recorded("codex-openai-reasoned");
const openrouterClaude = recorded("claude-openrouter-edit-signed");
const openrouterCodex = recorded("codex-openrouter-other-reasoned");

const forward = (d: Decided) => {
  if (d._tag !== "Forward") throw new Error(`not forwarded: ${JSON.stringify(d)}`);
  return d;
};
const refused = (d: Decided) => (d._tag === "Refused" ? [d.status, d.refusal?.at] : [d._tag]);
const grantFor = (provider: Provider, model: string, credential: Credential = key()): Grant => ({
  provider,
  model,
  credential,
});
const withBody = (r: Recorded, change: (b: Record<string, Json>) => void): Recorded => {
  const b = JSON.parse(r.body) as Record<string, Json>;
  change(b);
  return { ...r, body: JSON.stringify(b) };
};
const text = (b: Uint8Array) => new TextDecoder().decode(b);

describe("the Rust's proxy, ported by name", () => {
  it("swaps_the_token_for_the_anthropic_key", () => {
    const d = forward(
      decide(incoming(claude), grantFor("anthropic", "claude-opus-5-5"), shapes, UPSTREAMS),
    );
    expect(d.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(d.headers["x-api-key"]).toBe(KEY);
    expect(d.headers.authorization).toBeUndefined();
    expect(d.headers["anthropic-beta"]).toBe(claude.headers["anthropic-beta"]);
    expect(text(d.body)).toBe(claude.body);
  });

  it("a_key_that_is_not_a_header_fails_the_request", () => {
    const d = decide(
      incoming(claude),
      grantFor("anthropic", "claude-opus-5-5", key("sk-ant\nkey")),
      shapes,
      UPSTREAMS,
    );
    expect(d._tag === "Refused" && d.status).toBe(502);
    expect(JSON.stringify(d)).not.toContain("sk-ant\nkey");
    // Nor one a header would trim: what is sent must be what is stored.
    for (const k of [" sk-ant-key", "sk-ant-key ", "\tsk-ant-key"]) {
      const e = decide(
        incoming(claude),
        grantFor("anthropic", "claude-opus-5-5", key(k)),
        shapes,
        UPSTREAMS,
      );
      expect([k, e._tag === "Refused" && e.status]).toEqual([k, 502]);
    }
  });

  it("swaps_the_token_for_the_openai_key", () => {
    const d = forward(
      decide(
        incoming(codex),
        grantFor("openai", "gpt-6.1-sol", key("sk-openai")),
        shapes,
        UPSTREAMS,
      ),
    );
    expect(d.url).toBe("https://api.openai.com/v1/responses");
    expect(d.headers.authorization).toBe("Bearer sk-openai");
    expect(d.headers["x-api-key"]).toBeUndefined();
  });

  it("sends_codex_on_a_chatgpt_plan_to_its_backend", () => {
    const d = forward(
      decide(incoming(codex), grantFor("openai", "gpt-6.1-sol", chatgpt), shapes, UPSTREAMS),
    );
    expect(d.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(d.headers.authorization).toBe("Bearer chatgpt-access");
    expect(d.headers["chatgpt-account-id"]).toBe("acct");
    expect(d.headers.originator).toBe("codex_exec");
    expect(d.headers["x-api-key"]).toBeUndefined();
  });

  it("a_chatgpt_plan_serves_only_openai_models", () => {
    expect(
      refused(
        decide(
          incoming(claude),
          grantFor("anthropic", "claude-opus-5-5", chatgpt),
          shapes,
          UPSTREAMS,
        ),
      ),
    ).toEqual([400, "route"]);
    expect(
      refused(
        decide(
          incoming(openrouterCodex),
          grantFor("openrouter", "deepseek/deepseek-v4", chatgpt),
          shapes,
          UPSTREAMS,
        ),
      ),
    ).toEqual([400, "route"]);
  });

  it("openrouter_serves_both_apis", () => {
    const m = forward(
      decide(
        incoming(openrouterClaude),
        grantFor("openrouter", "anthropic/claude-opus-5-5", key("sk-or")),
        shapes,
        UPSTREAMS,
      ),
    );
    expect([m.url, m.headers.authorization, m.headers["x-api-key"]]).toEqual([
      "https://openrouter.ai/api/v1/messages?beta=true",
      "Bearer sk-or",
      undefined,
    ]);
    const r = forward(
      decide(
        incoming(openrouterCodex),
        grantFor("openrouter", "deepseek/deepseek-v4", key("sk-or")),
        shapes,
        UPSTREAMS,
      ),
    );
    expect([r.url, r.headers.authorization]).toEqual([
      "https://openrouter.ai/api/v1/responses",
      "Bearer sk-or",
    ]);
  });

  it("refuses_an_api_the_provider_does_not_serve", () => {
    expect(
      refused(decide(incoming(codex), grantFor("anthropic", "gpt-6.1-sol"), shapes, UPSTREAMS)),
    ).toEqual([400, "route"]);
    expect(
      refused(decide(incoming(claude), grantFor("openai", "claude-opus-5-5"), shapes, UPSTREAMS)),
    ).toEqual([400, "route"]);
  });

  it("forwards_only_the_model_apis", () => {
    const g = grantFor("openrouter", "anthropic/claude-opus-5-5");
    for (const path of [
      "/anthropic/v1/models",
      "/openai/v1/models",
      "/openai/v1/files",
      "/v1/messages",
      "/",
    ]) {
      const d = decide(
        { method: "POST", path, headers: {}, body: undefined },
        g,
        shapes,
        UPSTREAMS,
      );
      expect([path, d._tag === "Refused" && d.status]).toEqual([path, 404]);
    }
    const hello = runs.flatMap((r) => r.requests).find((q) => q.method === "HEAD") as Recorded;
    expect(decide(incoming(hello), g, shapes, UPSTREAMS)).toEqual({ _tag: "Local", status: 200 });
  });
});

describe("differs from the Rust on purpose", () => {
  it("forwards every recorded request of a run for its own grant, the body as the CLI sent it", () => {
    let forwarded = 0;
    for (const run of runs) {
      const g = grantFor(run.mode, run.model);
      for (const r of run.requests) {
        const d = decide(incoming(r), g, shapes, UPSTREAMS);
        if (r.method === "HEAD") {
          expect(d._tag).toBe("Local");
          continue;
        }
        const f = forward(d);
        forwarded++;
        // Codex's offered search is the one thing taken out; everything else is sent as sent.
        if (!r.body.includes('"type":"web_search"')) expect(text(f.body)).toBe(r.body);
        else expect(text(f.body)).not.toContain("web_search");
      }
    }
    expect(forwarded).toBe(
      runs.flatMap((r) => r.requests).filter((q) => q.method === "POST").length,
    );
  });

  it("sends only the granted model: another model is refused (the Rust forwarded any)", () => {
    expect(
      refused(
        decide(incoming(claude), grantFor("anthropic", "claude-haiku-5-5"), shapes, UPSTREAMS),
      ),
    ).toEqual([400, "body.model"]);
    expect(
      refused(decide(incoming(codex), grantFor("openai", "gpt-6-astra"), shapes, UPSTREAMS)),
    ).toEqual([400, "body.model"]);
  });

  it("reads the body one way: a key twice is refused (the Rust sent the bytes on)", () => {
    const twice = {
      ...claude,
      body: claude.body.replace('"stream":true', '"stream":true,"stream":true'),
    };
    expect(
      refused(decide(incoming(twice), grantFor("anthropic", "claude-opus-5-5"), shapes, UPSTREAMS)),
    ).toEqual([400, "body"]);
  });

  it("forwards the headers the CLI sent, as checked, never its token (the Rust forwarded seven)", () => {
    const lite = recorded("codex-openai-answer-gpt-6.1-sol");
    const d = forward(
      decide(
        incoming(lite),
        grantFor("openai", "gpt-6.1-sol", key("sk-openai")),
        shapes,
        UPSTREAMS,
      ),
    );
    expect(d.headers["x-openai-internal-codex-responses-lite"]).toBe("true");
    expect(d.headers["x-codex-beta-features"]).toBe("remote_compaction_v2");
    expect(Object.values(d.headers)).not.toContain("Bearer job-token");
    for (const t of ["host", "content-length", "connection", "accept-encoding"])
      expect(d.headers[t]).toBeUndefined();
  });

  it("takes out the search Codex offers for other models, and refuses every other provider tool", () => {
    const d = forward(
      decide(
        incoming(openrouterCodex),
        grantFor("openrouter", "deepseek/deepseek-v4"),
        shapes,
        UPSTREAMS,
      ),
    );
    const tools = (d.value as { tools: Array<{ type?: string }> }).tools;
    expect(tools.some((t) => t.type === "web_search")).toBe(false);
    expect(tools.length).toBeGreaterThan(0);
    // A search tool with anything more, or in Codex's lighter mode's namespaces, is refused.
    const nested = withBody(codex, (b) => {
      const at = (b.input as Array<{ type: string; tools?: Array<Json> }>)[0] as {
        tools: Array<Json>;
      };
      at.tools.push({ type: "web_search", external_web_access: true });
    });
    expect(
      refused(decide(incoming(nested), grantFor("openai", "gpt-6.1-sol"), shapes, UPSTREAMS)),
    ).toEqual([400, "body.input[0].tools[3].type"]);
  });

  it("refuses storage, and requires it turned off for the Responses API", () => {
    const g = grantFor("openai", "gpt-6.1-sol");
    expect(
      refused(
        decide(
          incoming(withBody(codex, (b) => void Object.assign(b, { store: true }))),
          g,
          shapes,
          UPSTREAMS,
        ),
      ),
    ).toEqual([400, "body.store"]);
    expect(
      refused(decide(incoming(withBody(codex, (b) => void delete b.store)), g, shapes, UPSTREAMS)),
    ).toEqual([400, "body.store"]);
  });

  // Review 10, L2: every recorded generation request streams, and the relay meters only a stream.
  for (const [api, r, g] of [
    ["messages", claude, grantFor("anthropic", "claude-opus-5-5")],
    ["responses", codex, grantFor("openai", "gpt-6.1-sol")],
  ] as const)
    for (const [name, stream] of [
      ["true", true],
      ["false", false],
      ["absent", undefined],
      ['"true"', "true"],
      ["1", 1],
      ["null", null],
    ] as const)
      it(`${api}: stream ${name} is ${stream === true ? "forwarded" : "refused at body.stream"}`, () => {
        const body = withBody(r, (b) => {
          if (stream === undefined) delete b.stream;
          else b.stream = stream;
        });
        expect(refused(decide(incoming(body), g, shapes, UPSTREAMS))).toEqual(
          stream === true ? ["Forward"] : [400, "body.stream"],
        );
      });

  it("refuses an image the provider would fetch, wherever it is", () => {
    const viewed = recorded("codex-openrouter-other-viewed");
    const fetched = {
      ...viewed,
      body: viewed.body.replace(
        /data:image\/png;base64,[A-Za-z0-9+/=]+/,
        "https://example.com/a.png",
      ),
    };
    const d = decide(
      incoming(fetched),
      grantFor("openrouter", "deepseek/deepseek-v4"),
      shapes,
      UPSTREAMS,
    );
    expect(d._tag === "Refused" && [d.status, d.refusal?.why]).toEqual([
      400,
      "an image not sent inline",
    ]);
  });

  it("sends an inline image only as a raster image the APIs take, base64", () => {
    const image = (url: string) => denied({ input: [{ type: "input_image", image_url: url }] })?.at;
    for (const kind of ["png", "jpeg", "gif", "webp"])
      expect(image(`data:image/${kind};base64,AAAA`)).toBeUndefined();
    for (const url of [
      "data:application/pdf;base64,AAAA",
      "data:image/svg+xml;base64,AAAA",
      "data:text/html,<p>",
      "data:image/png,AAAA",
      "data:image/png;base64,AA AA",
    ])
      expect([url, image(url)]).toEqual([url, "body.input[0].image_url"]);
  });

  it("sends the encoding of what it checked, never the bytes the CLI sent", () => {
    // Spaces and an escaped key: the same value, other bytes.
    const value = JSON.parse(claude.body) as Record<string, Json>;
    const loose = JSON.stringify(value, null, 2).replace('"model"', '"\\u006dodel"');
    const d = forward(
      decide(
        incoming({ ...claude, body: loose }),
        grantFor("anthropic", "claude-opus-5-5"),
        shapes,
        UPSTREAMS,
      ),
    );
    expect(new TextDecoder().decode(d.body)).toBe(JSON.stringify(value));
    expect(new TextDecoder().decode(d.body)).not.toBe(loose);
  });

  it("names the place and the pinned CLI in a refusal, in the API's shape, with the job's event", () => {
    const d = decide(
      incoming(withBody(claude, (b) => void Object.assign(b, { container: "c" }))),
      grantFor("anthropic", "claude-opus-5-5"),
      shapes,
      UPSTREAMS,
    );
    expect(d._tag).toBe("Refused");
    if (d._tag !== "Refused") return;
    const body = JSON.parse(d.body) as { type: string; error: { type: string; message: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toContain("body.container");
    expect(body.error.message).toContain("Claude Code 2.1.332");
    expect(d.refusal).toEqual({
      kind: "proxy-refused",
      route: "POST /anthropic/v1/messages",
      at: "body.container",
      why: "a field never seen",
      cli: "Claude Code 2.1.332",
    });
    expect(d.body).not.toContain(KEY);
  });

  it("refuses a body on the check that the API is up, and answers it here", () => {
    const hello = runs.flatMap((r) => r.requests).find((q) => q.method === "HEAD") as Recorded;
    expect(
      refused(
        decide(
          { ...incoming(hello), body: new TextEncoder().encode("{}") },
          grantFor("anthropic", "claude-opus-5-5"),
          shapes,
          UPSTREAMS,
        ),
      ),
    ).toEqual([400, "body"]);
  });
});

describe("what is never sent, whatever a recording showed", () => {
  // `denied` alone: behind the closed shape, which refuses all of these first, it is what holds
  // if a re-record ever captured one.
  const at = (v: Json) => denied(v)?.at;
  it("refuses a provider's own tool in any tool list, at any depth", () => {
    expect(
      at({ tools: [{ name: "Bash" }, { type: "web_search_20250305", name: "web_search" }] }),
    ).toBe("body.tools[1].type");
    expect(at({ tools: [{ type: "code_interpreter" }] })).toBe("body.tools[0].type");
    expect(
      at({
        input: [
          { type: "additional_tools", tools: [{ type: "namespace", tools: [{ type: "mcp" }] }] },
        ],
      }),
    ).toBe("body.input[0].tools[0].tools[0].type");
    expect(
      at({ tools: [{ type: "function" }, { type: "custom" }, { type: "namespace", tools: [] }] }),
    ).toBeUndefined();
  });

  it("refuses the request fields that keep, fetch, run or route elsewhere, at the top", () => {
    for (const f of [
      "container",
      "mcp_servers",
      "background",
      "conversation",
      "previous_response_id",
      "prompt",
      "inference_geo",
      "service_tier",
      "speed",
    ])
      expect([f, at({ [f]: "x" })]).toEqual([f, `body.${f}`]);
    // A tool's parameter may be named anything.
    expect(
      at({
        tools: [
          {
            type: "function",
            parameters: { properties: { prompt: { type: "string" }, store: { type: "boolean" } } },
          },
        ],
      }),
    ).toBeUndefined();
    expect(at({ store: true })).toBe("body.store");
    expect(at({ store: false })).toBeUndefined();
  });

  it("refuses a block that reads a file or a page, and a file named in a block, at any depth", () => {
    expect(
      at({
        messages: [
          {
            role: "user",
            content: [
              { type: "tool_result", content: [{ type: "document", source: { type: "base64" } }] },
            ],
          },
        ],
      }),
    ).toBe("body.messages[0].content[0].content[0].type");
    expect(
      at({
        input: [{ type: "function_call_output", output: [{ type: "input_file", file_data: "x" }] }],
      }),
    ).toBe("body.input[0].output[0].type");
    expect(
      at({
        messages: [
          { role: "user", content: [{ type: "image", source: { type: "file", file_id: "f" } }] },
        ],
      }),
    ).toBe("body.messages[0].content[0].source");
    expect(
      at({ input: [{ type: "input_image", image_url: "data:image/png;base64,AA", file_id: "f" }] }),
    ).toBe("body.input[0].file_id");
    expect(
      at({
        input: [{ type: "input_image", image_url: "data:image/png;base64,AA", file_url: "u" }],
      }),
    ).toBe("body.input[0].file_url");
    // What the model wrote as a tool call's arguments is data, whatever it says.
    expect(
      at({
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool_use", input: { type: "document", file_id: "x" } }],
          },
        ],
      }),
    ).toBeUndefined();
  });

  it("refuses a header never seen, through the whole decision", () => {
    expect(
      refused(
        decide(
          { ...incoming(claude), headers: { ...incoming(claude).headers, "x-new": "1" } },
          grantFor("anthropic", "claude-opus-5-5"),
          shapes,
          UPSTREAMS,
        ),
      ),
    ).toEqual([400, "header x-new"]);
  });

  it("names Codex as the caller on a ChatGPT plan when the CLI did not", () => {
    const headers = { ...incoming(codex).headers };
    delete headers.originator;
    const d = forward(
      decide(
        { ...incoming(codex), headers },
        grantFor("openai", "gpt-6.1-sol", chatgpt),
        shapes,
        UPSTREAMS,
      ),
    );
    expect(d.headers.originator).toBe("codex_exec");
  });
});
