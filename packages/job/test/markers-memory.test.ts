// The public marker readers copy only what they keep of a value: a very long marker line is read
// within a small heap.
import { spawnSync } from "node:child_process";
import { expect, it } from "@effect/vitest";

for (const [reader, marker] of [
  ["gaveUp", "MERGEPATROL_GIVE_UP:"],
  ["newTitle", "MERGEPATROL_RETITLE:"],
  ["commitSubject", "MERGELOOP_COMMIT:"],
] as const) {
  it(`${reader} bounds a large marker before allocating copies of its value`, () => {
    const moduleUrl = new URL("../src/markers.ts", import.meta.url).href;
    const script = `
      import assert from "node:assert/strict";
      import * as Markers from ${JSON.stringify(moduleUrl)};
      const value = "x".repeat(8_000_000);
      assert.equal(Markers.bounded(value).length, Markers.MAX_MARKER_VALUE);
      const answer = ${JSON.stringify(marker)} + " " + value;
      const result = Markers[${JSON.stringify(reader)}](answer);
      assert.equal(result.value.length, Markers.MAX_MARKER_VALUE);
    `;
    const result = spawnSync(
      process.execPath,
      ["--max-old-space-size=128", "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  }, 15_000);
}
