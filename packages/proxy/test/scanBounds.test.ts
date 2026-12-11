// What one stream's scan keeps, measured under the worst a stream's lines allow, against the bound
// its constants give; and the edges of each limit.
import { describe, expect, it } from "vitest";
import { holdsSecret } from "../src/reduce.ts";
import { MAX_LINE } from "../src/relay.ts";
import { MAX_BLOCKS, MAX_NAME, MAX_NAMES, retainedBound, SecretScan } from "../src/scan.ts";

const KEY = "sk-ant-api03-PLANTED0bounds0Q7vX2mN9pL4kR8tY6wE1z";
// A ChatGPT access token is a long JWT: its forms make the widest windows.
const JWT = `eyJ${"x".repeat(2_000)}`;

/** Feeds `data` as one event; whether the scan stopped there. */
const feed = (scan: SecretScan, data: string) => scan.holds(`data: ${data}\n\n`, data);

describe("what a stream's scan keeps (review 5, G3)", () => {
  it("never passes its bound, for many names, long names, and both, each value as long as a line allows", () => {
    for (const secrets of [[KEY], [KEY, JWT]]) {
      const shapes = {
        "many names": (i: number) => `n${i}`,
        "long names": (i: number) => `${"k".repeat(MAX_NAME - 4)}${String(i).padStart(4, "0")}`,
      };
      for (const [shape, name] of Object.entries(shapes)) {
        const scan = new SecretScan(secrets);
        const bound = retainedBound(scan.width);
        let most = 0;
        // Each event fills the line with one long value under a new name, its tail ending in an
        // open escape, so every window and every reading is full.
        for (let i = 0; i < MAX_NAMES; i++) {
          const value = `${"\\\\".repeat(Math.floor((MAX_LINE / 64 - 100) / 2))}\\u00`;
          if (feed(scan, JSON.stringify({ [name(i)]: value, a: "x".repeat(10_000) }))) break;
          most = Math.max(most, scan.retained());
        }
        expect([secrets.length, shape, most <= bound]).toEqual([secrets.length, shape, true]);
        expect(most).toBeGreaterThan(0);
      }
    }
    // The bound itself, in characters, for a long token: a few megabytes at most.
    expect(retainedBound(new SecretScan([KEY, JWT]).width)).toBeLessThan(8 * 1024 * 1024);
  });

  it("names: as many as `MAX_NAMES` are looked at; one more stops the stream", () => {
    const names = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`n${i}`, "v"]));
    expect(feed(new SecretScan([KEY]), JSON.stringify(names(MAX_NAMES)))).toBe(false);
    expect(feed(new SecretScan([KEY]), JSON.stringify(names(MAX_NAMES + 1)))).toBe(true);
  });

  it("a block named past three names' length stops the stream", () => {
    const data = JSON.stringify({ partial_json: "{" });
    expect(new SecretScan([KEY]).holds("", data, "b".repeat(3 * MAX_NAME))).toBe(false);
    expect(new SecretScan([KEY]).holds("", data, "b".repeat(3 * MAX_NAME + 1))).toBe(true);
  });

  it("a name as long as `MAX_NAME` is looked at; a longer one stops the stream", () => {
    expect(feed(new SecretScan([KEY]), JSON.stringify({ ["k".repeat(MAX_NAME)]: "v" }))).toBe(
      false,
    );
    expect(feed(new SecretScan([KEY]), JSON.stringify({ ["k".repeat(MAX_NAME + 1)]: "v" }))).toBe(
      true,
    );
  });

  it("blocks: as many as `MAX_BLOCKS` blocks and names are read as JSON text; one more stops the stream", () => {
    const scan = new SecretScan([KEY]);
    // One string value each: one block and name each.
    const tool = (i: number) => JSON.stringify({ index: i, delta: { partial_json: "{" } });
    for (let i = 0; i < MAX_BLOCKS; i++) expect(scan.holds("", tool(i), `b${i}`)).toBe(false);
    expect(scan.holds("", tool(MAX_BLOCKS), `b${MAX_BLOCKS}`)).toBe(true);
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
        const data = JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { partial_json: json.slice(at, at + n) },
        });
        stopped = scan.holds(`data: ${data}\n\n`, data, "content_block_delta 0");
        at += n;
      }
      expect([secrets.length, stopped]).toEqual([secrets.length, false]);
    }
  });

  it("keeps nothing, and finds nothing, without a secret", () => {
    for (const secrets of [[], [""]]) {
      const scan = new SecretScan(secrets);
      for (let i = 0; i < 100; i++)
        expect(feed(scan, JSON.stringify({ [`n${i}`]: KEY }))).toBe(false);
      expect(scan.retained()).toBe(0);
    }
  });

  it("pretty-printed data: a name followed by spaces before its colon is a name (review 5, M24b)", () => {
    const scan = new SecretScan([KEY]);
    // Split across two values of one name: found only if both read as values of `text`.
    expect(feed(scan, `{"text" : "${KEY.slice(0, 20)}"}`)).toBe(false);
    expect(feed(scan, `{"other" : "x", "text"\n:\t"${KEY.slice(20)}"}`)).toBe(true);
  });

  it("a one-character secret is not found everywhere: an empty form is no form (review 5, M9)", () => {
    expect(holdsSecret("nothing of it here", ["q"])).toBe(false);
    expect(holdsSecret("a q here", ["q"])).toBe(true);
  });
});
