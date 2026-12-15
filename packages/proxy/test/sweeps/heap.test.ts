// What one stream holds in the heap (review 8, J6; review 9, K4): each worst case run alone in a
// child process (`../heap/measure.ts`), its garbage collected before and after.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_LINE } from "../../src/relay.ts";
import { MAX_CHANNEL_NAME, MAX_CHANNELS } from "../../src/scan.ts";

const SCRIPT = fileURLToPath(new URL("../heap/measure.ts", import.meta.url));

interface Measured {
  readonly kind: string;
  readonly fed: number;
  readonly heap: number;
  readonly width?: number;
  readonly channels?: number;
  readonly settles?: number;
}

/** The noise in one measurement: within ±5 KiB with nothing fed. */
const SLACK = 256 * 1024;

const measure = (...args: ReadonlyArray<string>): Measured => {
  const out = execFileSync(
    process.execPath,
    [
      "--expose-gc",
      "--no-flush-bytecode",
      "--experimental-transform-types",
      "--no-warnings",
      SCRIPT,
      ...args,
    ],
    { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 60_000 },
  );
  const m = JSON.parse(out.trim().split("\n").at(-1) as string) as Measured;
  console.log(`heap ${args.join(" ")}: ${JSON.stringify(m)}`);
  return m;
};

/**
 * What the scan may keep, two bytes a character: three windows; and `MAX_CHANNELS` channels, each
 * two windows and its name.
 */
const scanBound = (width: number) =>
  2 * (3 * width + MAX_CHANNELS * (2 * width + MAX_CHANNEL_NAME));

describe("what one stream holds in the heap", () => {
  it("the scan, past `MAX_CHANNELS` channels each with a long name and long fragments", () => {
    for (const fragment of ["0", "100000"]) {
      const m = measure("channels", "2000", fragment);
      expect([fragment, m.fed, m.channels]).toEqual([fragment, 2000, MAX_CHANNELS]);
      expect(m.heap).toBeLessThanOrEqual(scanBound(m.width as number) + SLACK);
    }
  });

  it("the scan, many items each with a long id of its own and fragments on every channel", () => {
    const m = measure("items", "2000", "0");
    expect(m.fed).toBe(8000);
    expect(m.heap).toBeLessThanOrEqual(scanBound(m.width as number) + SLACK);
  });

  // Review 9, K4: each `response.completed` after the end was kept in the usage, 47.57 MiB for 60.
  it("the relay, a stream that keeps sending `response.completed` after its end: settled once, nothing kept", () => {
    const fragment = 900_000;
    expect(fragment).toBeLessThan(MAX_LINE);
    const m = measure("terminal", "60", String(fragment));
    expect([m.fed, m.settles]).toEqual([60, 1]);
    // Less than one of its events: the first event's usage, kept, would be more.
    expect(m.heap).toBeLessThanOrEqual(fragment / 4);
  });
});
