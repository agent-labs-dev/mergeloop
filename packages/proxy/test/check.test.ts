// A body is read one way only, and a request passes only if the recordings showed everything in it.
import { describe, expect, it } from "vitest";
import { recorded } from "../record/derive.ts";
import { checkBody, checkHeaders, checkRoute, MAX_FREE_HEADER } from "../src/check.ts";
import { encode, type Json, MAX_DEPTH, parse } from "../src/json.ts";
import type { Recorded, Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };

const shapes = shapesJson as unknown as Shapes;
const requests = recorded();
const bytes = (s: string) => new TextEncoder().encode(s);

/** The first thing the recordings never showed in `r`, as `check` names it. */
const unseen = (r: Recorded) => {
  const found = checkRoute(shapes, r.method, r.path);
  if ("unseen" in found) return found.unseen.at;
  const headers = Object.fromEntries(
    Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const h = checkHeaders(headers, found.shape);
  if (h !== undefined) return h.at;
  const parsed = r.body === "" ? undefined : parse(bytes(r.body));
  if (parsed !== undefined && "error" in parsed) return `parse: ${parsed.error.why}`;
  return checkBody(parsed?.value, found.shape)?.at;
};

const lowered = (r: Recorded) =>
  Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]));
const lastMessages = requests.findLast((r) =>
  r.path.startsWith("/anthropic/v1/messages"),
) as Recorded;
const lastResponses = requests.findLast((r) =>
  r.path.startsWith("/openai/v1/responses"),
) as Recorded;
const withBody = (r: Recorded, change: (b: Record<string, Json>) => void): Recorded => {
  const b = JSON.parse(r.body) as Record<string, Json>;
  change(b);
  return { ...r, body: JSON.stringify(b) };
};

const messagesShape = shapes["POST /anthropic/v1/messages"] as Shapes[string];
const responsesShape = shapes["POST /openai/v1/responses"] as Shapes[string];

describe("the body, read one way", () => {
  it("reads every recorded body, and sends each as the bytes it came in", () => {
    for (const r of requests) {
      if (r.body === "") continue;
      const p = parse(bytes(r.body));
      expect("value" in p).toBe(true);
      if ("value" in p) expect(new TextDecoder().decode(encode(p.value))).toBe(r.body);
    }
  });

  it("refuses a key twice, at any depth", () => {
    for (const body of [
      '{"model":"a","model":"b"}',
      '{"a":{"b":1,"b":2}}',
      '{"messages":[{"role":"user","content":[{"type":"text","text":"x","type":"image"}]}]}',
    ]) {
      const p = parse(bytes(body));
      expect([body, "error" in p && p.error.why.startsWith("a key twice")]).toEqual([body, true]);
    }
  });

  it("keeps `__proto__` as a key like any other", () => {
    const p = parse(bytes('{"__proto__":{"x":1},"a":2}'));
    expect("value" in p && Object.keys(p.value as object)).toEqual(["__proto__", "a"]);
    expect("value" in p && new TextDecoder().decode(encode(p.value))).toBe(
      '{"__proto__":{"x":1},"a":2}',
    );
  });

  it("refuses what two parsers could read two ways", () => {
    const refused = (b: Uint8Array) => {
      const p = parse(b);
      return "error" in p ? p.error.why : "read";
    };
    expect(refused(bytes('{"a":"\\ud800"}'))).toBe("a lone surrogate");
    expect(refused(bytes('{"a":"\\udc00x"}'))).toBe("a lone surrogate");
    expect(refused(bytes('{"a":"\\ud800\\u0041"}'))).toBe("a lone surrogate");
    expect(refused(bytes('{"a":"\\ud83d\\ude00"}'))).toBe("read");
    // A surrogate's own bytes, as CESU-8 writes one, are not UTF-8.
    expect(refused(Uint8Array.of(0x22, 0xed, 0xa0, 0x80, 0x22))).toBe("not UTF-8");
    expect(refused(Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("{}")))).toBe("not a value");
    expect(refused(Uint8Array.of(0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d))).toBe("not UTF-8");
    expect(refused(bytes('{"a":1e400}'))).toBe("a number out of range");
    expect(refused(bytes('{"a":9007199254740993}'))).toBe("a whole number past 2^53");
    // A leading zero is not JSON: `0` is read, and `1` is left over.
    expect(refused(bytes('{"a":01}'))).toBe("an unterminated object");
    expect(refused(bytes('{"a":"x\ny"}'))).toBe("a control character in a string");
    expect(refused(bytes('{"a":1} {}'))).toBe("more after the value");
    expect(refused(bytes(`${"[".repeat(MAX_DEPTH + 1)}${"]".repeat(MAX_DEPTH + 1)}`))).toBe(
      "nested too deep",
    );
    expect(refused(bytes(`${"[".repeat(MAX_DEPTH)}${"]".repeat(MAX_DEPTH)}`))).toBe("read");
    expect(refused(bytes('{"a":"\\x"}'))).toBe("a bad escape");
  });
});

describe("the closed shape, checked", () => {
  it("passes every recorded request", () => {
    expect(requests.map(unseen).filter((u) => u !== undefined)).toEqual([]);
  });

  it("names a field never seen, at any depth", () => {
    expect(
      unseen(
        withBody(lastMessages, (b) => {
          (b.system as Array<Record<string, Json>>)[0] = {
            ...((b.system as Array<Record<string, Json>>)[0] as Record<string, Json>),
            citations: [],
          };
        }),
      ),
    ).toBe("body.system[0].citations");
    expect(
      unseen(
        withBody(lastMessages, (b) => {
          b.container = "c";
        }),
      ),
    ).toBe("body.container");
    expect(
      unseen(
        withBody(lastResponses, (b) => {
          b.previous_response_id = "r";
        }),
      ),
    ).toBe("body.previous_response_id");
  });

  it("names a block type, a value and a flag never seen", () => {
    expect(
      unseen(
        withBody(lastMessages, (b) => {
          (b.messages as Array<Record<string, Json>>).push({
            role: "user",
            content: [
              { type: "document", source: { type: "url", url: "https://example.com/a.pdf" } },
            ],
          });
        }),
      ),
    ).toMatch(/^body\.messages\[\d+\]\.content\[0\]\.type$/);
    expect(
      unseen(
        withBody(lastMessages, (b) => {
          (b.output_config as Record<string, Json>).effort = "ultra";
        }),
      ),
    ).toBe("body.output_config.effort");
    expect(
      unseen(
        withBody(lastResponses, (b) => {
          b.store = true;
        }),
      ),
    ).toBe("body.store");
    expect(
      unseen(
        withBody(lastMessages, (b) => {
          b.stream = false;
        }),
      ),
    ).toBe("body.stream");
    expect(
      unseen(
        withBody(lastMessages, (b) => {
          (b.tools as Array<Record<string, Json>>).push({
            type: "web_search_20250305",
            name: "web_search",
          });
        }),
      ),
    ).toMatch(/^body\.tools\[\d+\]\.type$/);
  });

  it("lets a tool call's arguments be whatever the model wrote", () => {
    const r = requests.findLast(
      (q) => q.path.startsWith("/anthropic/v1/messages") && q.body.includes('"tool_use"'),
    ) as Recorded;
    expect(
      unseen(
        withBody(r, (b) => {
          for (const m of b.messages as Array<{ content: Json }>)
            if (Array.isArray(m.content))
              for (const c of m.content as Array<Record<string, Json>>)
                if (c.type === "tool_use") c.input = { anything: [1, { at: "all" }] };
        }),
      ),
    ).toBeUndefined();
  });

  it("names a header, a header's value and a beta never seen", () => {
    expect(unseen({ ...lastMessages, headers: { ...lastMessages.headers, "x-new": "1" } })).toBe(
      "header x-new",
    );
    expect(
      unseen({
        ...lastMessages,
        headers: { ...lastMessages.headers, "anthropic-version": "2099-01-01" },
      }),
    ).toBe("header anthropic-version");
    expect(
      unseen({
        ...lastMessages,
        headers: {
          ...lastMessages.headers,
          "anthropic-beta": `${lastMessages.headers["anthropic-beta"]},files-api-2025-04-14`,
        },
      }),
    ).toBe("header anthropic-beta");
    expect(
      unseen({
        ...lastResponses,
        headers: { ...lastResponses.headers, "x-codex-beta-features": "something_else" },
      }),
    ).toBe("header x-codex-beta-features");
  });

  it("refuses an empty list header, and a free header too long or not plain text", () => {
    const why = (name: string, value: string) =>
      checkHeaders({ ...lowered(lastMessages), [name]: value }, messagesShape);
    expect(why("anthropic-beta", "")).toEqual({
      at: "header anthropic-beta",
      why: "an empty list",
    });
    expect(why("anthropic-beta", " , ,")).toEqual({
      at: "header anthropic-beta",
      why: "an empty list",
    });
    expect(why("user-agent", "x".repeat(MAX_FREE_HEADER + 1))?.why).toBe(
      `longer than ${MAX_FREE_HEADER} characters`,
    );
    expect(why("user-agent", "x".repeat(MAX_FREE_HEADER))).toBeUndefined();
    expect(why("user-agent", "caf\u00e9")?.why).toBe("not plain text");
    expect(why("user-agent", "a\tb")?.why).toBe("not plain text");
    const metadata = { ...lowered(lastResponses), "x-codex-turn-metadata": "x".repeat(4096) };
    expect(checkHeaders(metadata, responsesShape)).toBeUndefined();
    expect(
      checkHeaders({ ...metadata, "x-codex-turn-metadata": "x".repeat(4097) }, responsesShape)?.why,
    ).toBe("longer than 4096 characters");
  });

  it("names a type never seen, even one an object inherits", () => {
    for (const t of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      const body = JSON.parse(lastMessages.body) as Record<string, Json>;
      body.thinking = { type: t };
      expect(checkBody(body, messagesShape)).toEqual({
        at: "body.thinking.type",
        why: `the type ${JSON.stringify(t)} never seen here`,
      });
    }
  });

  it("refuses a request without a body where one was always sent", () => {
    expect(checkBody(undefined, messagesShape)).toEqual({
      at: "body",
      why: "a request without a body",
    });
  });

  it("names a route and a query never seen, and a body where none was", () => {
    expect(unseen({ ...lastMessages, path: "/anthropic/v1/messages/count_tokens?beta=true" })).toBe(
      "route POST /anthropic/v1/messages/count_tokens",
    );
    expect(unseen({ ...lastMessages, path: "/anthropic/v1/messages?beta=false" })).toBe(
      'query "beta=false"',
    );
    expect(unseen({ ...lastResponses, path: "/openai/v1/files" })).toBe(
      "route POST /openai/v1/files",
    );
    const hello = requests.find((r) => r.method === "HEAD") as Recorded;
    expect(unseen({ ...hello, body: "{}" })).toBe("body");
  });
});

describe("a refusal's path", () => {
  it("names a key a CLI sent no longer than a value is shown, however long the key", async () => {
    const { checkValue, keyShown } = await import("../src/check.ts");
    const { denied } = await import("../src/deny.ts");
    const key = "k".repeat(10_000);
    const unseen = checkValue({ [key]: 1 }, { object: {} }, "body");
    expect(unseen?.at).toBe(`body.${keyShown(key)}`);
    expect(unseen?.at.length).toBeLessThan(80);
    // A block the proxy refuses, under two keys of the CLI's: each named as short.
    const deep = denied({ [key]: { [key]: { type: "image", source: { type: "url" } } } } as Json);
    expect(deep?.at).toBe(`body.${keyShown(key)}.${keyShown(key)}.source`);
  });
});
