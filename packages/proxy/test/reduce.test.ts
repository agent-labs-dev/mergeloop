// A provider's own words, reduced to what this code writes: types and codes from lists, a message
// only where it is one the pinned CLIs parse, headers by pattern. An echo of a secret, in any
// letter case or encoding, reaches nothing the CLI gets.
import { describe, expect, it } from "vitest";
import { type Json, parse } from "../src/json.ts";
import {
  FAILED_ID,
  holdsSecret,
  leaks,
  MAX_DIGITS,
  MAX_ERROR,
  reduceError,
  reduceFrame,
  refusingFrame,
  refusingStatus,
  responseHeaders,
  SHORTEST_SECRET,
  secretForms,
  WITHHELD,
} from "../src/reduce.ts";

const KEY = "sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ";
const TOKEN = "job-token-5d1c0e9a7b3f42e8";
const SECRETS = [KEY, TOKEN];
/** The job's granted model. */
const MODEL = "claude-fable-5-1";
const bytes = (s: string) => new TextEncoder().encode(s);
const value = (s: string) => {
  const r = parse(bytes(s));
  if ("error" in r) throw new Error(s);
  return r.value;
};

/** Every form an echo of `s` could take. */
const echoes = (s: string) => [
  s,
  s.toUpperCase(),
  s.toLowerCase(),
  encodeURIComponent(s),
  btoa(s),
  btoa(s).replaceAll("+", "-").replaceAll("/", "_"),
  s.slice(10, 22),
  s.slice(10, 22).toUpperCase(),
];

describe("leaks", () => {
  it("finds a run of 8 of a secret in any letter case or encoding, and nothing shorter", () => {
    for (const e of echoes(KEY)) expect([e, leaks(`said ${e}.`, SECRETS)]).toEqual([e, true]);
    expect(leaks(`x${KEY.slice(5, 12)}y`, SECRETS)).toBe(false);
    expect(leaks("id=abc123;", ["abc123"])).toBe(true);
    expect(leaks("anything", [""])).toBe(false);
    expect(leaks("the provider refused the job's credential", SECRETS)).toBe(false);
    // A secret with characters an encoding changes.
    const odd = "sk/ant+key=Ab cd~ef";
    expect(leaks(`said ${encodeURIComponent(odd)}`, [odd])).toBe(true);
    expect(leaks(`said ${btoa(odd).replaceAll("+", "-").replaceAll("/", "_")}`, [odd])).toBe(true);
  });
});

describe("holdsSecret", () => {
  it("finds a whole secret in any of its forms, never a part of one", () => {
    for (const e of echoes(KEY).slice(0, 6))
      expect([e, holdsSecret(`x ${e} y`, SECRETS)]).toEqual([e, true]);
    expect(holdsSecret(`the key starts ${KEY.slice(0, 13)}`, SECRETS)).toBe(false);
    expect(holdsSecret("anything", [""])).toBe(false);
  });
});

describe("reduceError", () => {
  it("401 and 403 are a fixed body in each API's shape, whatever the provider said", () => {
    const said = bytes(JSON.stringify({ error: { type: "invalid_api_key", message: KEY } }));
    expect(value(reduceError("messages", 401, said, SECRETS, MODEL))).toEqual({
      type: "error",
      error: { type: "authentication_error", message: "the provider refused the job's credential" },
    });
    expect(value(reduceError("responses", 403, said, SECRETS, MODEL))).toEqual({
      error: { type: "permission_error", message: "the provider refused the job's credential" },
    });
  });

  it("keeps a listed type and code, and writes its own message for any the CLIs do not parse", () => {
    const said = JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "context_length_exceeded",
        param: "input",
        message: "Your input exceeds the context window of this model.",
        details: [KEY],
      },
    });
    expect(value(reduceError("responses", 400, bytes(said), SECRETS, MODEL))).toEqual({
      error: {
        type: "invalid_request_error",
        code: "context_length_exceeded",
        message: "the provider answered 400 (context_length_exceeded)",
      },
    });
  });

  it("passes a message the pinned Claude Code parses, whose only free parts are digits", () => {
    for (const message of [
      "prompt is too long: 210345 tokens > 200000 maximum",
      "input length and `max_tokens` exceed context limit: 190000 + 128000 > 200000, decrease input length or `max_tokens` and try again",
      "max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for claude-fable-5-1",
      "Overloaded",
    ]) {
      const said = JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message },
      });
      expect(value(reduceError("messages", 400, bytes(said), SECRETS, MODEL))).toEqual({
        type: "error",
        error: { type: "invalid_request_error", message },
      });
    }
    // The same messages with anything else in them are this code's own.
    for (const message of [
      `prompt is too long: 1 tokens > 2 maximum ${KEY}`,
      `prompt is too long: ${KEY} tokens > 2 maximum`,
      "max_tokens: 1 > 2, which is the maximum allowed number of output tokens for sk-ANT-x",
    ]) {
      const said = JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message },
      });
      expect(
        (
          value(reduceError("messages", 400, bytes(said), SECRETS, MODEL)) as {
            error: { message: string };
          }
        ).error.message,
      ).toBe("the provider answered 400 (invalid_request_error)");
    }
  });

  it("carries no echo of a secret in any form, wherever the provider puts it", () => {
    for (const e of [...echoes(KEY), ...echoes(TOKEN)]) {
      for (const said of [
        { error: { type: "rate_limit_error", message: `limit for ${e}` } },
        { error: { type: e, code: e, message: "m", param: e } },
        { error: { type: "api_error", message: "m", [e]: e }, request_id: e },
        { type: "error", error: { type: "overloaded_error", message: e } },
      ])
        for (const [api, status] of [
          ["messages", 429],
          ["responses", 500],
          ["responses", 400],
          ["messages", 529],
        ] as const) {
          const out = reduceError(api, status, bytes(JSON.stringify(said)), SECRETS, MODEL);
          expect([e, out, leaks(out, SECRETS)]).toEqual([e, out, false]);
        }
    }
  });

  it("writes a model's name only as the job's own: any other name, or an echo in its place, is not written", () => {
    const said = (name: string) =>
      bytes(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: `max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for ${name}`,
          },
        }),
      );
    expect(value(reduceError("messages", 400, said(MODEL), SECRETS, MODEL))).toEqual({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: `max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for ${MODEL}`,
      },
    });
    // A hex echo of the key, a shifted base64 one, another model: none fits.
    const hex = [...KEY]
      .map((c) => c.charCodeAt(0).toString(16))
      .join("")
      .slice(0, 64);
    for (const name of [
      hex,
      btoa(`x${KEY}`).toLowerCase(),
      "claude-opus-5-5",
      "zq9plainsecretvalue",
    ]) {
      const out = reduceError("messages", 400, said(name), [...SECRETS, name], MODEL);
      expect([name, value(out)]).toEqual([
        name,
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "the provider answered 400 (invalid_request_error)",
          },
        },
      ]);
    }
  });

  it("writes a 402 on the Messages API as Anthropic's own words for no credit, which Claude Code reads as unavailable", () => {
    const said = bytes(
      JSON.stringify({ error: { message: `Insufficient credits for ${KEY}`, code: 402 } }),
    );
    expect(value(reduceError("messages", 402, said, SECRETS, MODEL))).toEqual({
      type: "error",
      error: {
        type: "billing_error",
        message:
          "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
      },
    });
  });

  it("has a second line: a secret with a run of eight digits, which a count can hold, is withheld", () => {
    // A key of the shortest length with eight digits in a row, as a key can have.
    const digits = "20971520";
    const secret = `sk-test-${digits}${"x".repeat(SHORTEST_SECRET - 16)}`;
    const said = bytes(
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: `prompt is too long: ${digits} tokens > 200000 maximum`,
        },
      }),
    );
    expect(value(reduceError("messages", 400, said, [secret], MODEL))).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: WITHHELD },
    });
  });

  it("a type or code not on the list is replaced by the status's", () => {
    for (const type of [KEY, "Rate Limit!", "made_up_error"]) {
      const said = bytes(JSON.stringify({ error: { type, code: type, message: "m" } }));
      expect(value(reduceError("responses", 429, said, SECRETS, MODEL))).toEqual({
        error: {
          type: "rate_limit_error",
          message: "the provider answered 429 (rate_limit_error)",
        },
      });
    }
  });

  it("keeps when a plan's usage limit resets, as numbers only", () => {
    const said = JSON.stringify({
      error: { type: "usage_limit_reached", resets_at: 1_900_000_000, resets_in_seconds: "soon" },
    });
    expect(value(reduceError("responses", 429, bytes(said), SECRETS, MODEL))).toEqual({
      error: {
        type: "usage_limit_reached",
        message: "the provider answered 429 (usage_limit_reached)",
        resets_at: 1_900_000_000,
      },
    });
  });

  it("a body that is no JSON, is cut, or names no error is the status's own", () => {
    for (const [status, type] of [
      [404, "not_found_error"],
      [413, "request_too_large"],
      [429, "rate_limit_error"],
      [500, "api_error"],
      [529, "overloaded_error"],
      [422, "invalid_request_error"],
    ] as const)
      for (const raw of [bytes(`<html>${KEY}</html>`), undefined, bytes('{"ok":true}')])
        expect(value(reduceError("messages", status, raw, SECRETS, MODEL))).toEqual({
          type: "error",
          error: { type, message: `the provider answered ${status} (${type})` },
        });
  });

  it("is small whatever the provider sent", () => {
    const many = JSON.stringify({ error: { type: "api_error", message: "m".repeat(60_000) } });
    expect(reduceError("responses", 500, bytes(many), SECRETS, MODEL).length).toBeLessThan(
      MAX_ERROR / 64,
    );
  });
});

describe("reduceFrame", () => {
  it("writes a Messages error frame of the listed type and its own message", () => {
    const frame = value(
      JSON.stringify({ type: "error", error: { type: "overloaded_error", message: KEY, x: 1 } }),
    );
    expect(value(reduceFrame("messages", "error", frame, SECRETS, MODEL))).toEqual({
      type: "error",
      error: {
        type: "overloaded_error",
        message: "the provider's stream failed (overloaded_error)",
      },
    });
  });

  it("writes a failed response's status and code, an id minted here, nothing of its output", () => {
    const frame = (id: string) =>
      value(
        JSON.stringify({
          type: "response.failed",
          sequence_number: 4,
          response: {
            id,
            status: "failed",
            output: [{ type: "message", content: [{ text: KEY }] }],
            error: { code: "server_error", message: `failed for ${TOKEN}` },
          },
        }),
      );
    expect(
      value(reduceFrame("responses", "response.failed", frame("resp_1"), SECRETS, MODEL)),
    ).toEqual({
      type: "response.failed",
      sequence_number: 4,
      response: {
        id: FAILED_ID,
        object: "response",
        status: "failed",
        error: { code: "server_error", message: "the provider's stream failed (server_error)" },
      },
    });
    // The provider's id is never copied: one holding the key or the token, or any other, is
    // replaced by the one minted here, and the rest is as built.
    for (const id of [`resp_${KEY.slice(13)}`, `resp_${TOKEN.replaceAll("-", "")}`, "resp_1"]) {
      const out = reduceFrame("responses", "response.failed", frame(id), SECRETS, MODEL);
      expect(leaks(out, SECRETS)).toBe(false);
      expect((value(out) as { response: { id: string } }).response.id).toBe(FAILED_ID);
    }
  });

  it("carries no echo of a secret in any form, wherever the provider puts it in a frame", () => {
    for (const e of [...echoes(KEY), ...echoes(TOKEN)])
      for (const [api, event, frame] of [
        [
          "responses",
          "response.failed",
          {
            type: "response.failed",
            sequence_number: 3,
            response: { id: `resp_${e}`, error: { code: e, message: e } },
          },
        ],
        ["responses", "error", { type: "error", code: e, message: `x ${e}`, sequence_number: 1 }],
        ["messages", "error", { type: "error", error: { type: e, message: e } }],
      ] as const) {
        const out = reduceFrame(api, event, frame as never, SECRETS, MODEL);
        expect([e, out, leaks(out, SECRETS)]).toEqual([e, out, false]);
        expect(out).not.toContain(WITHHELD);
      }
  });

  it("has a second line in a frame too: a run of eight digits of a secret is withheld", () => {
    const digits = "20971520";
    const secret = `sk-test-${digits}${"x".repeat(SHORTEST_SECRET - 16)}`;
    const frame = {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: `prompt is too long: ${digits} tokens > 200000 maximum`,
      },
    };
    expect(value(reduceFrame("messages", "error", frame, [secret], MODEL))).toEqual({
      type: "error",
      error: { type: "api_error", message: WITHHELD },
    });
  });

  it("a frame that is no JSON object is the API's own failure", () => {
    expect(value(reduceFrame("messages", "error", undefined, SECRETS, MODEL))).toEqual({
      type: "error",
      error: { type: "api_error", message: "the provider's stream failed (api_error)" },
    });
    expect(value(reduceFrame("responses", "error", KEY, SECRETS, MODEL))).toEqual({
      type: "error",
      code: "server_error",
      message: "the provider's stream failed (server_error)",
    });
  });
});

describe("refusals", () => {
  it("401, 402, 403, 429 and every 5xx are; any other status is the request's own", () => {
    for (const s of [401, 402, 403, 429, 500, 502, 503, 529])
      expect(refusingStatus(s), `${s}`).toBe(true);
    for (const s of [400, 404, 405, 409, 413, 422, 302])
      expect(refusingStatus(s), `${s}`).toBe(false);
  });

  it("a stream's error frame is one when it names the key, credit, a limit, an overload or an outage", () => {
    for (const [type, refusing] of [
      ["authentication_error", true],
      ["permission_error", true],
      ["billing_error", true],
      ["rate_limit_error", true],
      ["overloaded_error", true],
      ["api_error", true],
      ["invalid_request_error", false],
      ["not_found_error", false],
    ] as const)
      expect(refusingFrame({ type: "error", error: { type, message: "" } }), type).toBe(refusing);
    for (const [code, refusing] of [
      ["insufficient_quota", true],
      ["rate_limit_exceeded", true],
      ["server_error", true],
      ["invalid_api_key", true],
      ["usage_limit_reached", true],
      ["context_length_exceeded", false],
      ["invalid_prompt", false],
    ] as const) {
      expect(refusingFrame({ type: "error", code, message: "" }), code).toBe(refusing);
      expect(
        refusingFrame({ type: "response.failed", response: { error: { code, message: "" } } }),
        code,
      ).toBe(refusing);
    }
  });
});

describe("responseHeaders", () => {
  it("keeps only what the CLIs read, each only as a value of its kind, no id of the provider's", () => {
    const h = new Headers({
      "content-type": "text/event-stream",
      "retry-after": "3",
      "retry-after-ms": "3000",
      "request-id": "req_011CVa",
      "x-request-id": KEY.slice(4, 20),
      "x-should-retry": "true",
      "set-cookie": "a=b",
      "x-api-key": KEY,
      "anthropic-ratelimit-requests-remaining": "9",
    });
    expect(Object.fromEntries(responseHeaders(h, SECRETS))).toEqual({
      "retry-after": "3",
      "retry-after-ms": "3000",
      "x-should-retry": "true",
    });
    const odd = new Headers({
      "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT",
      "x-should-retry": "TRUE",
    });
    expect(Object.fromEntries(responseHeaders(odd, SECRETS))).toEqual({});
  });
});

describe("the forms of a secret looked for (review 4, F6)", () => {
  const forms = [KEY, TOKEN].flatMap((s) => secretForms(s));
  const b64 = (s: string) => btoa(s);
  const url = (s: string) => s.replaceAll("+", "-").replaceAll("/", "_");

  it("are the secret, URL-encoded, base64 and base64url at every alignment, and hex", () => {
    // One whose base64 has both characters the two alphabets spell differently.
    const odd = "sk-ant-api03-?>~?>~?>~?>~0123456789";
    expect(/[+/]/.test(btoa(odd)) && /[+/]/.test(btoa(`x${odd}y`))).toBe(true);
    for (const s of [KEY, TOKEN, odd]) {
      const whole = [
        s,
        b64(s),
        b64(s).replace(/=+$/, ""),
        url(b64(s)),
        url(b64(s)).replace(/=+$/, ""),
        // Within a longer encoded text, after one and after two bytes of other text.
        b64(`x${s}y`),
        b64(`xy${s}z`),
        url(b64(`x${s}y`)),
        url(b64(`xy${s}z`)),
        [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, "0")).join(""),
      ];
      for (const w of [...whole, ...whole.map((x) => x.toUpperCase())])
        expect([s.slice(0, 6), w, holdsSecret(`said ${w}.`, [s])]).toEqual([
          s.slice(0, 6),
          w,
          true,
        ]);
    }
    // Nine forms each at most: the secret, URL-encoded (here itself), three of each alphabet, hex.
    expect(forms.length).toBeLessThanOrEqual(2 * 9);
  });

  it("a form with one character changed is not the secret", () => {
    for (const f of forms) {
      // Changed in a way no letter case undoes.
      const changed = `${f.slice(0, 10)}${f[10]?.toLowerCase() === "q" ? "z" : "q"}${f.slice(11)}`;
      expect(holdsSecret(changed, [KEY, TOKEN])).toBe(false);
    }
  });
});

describe("digits slots (review 3, R2)", () => {
  it("a secret of digits in a sequence number is never written, and what is withheld is constants only", () => {
    const digits = "209715200123";
    for (const frame of [
      {
        type: "response.failed",
        sequence_number: Number(digits),
        response: { error: { code: "server_error", message: "x" } },
      },
      {
        type: "error",
        sequence_number: Number(digits),
        code: "server_error",
        message: `prompt is too long: ${digits.slice(0, 8)} tokens > 1 maximum`,
      },
    ]) {
      const out = reduceFrame("responses", frame.type, frame as unknown as Json, [digits], MODEL);
      expect(out).not.toContain(digits);
      expect(out).not.toContain(digits.slice(0, 9));
    }
    const leaky = reduceFrame(
      "responses",
      "error",
      {
        type: "error",
        sequence_number: 7,
        code: "server_error",
        message: `prompt is too long: ${digits.slice(0, 8)} tokens > 1 maximum`,
      },
      [digits.slice(0, 8)],
      MODEL,
    );
    expect(value(leaky)).toEqual({ type: "error", code: "server_error", message: WITHHELD });
  });

  it("each slot takes only as many digits as its field can hold; a longer value is not written", () => {
    const long = "1".repeat(MAX_DIGITS + 1);
    const said = bytes(
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: `prompt is too long: ${long} tokens > 200000 maximum`,
        },
      }),
    );
    expect(
      (value(reduceError("messages", 400, said, SECRETS, MODEL)) as { error: { message: string } })
        .error.message,
    ).toBe("the provider answered 400 (invalid_request_error)");
    const resets = bytes(
      JSON.stringify({
        error: { type: "usage_limit_reached", resets_at: 10 ** MAX_DIGITS, resets_in_seconds: 60 },
      }),
    );
    expect(value(reduceError("responses", 429, resets, SECRETS, MODEL))).toEqual({
      error: {
        type: "usage_limit_reached",
        message: "the provider answered 429 (usage_limit_reached)",
        resets_in_seconds: 60,
      },
    });
  });

  it("each slot at its bound is written, and one digit past it is not (review 4, F6)", () => {
    const at = (n: number) => "9".repeat(n);
    const past = (n: number) => `1${"0".repeat(n)}`;
    const message = (m: string) => {
      const said = bytes(
        JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: m } }),
      );
      return (
        value(reduceError("messages", 400, said, [], MODEL)) as { error: { message: string } }
      ).error.message;
    };
    const FALLBACK = "the provider answered 400 (invalid_request_error)";
    const patterns = [
      (d: ReadonlyArray<string>) => `prompt is too long: ${d[0]} tokens > ${d[1]} maximum`,
      (d: ReadonlyArray<string>) =>
        `input length and \`max_tokens\` exceed context limit: ${d[0]} + ${d[1]} > ${d[2]}, decrease input length or \`max_tokens\` and try again`,
      (d: ReadonlyArray<string>) =>
        `max_tokens: ${d[0]} > ${d[1]}, which is the maximum allowed number of output tokens for ${MODEL}`,
    ];
    for (const [i, write] of patterns.entries())
      for (let slot = 0; slot < 3; slot++) {
        const fits = ["1", "1", "1"].map((d, j) => (j === slot ? at(8) : d));
        const over = ["1", "1", "1"].map((d, j) => (j === slot ? past(8) : d));
        if (i !== 1 && slot === 2) continue;
        expect([i, slot, message(write(fits))]).toEqual([i, slot, write(fits)]);
        expect([i, slot, message(write(over))]).toEqual([i, slot, FALLBACK]);
      }
    const resets = (resets_at: number, resets_in_seconds: number) =>
      value(
        reduceError(
          "responses",
          429,
          bytes(
            JSON.stringify({
              error: { type: "usage_limit_reached", resets_at, resets_in_seconds },
            }),
          ),
          [],
          MODEL,
        ),
      ) as { error: Record<string, unknown> };
    expect(resets(Number(at(10)), Number(at(8))).error).toMatchObject({
      resets_at: Number(at(10)),
      resets_in_seconds: Number(at(8)),
    });
    const over = resets(Number(past(10)), Number(past(8))).error;
    expect(["resets_at" in over, "resets_in_seconds" in over]).toEqual([false, false]);
    const frame = (sequence_number: number) =>
      value(
        reduceFrame(
          "responses",
          "error",
          { type: "error", sequence_number, code: "server_error", message: "x" },
          [],
          MODEL,
        ),
      ) as Record<string, unknown>;
    expect(frame(Number(at(9))).sequence_number).toBe(Number(at(9)));
    expect("sequence_number" in frame(Number(past(9)))).toBe(false);
  });

  it("no slot can hold the shortest secret this deployment has", () => {
    expect(MAX_DIGITS).toBeLessThan(SHORTEST_SECRET);
  });

  it("copies no provider id into a header", () => {
    const h = new Headers({
      "request-id": "req_011CVa",
      "x-request-id": btoa(`x${KEY}`).slice(0, 60),
      "retry-after": "3",
    });
    expect(Object.fromEntries(responseHeaders(h, SECRETS))).toEqual({ "retry-after": "3" });
  });
});

describe("headers, second line", () => {
  it("drops a number that is a run of eight digits of a secret", () => {
    const secret = `sk-test-20971520${"x".repeat(SHORTEST_SECRET - 16)}`;
    const h = new Headers({ "retry-after-ms": "20971520", "retry-after": "3" });
    expect(Object.fromEntries(responseHeaders(h, [secret]))).toEqual({ "retry-after": "3" });
  });
});
