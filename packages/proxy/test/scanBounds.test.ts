// What one stream's scan keeps (its windows and at most `MAX_CHANNELS` channels), and the edges of
// what each window reads: (a) the raw text, (b) the string values, (c) those read as JSON text,
// (d) one channel per kind of event and path.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Json } from "../src/json.ts";
import { holdsSecret } from "../src/reduce.ts";
import {
  KNOWN_SECRETS,
  knownSecrets,
  MAX_CHANNEL_NAME,
  MAX_CHANNELS,
  SecretScan,
  utf8Length,
} from "../src/scan.ts";

const KEY = "sk-ant-api03-PLANTED0bounds0Q7vX2mN9pL4kR8tY6wE1z";
const P1 = KEY.slice(0, 20);
const P2 = KEY.slice(20);
// A ChatGPT access token is a long JWT: its forms make the widest windows.
const JWT = `eyJ${"x".repeat(2_000)}`;
const uEsc = (s: string) =>
  [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

/** `v` fed as the relay feeds it, its raw text left out so only the other windows can find. */
const feed = (scan: SecretScan, v: Record<string, unknown>) =>
  scan.holds("", v.type as string, v as Json);
const delta = (index: number, d: Record<string, unknown>) => ({
  type: "content_block_delta",
  index,
  delta: d,
});
const text = (index: number, t: string) => delta(index, { type: "text_delta", text: t });
const input = (index: number, p: string) =>
  delta(index, { type: "input_json_delta", partial_json: p });

describe("what a stream's scan keeps", () => {
  it("at most `MAX_CHANNELS` channels, the one used longest ago let go", () => {
    const scan = new SecretScan([KEY]);
    // The first channel's half, then as many other channels as the cap: it is let go.
    expect(feed(scan, { type: "k0", v: P1 })).toBe(false);
    for (let i = 1; i <= MAX_CHANNELS; i++) {
      expect(feed(scan, { type: `k${i}`, v: "~" })).toBe(false);
      expect(scan.channelCount()).toBeLessThanOrEqual(MAX_CHANNELS);
    }
    expect(scan.channelCount()).toBe(MAX_CHANNELS);
    expect(feed(scan, { type: "k0", v: P2 })).toBe(false);
  });

  it("a channel used again is the most recently used: one fewer, and it is kept", () => {
    const scan = new SecretScan([KEY]);
    expect(feed(scan, { type: "k0", v: P1 })).toBe(false);
    for (let i = 1; i < MAX_CHANNELS; i++)
      expect(feed(scan, { type: `k${i}`, v: "~" })).toBe(false);
    expect(scan.channelCount()).toBe(MAX_CHANNELS);
    expect(feed(scan, { type: "k0", v: P2 })).toBe(true);
  });

  it("a channel used again within the cap keeps its half, however many others came between", () => {
    const scan = new SecretScan([KEY]);
    expect(feed(scan, { type: "k0", v: KEY.slice(0, 10) })).toBe(false);
    for (let i = 1; i < MAX_CHANNELS; i++)
      expect(feed(scan, { type: `k${i}`, v: "~" })).toBe(false);
    // Used again here, it is the newest: one more other does not let it go.
    expect(feed(scan, { type: "k0", v: KEY.slice(10, 20) })).toBe(false);
    expect(feed(scan, { type: "kx", v: "~" })).toBe(false);
    expect(feed(scan, { type: "k0", v: P2 })).toBe(true);
  });

  it("a channel's name is at most `MAX_CHANNEL_NAME` characters: longer names share it by their start", () => {
    const scan = new SecretScan([KEY]);
    const long = "n".repeat(MAX_CHANNEL_NAME);
    // Two names alike in their first characters: one channel, so the halves join.
    expect(feed(scan, { type: "k", [`${long}a`]: P1, x: "~" })).toBe(false);
    expect(feed(scan, { type: "k", [`${long}b`]: P2 })).toBe(true);
    expect(scan.channelCount()).toBe(2);
  });

  it("keeps nothing, and finds nothing, without a secret", () => {
    for (const secrets of [[], [""]]) {
      const scan = new SecretScan(secrets);
      for (let i = 0; i < 100; i++) {
        expect(scan.holds(KEY, "content_block_delta", text(i, KEY) as Json)).toBe(false);
      }
      expect(scan.channelCount()).toBe(0);
    }
  });

  it("nothing for an empty value, a kind's name or an id", () => {
    const scan = new SecretScan([KEY]);
    expect(feed(scan, { type: "t", id: "a", item_id: "b", call_id: "c", v: "" })).toBe(false);
    expect(scan.channelCount()).toBe(0);
  });

  it("honest tool input, code full of escapes split anywhere, is read through to its end", () => {
    const code = Array.from(
      { length: 2_000 },
      (_, i) => `line ${i}: say("hi\\tthere") \\\\ path\\n`,
    ).join("");
    const json = JSON.stringify({ path: "a.ts", content: code });
    for (const secrets of [[KEY], [KEY, JWT]]) {
      const scan = new SecretScan(secrets);
      let seed = 1;
      let stopped = false;
      for (let at = 0; at < json.length && !stopped; ) {
        seed = (seed * 16_807) % 2_147_483_647;
        const n = 1 + (seed % 40);
        const v = input(0, json.slice(at, at + n));
        stopped = scan.holds(JSON.stringify(v), v.type, v as Json);
        at += n;
      }
      expect([secrets.length, stopped]).toEqual([secrets.length, false]);
    }
  });

  it("counts UTF-8 bytes, as the relay's bound does", () => {
    expect([utf8Length("a"), utf8Length("é"), utf8Length("€"), utf8Length("𝄞")]).toEqual([
      1, 2, 3, 4,
    ]);
  });
});

describe("what each window catches", () => {
  it("(a) the raw text, across events: a secret in an event's name or a key", () => {
    const scan = new SecretScan([KEY]);
    expect(scan.holds(`event: ${P1}`, "x", {})).toBe(false);
    expect(scan.holds(`${P2}\n`, "x", {})).toBe(true);
    // A key is no value: only the raw window sees it.
    expect(new SecretScan([KEY]).holds(`{"${KEY}":1}`, "x", { [KEY]: 1 })).toBe(true);
    expect(new SecretScan([KEY]).holds("", "x", { [KEY]: 1 })).toBe(false);
  });

  it("(b) the values in order, across fields and events, a kind's name and an id left out", () => {
    const scan = new SecretScan([KEY]);
    expect(feed(scan, { type: "a", one: P1 })).toBe(false);
    expect(feed(scan, { type: "b", id: "x", item_id: "y", other: P2 })).toBe(true);
    // A value named otherwise between them keeps them apart.
    const apart = new SecretScan([KEY]);
    expect(feed(apart, { type: "a", one: P1 })).toBe(false);
    expect(feed(apart, { type: "b", name: "x", other: P2 })).toBe(false);
  });

  it("(b) and (d) as they come, where reading them as JSON text would eat the join", () => {
    const hex = [...new TextEncoder().encode(KEY)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const [h1, h2] = [hex.slice(0, 30), hex.slice(30)];
    // `\u00` takes the first two digits of the half after it: read as JSON text, the form is gone.
    const values = new SecretScan([KEY]);
    expect(feed(values, { type: "a", one: `\\u00${h1}` })).toBe(false);
    expect(feed(values, { type: "b", two: h2 })).toBe(true);
    // The same in one channel, other text between them: only the channel as it comes holds both.
    const channel = new SecretScan([KEY]);
    expect(feed(channel, { type: "a", one: `\\u00${h1}` })).toBe(false);
    expect(feed(channel, { type: "x", other: "~" })).toBe(false);
    expect(feed(channel, { type: "a", one: h2 })).toBe(true);
  });

  it("(c) the values read as JSON text, an escape left open carried into the next", () => {
    const scan = new SecretScan([KEY]);
    const escaped = uEsc(KEY);
    // Split inside an escape, across two fields of two kinds: no channel holds both.
    expect(feed(scan, { type: "a", one: escaped.slice(0, 9) })).toBe(false);
    expect(feed(scan, { type: "b", two: escaped.slice(9) })).toBe(true);
    // A whole escaped secret in one string, JSON text the CLI parses.
    expect(feed(new SecretScan([KEY]), { type: "c", arguments: `{"k":"${escaped}"}` })).toBe(true);
  });

  it("(d) one channel's values in order, other text between them elsewhere", () => {
    const scan = new SecretScan([KEY]);
    expect(feed(scan, text(0, P1))).toBe(false);
    expect(feed(scan, delta(1, { type: "thinking_delta", thinking: "x".repeat(200) }))).toBe(false);
    expect(feed(scan, text(2, P2))).toBe(true);
    // Every item of an array is one step: two items of one array are one channel.
    const items = new SecretScan([KEY]);
    expect(
      feed(items, {
        type: "response.output_item.done",
        item: { content: [{ text: P1 }, { annotations: ["~"] }, { text: P2 }] },
      }),
    ).toBe(true);
  });

  it("(d) as JSON text: an escape left open in one channel's value finished by its next", () => {
    const scan = new SecretScan([KEY]);
    const json = `{"cmd":"${uEsc(KEY)}"}`;
    expect(feed(scan, input(0, json.slice(0, 13)))).toBe(false);
    expect(feed(scan, delta(1, { type: "thinking_delta", thinking: "~" }))).toBe(false);
    expect(feed(scan, input(0, json.slice(13)))).toBe(true);
  });

  it("data that is no JSON is one value, read as text", () => {
    const scan = new SecretScan([KEY]);
    expect(scan.holds("", "", `[DONE] ${uEsc(KEY)}`)).toBe(true);
  });

  it("a one-character secret is not found everywhere: an empty form is no form (review 5, M9)", () => {
    expect(holdsSecret("nothing of it here", ["q"])).toBe(false);
    expect(holdsSecret("a q here", ["q"])).toBe(true);
  });
});

describe("named mutants of review 6 (S14, S5, S6, S8, S9)", () => {
  it("forms are kept worked out for so many secrets at once, no more (S14)", () => {
    for (let i = 0; i < 2 * KNOWN_SECRETS; i++) new SecretScan([`sk-ant-api03-PLANTED0known${i}`]);
    expect(knownSecrets()).toBeLessThanOrEqual(KNOWN_SECRETS);
  });

  it("an escape that is none is text as written: it neither hides nor makes a secret (S5, S6, S8, S9)", () => {
    const tool = (value: string) => feed(new SecretScan([KEY]), input(0, value));
    // No secret where a letter is not one of its own (an escape that is none kept as written).
    expect(tool(`${KEY.slice(0, 12)}\\z${KEY.slice(12)}`)).toBe(false);
    expect(tool(`${KEY.slice(0, 12)}\\${KEY.slice(12)}`)).toBe(false);
    // A secret after an escape broken off: the next escape is read afresh.
    expect(tool(`\\u00${uEsc(KEY)}`)).toBe(true);
  });
});

describe("named mutants of review 10 (S1-S3, S5, S6b, L3)", () => {
  it("keeps its stated bounds (S1-S3)", () => {
    expect([MAX_CHANNELS, MAX_CHANNEL_NAME, KNOWN_SECRETS]).toEqual([256, 512, 64]);
  });

  it("reads an escape it knows as that character: a written tab is a tab, never a backslash and a letter (S6b)", () => {
    // Honest text holding a quote and then a control character is written `\"` and `\t` (or `\b`,
    // `\f`, `\n`, `\r`); read with escapes undone it is the quote and the character again, not a
    // credential spelled with a backslash and that letter.
    for (const [letter, char] of [
      ["t", "\t"],
      ["b", "\b"],
      ["f", "\f"],
      ["n", "\n"],
      ["r", "\r"],
    ]) {
      const scan = new SecretScan([`x"\\${letter}est_secret_1234`]);
      const data = { v: `x"${char}est_secret_1234` };
      expect([letter, scan.holds(`data: ${JSON.stringify(data)}\n\n`, "k", data)]).toEqual([
        letter,
        false,
      ]);
    }
  });

  it("reads what is written with JSON escapes undone too, so an id holding a quote or a backslash is caught whole (L3)", () => {
    const secret = 'sk-ant-a"b\\c-123456789012345678901234';
    const scan = new SecretScan([secret]);
    const data = { type: "response.output_item.added", item: { id: secret } };
    expect(scan.holds(`data: ${JSON.stringify(data)}\n\n`, data.type, data)).toBe(true);
  });

  it("holds no long value alive once its tail is kept: tails are copies (S5)", () => {
    const script = fileURLToPath(new URL("./heap/flat.ts", import.meta.url));
    const out = execFileSync(
      process.execPath,
      ["--expose-gc", "--experimental-transform-types", "--no-warnings", script],
      { encoding: "utf8" },
    );
    const { held, channels } = JSON.parse(out) as { held: number; channels: number };
    // Forty values of half a million characters: kept whole, they would hold 20 MB or more.
    expect(channels).toBe(40);
    expect(held).toBeLessThan(2 * 1024 * 1024);
  });
});
